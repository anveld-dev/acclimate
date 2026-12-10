#!/usr/bin/env python3
"""Check apps/docs MDX frontmatter, meta.json entries, internal links, anchors, and assets."""

from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DOCS_DIR = ROOT / 'apps/docs/content/docs'
DEFAULT_PUBLIC_DIR = ROOT / 'apps/docs/public'

_YAML_KEY_RE = re.compile(r'^([A-Za-z0-9_-]+)\s*:\s*(.*)$')
_FENCE_OPEN_RE = re.compile(r'^(\s*)(`{3,}|~{3,})(.*)$')
_HEADING_RE = re.compile(r'^\s{0,3}(#{1,6})\s+(.*?)\s*$')
_CUSTOM_ID_RE = re.compile(r'^(.*?)\s*(?:\[#([^\]]+)\]|\{#([A-Za-z0-9_-]+)\})\s*$')
_INLINE_CODE_RE = re.compile(r'(`+)(.+?)\1')
_REF_DEF_RE = re.compile(r'^\s{0,3}\[([^\]]+)\]:\s*(\S+)(?:\s+.*)?$')
_JSX_ATTR_ID_RE = re.compile(r"""\bid\s*=\s*(?:"([^"]+)"|'([^']+)')""")
_SCREENSHOT_TAG_RE = re.compile(r'<Screenshot\b([^>]*)>', re.DOTALL)
_IMG_TAG_RE = re.compile(r'<(?:img|Image)\b([^>]*)>', re.DOTALL)
_LINK_TAG_RE = re.compile(r'<(?:a|Link)\b([^>]*)>', re.DOTALL)


def _attr_value(attrs: str, name: str) -> str | None:
    pattern = re.compile(
        rf"""\b{re.escape(name)}\s*=\s*(?:"([^"]*)"|'([^']*)'|\{{\s*"([^"]*)"\s*\}}|\{{\s*'([^']*)'\s*\}})"""
    )
    match = pattern.search(attrs)
    if not match:
        return None
    return next((group for group in match.groups() if group is not None), '')


def slugify(value: str) -> str:
    """Slugify heading text using github-slugger rules."""
    out: list[str] = []
    for ch in value.lower():
        if ch == ' ':
            out.append('-')
        elif ch in ('-', '_'):
            out.append(ch)
        elif ord(ch) < 128:
            if ch.isalnum():
                out.append(ch)
        elif unicodedata.category(ch)[0] in ('L', 'M', 'N') or unicodedata.category(ch) == 'Pc':
            out.append(ch)
    return ''.join(out)


class GithubSlugger:
    """Generate unique per-page heading IDs matching github-slugger."""

    def __init__(self) -> None:
        self.occurrences: dict[str, int] = {}

    def record(self, slug: str) -> None:
        self.occurrences.setdefault(slug, 0)

    def slug(self, text: str) -> str:
        base = slugify(text)
        result = base
        while result in self.occurrences:
            self.occurrences[base] += 1
            result = f'{base}-{self.occurrences[base]}'
        self.occurrences[result] = 0
        return result


def strip_inline_markdown(text: str) -> str:
    """Flatten inline Markdown constructs to plain heading text like remark."""
    text = re.sub(r'!\[([^\]]*)\]\([^)]*\)', r'\1', text)
    text = re.sub(r'\[([^\]]*)\]\([^)]*\)', r'\1', text)
    text = re.sub(r'(`+)(.*?)\1', r'\2', text)
    text = re.sub(r'<[^>]+>', '', text)
    text = re.sub(r'\*\*(.+?)\*\*', r'\1', text)
    text = re.sub(r'~~(.+?)~~', r'\1', text)
    text = re.sub(r'\*(.+?)\*', r'\1', text)
    text = re.sub(r'(?<!\w)__(.+?)__(?!\w)', r'\1', text)
    text = re.sub(r'(?<!\w)_(.+?)_(?!\w)', r'\1', text)
    text = re.sub(r'\\([!"#$%&\'()*+,\-./:;<=>?@\[\\\]^_`{|}~])', r'\1', text)
    return text


