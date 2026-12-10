"""Unit tests for scripts/check_docs_mdx.py."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from scripts.check_docs_mdx import GithubSlugger, check_docs_mdx, slugify


class CheckDocsMdxTests(unittest.TestCase):
    def _scaffold(self, root: Path) -> tuple[Path, Path]:
        docs = root / 'content/docs'
        public = root / 'public'
        (docs / 'guides').mkdir(parents=True)
        (public / 'screenshots').mkdir(parents=True)
        (public / 'images').mkdir(parents=True)
        (docs / 'meta.json').write_text(json.dumps({'pages': ['index', '---', 'guides', '...']}), 'utf-8')
        (docs / 'guides/meta.json').write_text(json.dumps({'pages': ['intro']}), 'utf-8')
        (docs / 'index.mdx').write_text(
            '---\n'
            'title: Home\n'
            'description: Overview page.\n'
            '---\n\n'
            '## Getting Started\n\n'
            'See [Intro](/docs/guides/intro#what-localup-prints) and [Self](#getting-started).\n',
            'utf-8',
        )
        (docs / 'guides/intro.mdx').write_text(
            '---\n'
            'title: Intro\n'
            'description: Guide page.\n'
            '---\n\n'
            '## What `local:up` prints\n\n'
            '## `python -m acclimate pull`\n\n'
            '## Pause, stop and roll back\n\n'
            '## Duplicate\n\n'
            '## Duplicate\n\n'
            'See [Duplicate 2](#duplicate-1), [CLI](#python--m-acclimate-pull), '
            '[Comma](#pause-stop-and-roll-back), and [Root](/docs).\n\n'
            '<Screenshot name="demo" alt="Demo screenshot" />\n\n'
            '![Diagram](/images/arch.png)\n',
            'utf-8',
        )
        (public / 'screenshots/demo-light.png').write_bytes(b'png')
        (public / 'screenshots/demo-dark.png').write_bytes(b'png')
        (public / 'images/arch.png').write_bytes(b'png')
        return docs, public

    def test_valid_docs_tree_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            docs, public = self._scaffold(Path(tmp))
            report = check_docs_mdx(docs, public)
        self.assertEqual(report['errors'], [])
        self.assertEqual(report['pages'], 2)
        self.assertEqual(report['meta_files'], 2)
        self.assertEqual(report['links_and_fragments'], 6)
        self.assertEqual(report['assets'], 3)

    def test_github_slugger_rules_and_duplicates(self) -> None:
        self.assertEqual(slugify('What local:up prints'), 'what-localup-prints')
        self.assertEqual(slugify('python -m acclimate pull'), 'python--m-acclimate-pull')
        self.assertEqual(slugify('ACCLIMATE_RUNNER_IMAGE'), 'acclimate_runner_image')
        slugger = GithubSlugger()
        self.assertEqual(slugger.slug('Section'), 'section')
        self.assertEqual(slugger.slug('Section'), 'section-1')
        self.assertEqual(slugger.slug('Section-1'), 'section-1-1')
        self.assertEqual(slugger.slug('Section'), 'section-2')

    def test_missing_frontmatter_title_or_description_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            docs, public = self._scaffold(Path(tmp))
            (docs / 'index.mdx').write_text(
                '---\ndescription: Missing title.\n---\n\n## Getting Started\n',
                'utf-8',
            )
            (docs / 'guides/intro.mdx').write_text(
                '---\ntitle: Intro\ndescription: ""\n---\n\n## Heading\n',
                'utf-8',
            )
            report = check_docs_mdx(docs, public)
        self.assertEqual(len(report['errors']), 2)
        self.assertTrue(any('missing required frontmatter "title"' in e for e in report['errors']))
        self.assertTrue(any('missing required frontmatter "description"' in e for e in report['errors']))

    def test_missing_meta_json_entry_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            docs, public = self._scaffold(Path(tmp))
            (docs / 'guides/meta.json').write_text(
                json.dumps({'pages': ['---Section---', 'intro', 'missing-page', '...']}),
                'utf-8',
            )
            report = check_docs_mdx(docs, public)
        self.assertEqual(len(report['errors']), 1)
        self.assertIn('missing-page', report['errors'][0])

    def test_broken_docs_route_and_anchor_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            docs, public = self._scaffold(Path(tmp))
            (docs / 'index.mdx').write_text(
                '---\ntitle: Home\ndescription: Overview.\n---\n\n'
                '## Real Heading\n\n'
                '[Bad page](/docs/guides/nope)\n'
                '[Bad fragment](/docs/guides/intro#nope)\n'
                '[Bad local](#nope)\n',
                'utf-8',
            )
            report = check_docs_mdx(docs, public)
        self.assertEqual(len(report['errors']), 3)
        self.assertIn('broken docs link /docs/guides/nope', report['errors'][0])
        self.assertIn('missing heading anchor #nope on /docs/guides/intro', report['errors'][1])
        self.assertIn('missing heading anchor #nope', report['errors'][2])

    def test_code_blocks_and_inline_code_are_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            docs, public = self._scaffold(Path(tmp))
            (docs / 'index.mdx').write_text(
                '---\ntitle: Home\ndescription: Overview.\n---\n\n'
                'Inline `[bad](/docs/does-not-exist)` and `<Screenshot name="missing" />`.\n\n'
                '```mdx\n'
                '[bad](/docs/does-not-exist)\n'
                '![bad](/screenshots/missing.png)\n'
                '# Not A Real Heading\n'
                '```\n',
                'utf-8',
            )
            report = check_docs_mdx(docs, public)
        self.assertEqual(report['errors'], [])

    def test_missing_screenshot_dark_variant_and_public_image_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            docs, public = self._scaffold(Path(tmp))
            (public / 'screenshots/demo-dark.png').unlink()
            (public / 'images/arch.png').unlink()
            report = check_docs_mdx(docs, public)
        self.assertEqual(len(report['errors']), 2)
        self.assertTrue(any('demo-dark.png' in err for err in report['errors']))
        self.assertTrue(any('/images/arch.png' in err for err in report['errors']))

    def test_custom_heading_id_and_underscore_identifiers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            docs, public = self._scaffold(Path(tmp))
            (docs / 'index.mdx').write_text(
                '---\ntitle: Home\ndescription: Overview.\n---\n\n'
                '## `ACCLIMATE_RUNNER_IMAGE`\n\n'
                '## Custom Section [#custom-anchor]\n\n'
                '[Env](#acclimate_runner_image) and [Custom](#custom-anchor).\n',
                'utf-8',
            )
            report = check_docs_mdx(docs, public)
        self.assertEqual(report['errors'], [])

    def test_actual_repo_docs_pass(self) -> None:
        report = check_docs_mdx()
        self.assertEqual(report['errors'], [], report)
        self.assertGreaterEqual(report['pages'], 24)


if __name__ == '__main__':
    unittest.main()
