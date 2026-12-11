from pathlib import Path
import tempfile
import unittest

from scripts.productization import rust_tests


class RustTestTargetTests(unittest.TestCase):
    def tree(self, *files):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for name in files:
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text('')
        return root

    def test_discovers_files_and_directory_targets_but_not_modules(self):
        root = self.tree('alpha.rs', 'beta/main.rs', 'common/mod.rs', 'learning_loop/support.rs')
        self.assertEqual(rust_tests.integration_targets(root), ['alpha', 'beta'])

    def test_unlisted_target_runs_in_the_parallel_batch(self):
        parallel, serial = rust_tests.batches(['brand_new', 'postgres'], serial={'postgres'})
        self.assertEqual(parallel, ['brand_new'])
        self.assertEqual(serial, ['postgres'])

    def test_serial_entry_without_a_target_fails_clearly(self):
        with self.assertRaisesRegex(SystemExit, 'renamed_away'):
            rust_tests.batches(['postgres'], serial={'postgres', 'renamed_away'})

    def test_no_targets_fails(self):
        with self.assertRaisesRegex(SystemExit, 'No Rust integration test targets'):
            rust_tests.integration_targets(self.tree())

    def test_repository_targets_all_run(self):
        targets = rust_tests.integration_targets()
        parallel, serial = rust_tests.batches(targets)
        self.assertEqual(sorted(parallel + serial), targets)
        self.assertEqual(set(serial), rust_tests.SERIAL_TESTS)
        self.assertIn('learning_loop', parallel)


if __name__ == '__main__':
    unittest.main()