def _unquote_yaml_scalar(raw: str) -> str:
    value = raw.strip()
    if not value or value in ('null', '~'):
        return ''
    if len(value) >= 2 and value[0] == "'" and value[-1] == "'":
        return value[1:-1].replace("''", "'")
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        inner = value[1:-1]
        return (
            inner.replace('\\"', '"')
            .replace('\\\\', '\\')
            .replace('\\n', '\n')
            .replace('\\t', '\t')
        )
    # Strip inline YAML comments preceded by whitespace.
    value = re.sub(r'\s+#.*$', '', value).strip()
    if value in ('null', '~'):
        return ''
    return value


def parse_frontmatter(text: str) -> tuple[dict[str, str], int, str | None]:
    """Parse YAML frontmatter at the top of an MDX file without third-party YAML libs."""
    cleaned = text.lstrip('\ufeff')
    lines = cleaned.splitlines()
    if not lines or lines[0].rstrip() != '---':
        return {}, 0, 'missing YAML frontmatter opening ---'
    end_idx: int | None = None
    for idx in range(1, len(lines)):
        if lines[idx].rstrip() == '---':
            end_idx = idx
            break
    if end_idx is None:
        return {}, 0, 'unclosed YAML frontmatter (missing closing ---)'

    fields: dict[str, str] = {}
    idx = 1
    while idx < end_idx:
        line = lines[idx]
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            idx += 1
            continue
        if line[:1].isspace():
            idx += 1
            continue
        match = _YAML_KEY_RE.match(line)
        if not match:
            idx += 1
            continue
        key, raw_val = match.group(1), match.group(2).strip()
        if raw_val in ('|', '|-', '|+', '>', '>-', '>+'):
            block_lines: list[str] = []
            idx += 1
            while idx < end_idx:
                next_line = lines[idx]
                if next_line.strip() == '':
                    block_lines.append('')
                    idx += 1
                elif next_line[:1].isspace():
                    block_lines.append(next_line.strip())
                    idx += 1
                else:
                    break
            fields[key] = ' '.join(part for part in block_lines if part).strip()
            continue
        fields[key] = _unquote_yaml_scalar(raw_val)
        idx += 1
    return fields, end_idx + 1, None


def iter_non_code_lines(lines: list[str], start_idx: int) -> list[tuple[int, str]]:
    """Return (1-based line number, line text) tuples outside fenced code blocks."""
    result: list[tuple[int, str]] = []
    fence_char: str | None = None
    fence_len = 0
    for idx in range(start_idx, len(lines)):
        line = lines[idx]
        if fence_char is None:
            open_match = _FENCE_OPEN_RE.match(line)
            if open_match:
                marker = open_match.group(2)
                info = open_match.group(3)
                if not (marker[0] == '`' and '`' in info):
                    fence_char = marker[0]
                    fence_len = len(marker)
                    continue
            result.append((idx + 1, line))
        else:
            close_match = re.match(rf'^\s*{re.escape(fence_char)}{{{fence_len},}}\s*$', line)
            if close_match:
                fence_char = None
                fence_len = 0
    return result


def mask_inline_code(line: str) -> str:
    """Replace inline backtick code spans with spaces of equal length."""
    out = list(line)
    i = 0
    n = len(line)
    while i < n:
        if line[i] != '`':
            i += 1
            continue
        tick_len = 1
        while i + tick_len < n and line[i + tick_len] == '`':
            tick_len += 1
        close = line.find('`' * tick_len, i + tick_len)
        while close != -1 and (
            (close + tick_len < n and line[close + tick_len] == '`')
            or (close > 0 and line[close - 1] == '`')
        ):
            close = line.find('`' * tick_len, close + 1)
        if close != -1:
            for pos in range(i, close + tick_len):
                out[pos] = ' '
            i = close + tick_len
        else:
            i += tick_len
    return ''.join(out)


def extract_anchors(non_code_lines: list[tuple[int, str]]) -> set[str]:
    """Extract valid heading slugs and explicit JSX id anchors on a page."""
    anchors: set[str] = set()
    slugger = GithubSlugger()
    for _, line in non_code_lines:
        heading_match = _HEADING_RE.match(line)
        if heading_match:
            raw = heading_match.group(2).strip()
            raw = re.sub(r'\s+#+\s*$', '', raw).strip()
            custom_match = _CUSTOM_ID_RE.match(raw)
            if custom_match:
                custom_id = custom_match.group(2) or custom_match.group(3)
                slugger.record(custom_id)
                anchors.add(custom_id)
            else:
                plain = strip_inline_markdown(raw)
                anchors.add(slugger.slug(plain))
            continue
        masked = mask_inline_code(line)
        for id_match in _JSX_ATTR_ID_RE.finditer(masked):
            explicit_id = id_match.group(1) or id_match.group(2)
            if explicit_id:
                anchors.add(explicit_id)
    return anchors


