import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from scripts.ci.affected import FULL, required_jobs, requires_docs_site

SELECTOR = Path(__file__).with_name("affected.py").resolve()


class AffectedTests(unittest.TestCase):
    def test_paths(self):
        cases = [
            (["docs/architecture/server.md", "docs/site/index.html", "docs/site/build-info.json",
              "docs/site/source/repository/src/main.rs", "docs/site-src/styles.css",
              "README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "CODE_OF_CONDUCT.md",
              "AGENTS.md", "docs/README.md", "apps/docs/README.md", "examples/support-agent/README.md",
              "CONTEXT.md", "docs/getting-started.md", "docs/releasing.md", "apps/console/README.md",
              "deploy/README.md", "deploy/sign-in.md", "deploy/keycloak/README.md"], set()),
            (["apps/docs/content/docs/reference/error-codes.mdx"], {"unit"}),
            (["features/identity.feature", "scripts/bdd/inventory.json"], {"bdd"}),
            (["apps/docs/content/docs/reference/meta.json", "features/access.feature"], {"unit", "bdd"}),
        ]
        for paths, expected in cases:
            with self.subTest(paths=paths):
                self.assertEqual(required_jobs(paths), expected)

    def test_shared_and_unknown_inputs_require_all_jobs(self):
        for path in ("src/main.rs", ".github/workflows/ci.yaml", "scripts/ci/affected.py",
                     "package-lock.json", "docs/acceptance/evidence.json", "features/steps/access.py",
                     "docs/design/experiment.cc", "unknown",
                     "apps/docs/content/docs/operate/backup-and-restore.mdx",
                     "apps/docs/content/docs/operate/meta.json",
                     "packages/sdk/README.md", "packages/codex-plugin/README.md",
                     "packages/codex-plugin/QUALIFICATION.md", "python/README.md",
                     "examples/native-repository/README.md", "examples/native-repository/QUALIFICATION.md"):
            with self.subTest(path=path):
                self.assertEqual(required_jobs(["docs/development.md", path]), FULL)
        self.assertEqual(required_jobs([]), FULL)

    def test_docs_site_output(self):
        for path in ("CONTEXT.md", "docs/development.md", "docs/getting-started.md",
                     "docs/releasing.md", "apps/console/README.md", "deploy/README.md",
                     "deploy/sign-in.md", "deploy/keycloak/README.md", "docs/design/overview.md",
                     "docs/architecture/server.md", "docs/site/index.html",
                     "docs/site/build-info.json", "docs/site-src/styles.css",
                     "docs/site-src/diagrams/service-delivery.html"):
            with self.subTest(docs_site=True, path=path):
                self.assertTrue(requires_docs_site([path]))
        for path in ("README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md",
                     "CODE_OF_CONDUCT.md", "AGENTS.md", "docs/README.md", "apps/docs/README.md",
                     "features/README.md", "examples/support-agent/README.md",
                     "apps/docs/content/docs/reference/error-codes.mdx",
                     "features/identity.feature"):
            with self.subTest(docs_site=False, path=path):
                self.assertFalse(requires_docs_site([path]))
        self.assertFalse(requires_docs_site([]))

    def test_workflow_entry_point(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, text=True).strip()

            def select(base, event="pull_request"):
                output = root / ".git" / "output"
                output.write_text("")
                subprocess.run([sys.executable, SELECTOR], cwd=root, check=True, capture_output=True,
                               env={**os.environ, "GITHUB_EVENT_NAME": event, "PR_BASE_SHA": base,
                                    "GITHUB_OUTPUT": str(output)})
                return {line.removesuffix("=true") for line in output.read_text().splitlines()
                        if line.endswith("=true")}

            def commit(message):
                git("add", "-A")
                git("-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "commit", "-qm", message)
                return git("rev-parse", "HEAD")

            git("init", "-q")
            source = root / "production.txt"
            source.write_text("tracked\n")
            base = commit("base")
            (root / "README.md").write_text("# Readme\n")
            readme_base = commit("update readme")
            self.assertEqual(select(base), set())
            docs = root / "docs" / "design"
            docs.mkdir(parents=True)
            note = docs / "line\nbreak.md"
            note.write_text("note\n")
            docs_base = commit("add documentation")
            self.assertEqual(select(readme_base), {"docs_site"})
            self.assertEqual(select(base, "push"), FULL)
            self.assertEqual(select("missing-base"), FULL)
            source.rename(docs / "moved.md")
            note.unlink()
            commit("move production file into docs and delete note")
            self.assertEqual(select(docs_base), FULL | {"docs_site"})
