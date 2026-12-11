#!/usr/bin/env python3
"""Check the relative links and heading anchors in the repository's Markdown files.

Every Markdown file git lists outside the excluded trees is read. A relative link must point
at a file or directory in the working tree, and a #fragment into a Markdown file must match
one of its headings by GitHub's slug rules. Absolute URLs, mailto: links, site-absolute links
such as /docs/... and anything inside code are ignored. apps/docs/content is checked by
check_docs_mdx.py instead.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import unicodedata
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]
# Trees whose Markdown is checked elsewhere or is not written here.
EXCLUDED = ('apps/docs/content', 'packages/vendor')

_FENCE_RE = re.compile(r'^\s*(`{3,}|~{3,})(.*)$')
_INLINE_CODE_RE = re.compile(r'(`+)(.+?)\1')
_ATX_HEADING_RE = re.compile(r'^\s{0,3}#{1,6}(?:\s+(.*?))?\s*$')
_CLOSING_HASHES_RE = re.compile(r'\s+#+$')
_SETEXT_RE = re.compile(r'^\s{0,3}(?:=+|-+)\s*$')
_INLINE_LINK_RE = re.compile(r'\]\(\s*(?:<([^>\n]*)>|([^\s()]*(?:\([^\s()]*\)[^\s()]*)*))')
_REFERENCE_RE = re.compile(r'^\s{0,3}\[(?!\^)[^\]]+\]:\s*(?:<([^>\n]*)>|(\S+))')
_HTML_LINK_RE = re.compile(r"""\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')""")
_HTML_SRCSET_RE = re.compile(r"""\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')""")
_HTML_ID_RE = re.compile(r"""<[A-Za-z][^>]*?\b(?:id|name)\s*=\s*(?:"([^"]+)"|'([^']+)')""")
_HTML_TAG_RE = re.compile(r'</?[A-Za-z][^>]*>')
_LINK_TEXT_RE = re.compile(r'!?\[([^\]]*)\]\([^)]*\)')
_EMPHASIS_RE = re.compile(r'(?<![A-Za-z0-9_])_+([^_]+)_+(?![A-Za-z0-9_])')
_SCHEME_RE = re.compile(r'^[A-Za-z][A-Za-z0-9+.-]*:')
# A line that starts like this is not paragraph text, so an underline below it is no heading.
_NOT_PARAGRAPH = ('#', '>', '|', '-', '*', '+')


def slugify(heading: str) -> str:
    """The anchor GitHub gives a heading, before duplicate headings are numbered."""
    text = _LINK_TEXT_RE.sub(r'\1', heading)
    # Markup outside code spans is dropped; a code span keeps its text, underscores included.
    plain, position = [], 0
    for code in _INLINE_CODE_RE.finditer(text):
        plain += [_EMPHASIS_RE.sub(r'\1', _HTML_TAG_RE.sub('', text[position:code.start()])), code.group(2)]
        position = code.end()
    plain.append(_EMPHASIS_RE.sub(r'\1', _HTML_TAG_RE.sub('', text[position:])))
    kept = []
    for char in ''.join(plain).strip().lower():
        if char == ' ':
            kept.append('-')
        elif char in '-_' or unicodedata.category(char)[0] in 'LMN' or unicodedata.category(char) == 'Pc':
            kept.append(char)
    return ''.join(kept)


def _outside_fences(text: str) -> list[str]:
    """The lines of a file with fenced code blocks emptied, so line numbers still match."""
    out, fence = [], None
    for line in text.splitlines():
        match = _FENCE_RE.match(line)
        if fence:
            marker = match.group(1) if match else ''
            if marker[:1] == fence[0] and len(marker) >= len(fence) and not match.group(2).strip():
                fence = None
            out.append('')
        elif match:
            fence = match.group(1)
            out.append('')
        else:
            out.append(line)
    return out