def _parse_link_destination(text: str, pos: int) -> tuple[str, int] | None:
    """Parse (...) link destination starting at '(' index pos; returns (target, end_idx)."""
    n = len(text)
    if pos >= n or text[pos] != '(':
        return None
    i = pos + 1
    while i < n and text[i].isspace():
        i += 1
    if i >= n:
        return None
    if text[i] == '<':
        end_angle = text.find('>', i + 1)
        if end_angle == -1:
            return None
        target = text[i + 1 : end_angle].strip()
        j = end_angle + 1
        while j < n and text[j] != ')':
            j += 1
        if j >= n:
            return None
        return target, j + 1

    depth = 0
    dest_chars: list[str] = []
    while i < n:
        ch = text[i]
        if ch == '\\' and i + 1 < n:
            dest_chars.append(text[i + 1])
            i += 2
            continue
        if ch == '(':
            depth += 1
            dest_chars.append(ch)
            i += 1
        elif ch == ')':
            if depth == 0:
                return ''.join(dest_chars).strip(), i + 1
            depth -= 1
            dest_chars.append(ch)
            i += 1
        elif ch.isspace():
            break
        else:
            dest_chars.append(ch)
            i += 1
    while i < n and text[i] != ')':
        i += 1
    if i >= n:
        return None
    return ''.join(dest_chars).strip(), i + 1


def _find_closing_bracket(line: str, start: int) -> int | None:
    """Find matching ']' starting after '[' at index start, respecting inline code & nested brackets."""
    i = start
    n = len(line)
    depth = 1
    while i < n:
        ch = line[i]
        if ch == '\\' and i + 1 < n:
            i += 2
            continue
        if ch == '`':
            tick_len = 1
            while i + tick_len < n and line[i + tick_len] == '`':
                tick_len += 1
            close = line.find('`' * tick_len, i + tick_len)
            if close != -1:
                i = close + tick_len
                continue
        elif ch == '[':
            depth += 1
        elif ch == ']':
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return None


def extract_links_and_assets(
    non_code_lines: list[tuple[int, str]],
) -> tuple[list[tuple[int, str, bool]], list[tuple[int, str]]]:
    """Extract (line_no, target, is_image) references and (line_no, screenshot_name) tags."""
    refs: dict[str, str] = {}
    for _, line in non_code_lines:
        ref_match = _REF_DEF_RE.match(line)
        if ref_match:
            target = ref_match.group(2)
            if target.startswith('<') and target.endswith('>'):
                target = target[1:-1]
            refs[ref_match.group(1).strip().lower()] = target

    items: list[tuple[int, str, bool]] = []
    screenshots: list[tuple[int, str]] = []

    for line_no, line in non_code_lines:
        if _REF_DEF_RE.match(line):
            continue
        i = 0
        n = len(line)
        while i < n:
            ch = line[i]
            if ch == '\\' and i + 1 < n:
                i += 2
                continue
            if ch == '`':
                tick_len = 1
                while i + tick_len < n and line[i + tick_len] == '`':
                    tick_len += 1
                close = line.find('`' * tick_len, i + tick_len)
                if close != -1:
                    i = close + tick_len
                    continue
                i += tick_len
                continue
            is_image = False
            bracket_start = i
            if ch == '!' and i + 1 < n and line[i + 1] == '[':
                is_image = True
                bracket_start = i + 1
            elif ch != '[':
                i += 1
                continue
            close_bracket = _find_closing_bracket(line, bracket_start + 1)
            if close_bracket is None:
                i += 1
                continue
            after = close_bracket + 1
            if after < n and line[after] == '(':
                parsed = _parse_link_destination(line, after)
                if parsed is not None:
                    target, end_idx = parsed
                    if target:
                        items.append((line_no, target, is_image))
                    i = end_idx
                    continue
            elif after < n and line[after] == '[':
                ref_close = _find_closing_bracket(line, after + 1)
                if ref_close is not None:
                    ref_key = line[after + 1 : ref_close].strip().lower()
                    if not ref_key:
                        ref_key = line[bracket_start + 1 : close_bracket].strip().lower()
                    if ref_key in refs:
                        items.append((line_no, refs[ref_key], is_image))
                    i = ref_close + 1
                    continue
            i = bracket_start + 1

    # Scan masked non-code body as a whole so multi-line JSX tags are matched accurately.
    joined_lines = [mask_inline_code(line) for _, line in non_code_lines]
    joined = '\n'.join(joined_lines)
    line_starts: list[int] = []
    offset = 0
    for masked_line in joined_lines:
        line_starts.append(offset)
        offset += len(masked_line) + 1

    def line_for_offset(pos: int) -> int:
        lo, hi = 0, len(line_starts) - 1
        while lo <= hi:
            mid = (lo + hi) // 2
            if line_starts[mid] <= pos:
                lo = mid + 1
            else:
                hi = mid - 1
        return non_code_lines[max(0, hi)][0] if non_code_lines else 1

    for match in _SCREENSHOT_TAG_RE.finditer(joined):
        line_no = line_for_offset(match.start())
        name = _attr_value(match.group(1), 'name')
        screenshots.append((line_no, name or ''))

    for match in _IMG_TAG_RE.finditer(joined):
        line_no = line_for_offset(match.start())
        src = _attr_value(match.group(1), 'src')
        if src:
            items.append((line_no, src, True))

    for match in _LINK_TAG_RE.finditer(joined):
        line_no = line_for_offset(match.start())
        href = _attr_value(match.group(1), 'href')
        if href:
            items.append((line_no, href, False))

    return items, screenshots


