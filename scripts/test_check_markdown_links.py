"""Unit tests for scripts/check_markdown_links.py."""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

from scripts.check_markdown_links import anchors, check_markdown_links, links, markdown_files, slugify


class CheckMarkdownLinksTests(unittest.TestCase):
    def _tree(self, files: dict[str, str]) -> Path:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name).resolve()
        for name, text in files.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(text, 'utf-8')
        return root

    def _check(self, files: dict[str, str]) -> tuple[int, list[str]]:
        return check_markdown_links(self._tree(files), [name for name in files if name.endswith('.md')])

    def test_slugs_follow_github(self):
        cases = {
            'Checks': 'checks',
            'Keycloak and sign-in coverage': 'keycloak-and-sign-in-coverage',
            'What `local:up` prints': 'what-localup-prints',
            'Pause, stop & roll back': 'pause-stop--roll-back',
            '1. What the paper reports': '1-what-the-paper-reports',
            'The **W1** _experiment_': 'the-w1-experiment',
            'Set `ACCLIMATE_PROVIDER_URL` and snake_case': 'set-acclimate_provider_url-and-snake_case',
            'See [the guide](guide.md#top) first': 'see-the-guide-first',
            'Café résumé': 'café-résumé',
        }
        for heading, slug in cases.items():
            with self.subTest(heading=heading):
                self.assertEqual(slugify(heading), slug)

    def test_anchors_number_duplicates_and_skip_code(self):
        found = anchors(
            '# Title\n\n## Steps\n\n## Steps\n\n### Steps ###\n\n'
            '```sh\n# not a heading\n```\n\n'
            'Setext title\n============\n\n'
            '<a id="pinned"></a>\n'
        )
        self.assertEqual(found, {'title', 'steps', 'steps-1', 'steps-2', 'setext-title', 'pinned'})

    def test_links_skip_code_and_keep_line_numbers(self):
        text = (
            'See [one](one.md) and ![shot](img/shot.png "Title").\n'
            '`[inline](inline.md)` stays code.\n'
            '```md\n[fenced](fenced.md)\n```\n'
            '~~~\n[tilde](tilde.md)\n~~~\n'
            '[ref]: ../ref.md#part\n'
            '[^note]: A footnote, not a link.\n'
            '<a href="html.md">html</a> and [angle](<with space.md>) and [paren](a_(b).md)\n'
            '<source srcset="img/dark.png, img/dark@2x.png 2x"><img src=\'img/light.png\' alt="">\n'
        )
        self.assertEqual(links(text), [
            (1, 'one.md'), (1, 'img/shot.png'), (9, '../ref.md#part'),
            (11, 'with space.md'), (11, 'a_(b).md'), (11, 'html.md'),
            (12, 'img/light.png'), (12, 'img/dark.png'), (12, 'img/dark@2x.png'),
        ])

    def test_valid_tree_passes(self):
        checked, broken = self._check({
            'README.md': (
                '# Project\n\n## Set up\n\n'
                '[guide](docs/guide.md) [anchor](docs/guide.md#run-the-checks) [self](#set-up)\n'
                '[directory](docs/) [code](src/main.rs#L10) [encoded](docs/two%20words.md)\n'
                '[site](/docs/reference/local-stack) [web](https://example.com/missing.md)\n'
                '[mail](mailto:team@example.com) [scheme-relative](//example.com/a.md)\n'
            ),
            'docs/guide.md': '# Guide\n\n## Run the checks\n\n[up](../README.md#project) [root](..)\n',
            'docs/two words.md': '# Two words\n',
            'src/main.rs': 'fn main() {}\n',
        })
        self.assertEqual(broken, [])
        # The four ignored links on the last two README lines are not counted.
        self.assertEqual(checked, 8)

    def test_broken_links_are_listed_by_file_and_line(self):
        _, broken = self._check({
            'README.md': (
                '# Project\n\n'
                '[missing](docs/absent.md)\n'
                '[anchor](docs/guide.md#no-such-heading)\n'
                '[self](#nowhere) and [fine](docs/guide.md#guide)\n'
                '[case](docs/Guide.md)\n'
                '[outside](../elsewhere.md)\n'
                '![image](docs/absent.png)\n'
            ),
            'docs/guide.md': '# Guide\n\n[second](guide.md#guide-1)\n',
        })
        self.assertEqual(broken, [
            'README.md:3: docs/absent.md',
            'README.md:4: docs/guide.md#no-such-heading',
            'README.md:5: #nowhere',
            'README.md:6: docs/Guide.md',
            'README.md:7: ../elsewhere.md',
            'README.md:8: docs/absent.png',
            'docs/guide.md:3: guide.md#guide-1',
        ])

    def test_markdown_files_come_from_git_without_excluded_trees(self):
        root = self._tree({
            'README.md': '# Readme\n',
            'docs/new.md': '# Untracked but not ignored\n',
            'apps/docs/content/docs/page.md': '# Checked by check_docs_mdx.py\n',
            'packages/vendor/lib/README.md': '# Vendored\n',
            'packages/sdk/node_modules/dep/README.md': '# Dependency\n',
            'build/out.md': '# Ignored\n',
            'deleted.md': '# Deleted in the working tree\n',
            '.gitignore': 'build/\n',
        })
        subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
        subprocess.run(['git', 'add', 'README.md', 'deleted.md', 'packages', 'apps'], cwd=root, check=True)
        (root / 'deleted.md').unlink()
        self.assertEqual(markdown_files(root), ['README.md', 'docs/new.md'])


if __name__ == '__main__':
    unittest.main()
