"""The BDD runner clears and restricts only evidence directories it owns."""
from pathlib import Path
import stat
import tempfile
import unittest

from scripts.bdd.run import OUTPUT_MARKER, ROOT, prepare_output


class OutputDirectoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()

    def populate(self, out):
        (out / 'junit').mkdir(parents=True)
        (out / 'junit' / 'TESTS-a.xml').write_text('old')
        (out / 'results.json').write_text('[]')
        (out / 'notes.txt').write_text('keep')

    def test_new_directory_is_created_private_and_marked(self):
        out = prepare_output(self.root / 'new' / 'bdd', owned=())
        self.assertTrue((out / OUTPUT_MARKER).is_file())
        self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o700)

    def test_empty_directory_is_adopted(self):
        (self.root / 'empty').mkdir(mode=0o755)
        out = prepare_output(self.root / 'empty', owned=())
        self.assertTrue((out / OUTPUT_MARKER).is_file())

    def test_foreign_directory_is_refused_unchanged(self):
        self.populate(self.root)
        self.root.chmod(0o755)
        with self.assertRaisesRegex(SystemExit, 'not empty and was not created by this runner'):
            prepare_output(self.root, owned=())
        self.assertTrue((self.root / 'junit' / 'TESTS-a.xml').exists())
        self.assertTrue((self.root / 'results.json').exists())
        self.assertFalse((self.root / OUTPUT_MARKER).exists())
        self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o755)

    def test_marked_directory_loses_only_the_previous_results(self):
        self.populate(self.root)
        (self.root / OUTPUT_MARKER).touch()
        prepare_output(self.root, owned=())
        self.assertEqual(sorted(path.name for path in self.root.iterdir()), [OUTPUT_MARKER, 'notes.txt'])

    def test_default_directory_from_an_older_run_still_works(self):
        out = self.root / 'artifacts' / 'bdd'
        self.populate(out)
        prepare_output(out, owned=(out,))
        self.assertEqual(sorted(path.name for path in out.iterdir()), [OUTPUT_MARKER, 'notes.txt'])

    def test_file_is_refused(self):
        (self.root / 'file').write_text('x')
        with self.assertRaisesRegex(SystemExit, 'not a directory'):
            prepare_output(self.root / 'file', owned=())

    def test_defaults_are_the_repository_artifact_directories(self):
        from scripts.bdd import run
        self.assertEqual(run.DEFAULT_OUTPUTS, (ROOT / 'artifacts' / 'bdd', ROOT / 'artifacts' / 'bdd-dev'))


if __name__ == '__main__':
    unittest.main()