def mdx_route(path: Path, docs_dir: Path) -> str:
    """Convert an MDX path under docs_dir to its Fumadocs /docs/... route."""
    rel = path.relative_to(docs_dir).with_suffix('')
    parts = [part for part in rel.parts if not (part.startswith('(') and part.endswith(')'))]
    if parts and parts[-1] == 'index':
        parts = parts[:-1]
    return '/docs' + ('/' + '/'.join(parts) if parts else '')


def check_meta_files(docs_dir: Path) -> tuple[int, list[str]]:
    """Validate every meta.json pages entry maps to an existing .mdx file or folder."""
    errors: list[str] = []
    meta_files = sorted(docs_dir.rglob('meta.json'))
    for meta_path in meta_files:
        rel_meta = meta_path.relative_to(docs_dir).as_posix()
        try:
            data = json.loads(meta_path.read_text(encoding='utf-8'))
        except (OSError, json.JSONDecodeError) as exc:
            errors.append(f'{rel_meta}: invalid JSON ({exc})')
            continue
        if not isinstance(data, dict):
            errors.append(f'{rel_meta}: expected JSON object')
            continue
        pages = data.get('pages')
        if pages is None:
            continue
        if not isinstance(pages, list):
            errors.append(f'{rel_meta}: "pages" must be a list')
            continue
        for entry in pages:
            if not isinstance(entry, str):
                errors.append(f'{rel_meta}: non-string pages entry {entry!r}')
                continue
            if entry == '...' or entry.startswith('...'):
                continue
            if entry.startswith('---') and entry.endswith('---'):
                continue
            if re.match(r'^\[.*\]\(https?://', entry):
                continue
            target_name = entry[1:] if entry.startswith('!') else entry
            if not target_name or target_name == '...' or target_name.startswith('...'):
                continue
            if target_name.startswith('/') or '..' in Path(target_name).parts:
                errors.append(f'{rel_meta}: invalid relative pages entry {entry!r}')
                continue
            mdx_target = (meta_path.parent / f'{target_name}.mdx').resolve()
            dir_target = (meta_path.parent / target_name).resolve()
            parent_resolved = meta_path.parent.resolve()
            if not mdx_target.is_relative_to(parent_resolved) or not dir_target.is_relative_to(
                parent_resolved
            ):
                errors.append(f'{rel_meta}: pages entry escapes directory {entry!r}')
                continue
            if not (mdx_target.is_file() or dir_target.is_dir()):
                errors.append(f'{rel_meta}: missing page or folder for meta entry {entry!r}')
    return len(meta_files), errors