def anchors(text: str) -> set[str]:
    """Every anchor a Markdown file answers to: numbered heading slugs and explicit HTML ids."""
    found, seen, previous = set(), {}, ''
    for line in _outside_fences(text):
        heading = None
        atx = _ATX_HEADING_RE.match(line)
        if atx:
            heading = _CLOSING_HASHES_RE.sub('', atx.group(1) or '')
        elif _SETEXT_RE.match(line) and previous.strip() and not previous.lstrip().startswith(_NOT_PARAGRAPH):
            heading = previous
        if heading is not None:
            slug = slugify(heading)
            count = seen.get(slug, 0)
            seen[slug] = count + 1
            found.add(f'{slug}-{count}' if count else slug)
        for explicit in _HTML_ID_RE.finditer(line):
            found.add(explicit.group(1) or explicit.group(2))
        previous = line
    return found


def links(text: str) -> list[tuple[int, str]]:
    """Each (line number, target) of the links, images and reference definitions outside code."""
    found = []
    for number, line in enumerate(_outside_fences(text), 1):
        line = _INLINE_CODE_RE.sub(lambda code: ' ' * len(code.group(0)), line)
        reference = _REFERENCE_RE.match(line)
        matches = [reference] if reference else [*_INLINE_LINK_RE.finditer(line), *_HTML_LINK_RE.finditer(line)]
        targets = [next((group for group in match.groups() if group is not None), '') for match in matches]
        # Each srcset candidate is a URL with an optional width or density after it.
        for match in _HTML_SRCSET_RE.finditer(line):
            targets += [candidate.split()[0] for candidate in (match.group(1) or match.group(2) or '').split(',')
                        if candidate.strip()]
        found += [(number, target.strip()) for target in targets if target.strip()]
    return found


def _exists(root: Path, path: PurePosixPath, listings: dict) -> bool:
    """Whether the path exists with this exact spelling, so a wrong case fails on every filesystem."""
    current = root
    for part in path.parts:
        if current not in listings:
            try:
                listings[current] = set(os.listdir(current))
            except OSError:
                listings[current] = set()
        if part not in listings[current]:
            return False
        current = current / part
    return True


def markdown_files(root: Path) -> list[str]:
    """Markdown files git tracks or would add, as POSIX paths below the root."""
    listed = subprocess.run(
        ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '*.md'],
        cwd=root, capture_output=True, check=True,
    )
    return sorted(
        name for name in os.fsdecode(listed.stdout).split('\0')
        if name and (root / name).is_file() and 'node_modules' not in PurePosixPath(name).parts
        and not any(PurePosixPath(name).is_relative_to(tree) for tree in EXCLUDED)
    )


def check_markdown_links(root: Path, files: list[str] | None = None) -> tuple[int, list[str]]:
    """Return how many local links were checked and a `file:line: target` entry for each broken one."""
    root = Path(root)
    names = markdown_files(root) if files is None else sorted(files)
    listings: dict = {}
    known: dict[str, set[str]] = {}

    def anchors_of(name: str) -> set[str]:
        if name not in known:
            known[name] = anchors((root / name).read_text('utf-8'))
        return known[name]

    checked, broken = 0, []
    for name in names:
        for number, target in links((root / name).read_text('utf-8')):
            if _SCHEME_RE.match(target) or target.startswith('/'):
                continue
            checked += 1
            path, _, fragment = target.partition('#')
            path = unquote(path.partition('?')[0])
            if path:
                joined = os.path.normpath(PurePosixPath(name).parent / path)
                resolved = PurePosixPath(joined)
                if joined == '..' or joined.startswith('../') or not _exists(root, resolved, listings):
                    broken.append(f'{name}:{number}: {target}')
                    continue
            else:
                resolved = PurePosixPath(name)
            is_markdown = resolved.suffix == '.md' and (root / resolved).is_file()
            if fragment and is_markdown and unquote(fragment) not in anchors_of(resolved.as_posix()):
                broken.append(f'{name}:{number}: {target}')
    return checked, broken


def main() -> int:
    names = markdown_files(ROOT)
    checked, broken = check_markdown_links(ROOT, names)
    if broken:
        print('\n'.join(broken))
        print(f'{len(broken)} of {checked} local links in {len(names)} Markdown files are broken', file=sys.stderr)
        return 1
    print(f'Checked {checked} local links in {len(names)} Markdown files')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