def check_docs_mdx(
    docs_dir: Path = DEFAULT_DOCS_DIR,
    public_dir: Path = DEFAULT_PUBLIC_DIR,
) -> dict[str, object]:
    """Validate MDX frontmatter, meta.json entries, internal /docs links, anchors, and assets."""
    errors: list[str] = []
    if not docs_dir.is_dir():
        return {
            'pages': 0,
            'meta_files': 0,
            'links_and_fragments': 0,
            'assets': 0,
            'errors': [f'Missing docs directory: {docs_dir}'],
        }

    meta_count, meta_errors = check_meta_files(docs_dir)
    errors.extend(meta_errors)

    mdx_files = sorted(docs_dir.rglob('*.mdx'))
    routes: dict[str, Path] = {}
    page_anchors: dict[str, set[str]] = {}
    page_contents: dict[str, list[tuple[int, str]]] = {}

    for path in mdx_files:
        rel = path.relative_to(docs_dir).as_posix()
        text = path.read_text(encoding='utf-8')
        fields, body_start, fm_error = parse_frontmatter(text)
        if fm_error:
            errors.append(f'{rel}: {fm_error}')
        else:
            for required in ('title', 'description'):
                if not fields.get(required, '').strip():
                    errors.append(f'{rel}: missing required frontmatter "{required}"')

        route = mdx_route(path, docs_dir)
        if route in routes:
            other = routes[route].relative_to(docs_dir).as_posix()
            errors.append(f'{rel}: duplicate docs route {route} (conflicts with {other})')
            continue
        routes[route] = path
        non_code = iter_non_code_lines(text.lstrip('\ufeff').splitlines(), body_start)
        page_contents[route] = non_code
        page_anchors[route] = extract_anchors(non_code)

    links_checked = 0
    assets_checked = 0
    public_resolved = public_dir.resolve()
    docs_resolved = docs_dir.resolve()

    for route, path in routes.items():
        rel = path.relative_to(docs_dir).as_posix()
        items, screenshots = extract_links_and_assets(page_contents[route])

        for line_no, name in screenshots:
            if not name:
                errors.append(f'{rel}:{line_no}: <Screenshot> missing name attribute')
                continue
            for variant in ('light', 'dark'):
                assets_checked += 1
                shot = (public_dir / 'screenshots' / f'{name}-{variant}.png').resolve()
                if not shot.is_relative_to(public_resolved) or not shot.is_file():
                    errors.append(
                        f'{rel}:{line_no}: missing screenshot asset /screenshots/{name}-{variant}.png'
                    )

        for line_no, target, is_image in items:
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc:
                continue

            if is_image:
                assets_checked += 1
                clean_path = unquote(parsed.path)
                if clean_path.startswith('/'):
                    asset = (public_dir / clean_path.lstrip('/')).resolve()
                    if not asset.is_relative_to(public_resolved) or not asset.is_file():
                        errors.append(f'{rel}:{line_no}: missing public asset {target}')
                elif clean_path:
                    asset = (path.parent / clean_path).resolve()
                    if not asset.is_relative_to(docs_resolved) or not asset.is_file():
                        errors.append(f'{rel}:{line_no}: missing relative image {target}')
                continue

            if not parsed.path and parsed.fragment:
                links_checked += 1
                fragment = unquote(parsed.fragment)
                if fragment not in page_anchors[route]:
                    errors.append(f'{rel}:{line_no}: missing heading anchor #{fragment}')
                continue

            if parsed.path == '/docs' or parsed.path.startswith('/docs/'):
                links_checked += 1
                target_route = parsed.path.rstrip('/')
                if target_route not in routes:
                    errors.append(f'{rel}:{line_no}: broken docs link {target}')
                    continue
                if parsed.fragment:
                    fragment = unquote(parsed.fragment)
                    if fragment not in page_anchors[target_route]:
                        errors.append(
                            f'{rel}:{line_no}: missing heading anchor #{fragment} on {target_route}'
                        )

    return {
        'pages': len(routes),
        'meta_files': meta_count,
        'links_and_fragments': links_checked,
        'assets': assets_checked,
        'errors': errors,
    }


def main(argv: list[str] | None = None) -> int:
    _ = argv if argv is not None else sys.argv[1:]
    report = check_docs_mdx()
    print(json.dumps(report, indent=2))
    return 1 if report['errors'] else 0


if __name__ == '__main__':
    raise SystemExit(main())
