#!/usr/bin/env python3
"""Run the Python unit tests under scripts/, found by name instead of listed by hand.

Every file named test_*.py below scripts/ is a unit test and runs here. These tests need
no PostgreSQL server, Docker daemon, browser or Keycloak. The gates that do need them have
other names (qualify.py, rust_tests.py, container_check.py and so on) and their own jobs.
Pass directories or files to run only the tests below them.
"""
import argparse
import os
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'scripts'


def test_modules(selection=()):
    """Dotted module names of the unit tests at or below each selected path."""
    chosen = [(ROOT / path).resolve() for path in selection] or [SCRIPTS]
    for path in chosen:
        if not path.exists() or not (path == SCRIPTS or path.is_relative_to(SCRIPTS)):
            raise SystemExit(f'{path} is not a path below scripts/')
    found = set()
    for path in chosen:
        files = [path] if path.is_file() else path.rglob('test_*.py')
        found.update(file for file in files
                     if file.name.startswith('test_') and file.suffix == '.py'
                     and not any(part.startswith('.') or part in ('node_modules', '__pycache__')
                                 for part in file.relative_to(ROOT).parts))
    return sorted('.'.join(file.relative_to(ROOT).with_suffix('').parts) for file in found)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('paths', nargs='*', help='Directories or files below scripts/ (default: all of scripts/)')
    parser.add_argument('--list', action='store_true', help='Print the test modules and exit')
    parser.add_argument('-q', '--quiet', action='store_true')
    args = parser.parse_args()
    modules = test_modules(args.paths)
    if args.list:
        print('\n'.join(modules))
        return 0
    if not modules:
        raise SystemExit('No test_*.py files were found; a run that tests nothing must not pass')
    os.chdir(ROOT)
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    # A module that fails to import becomes a failing test, so it cannot drop out unnoticed.
    suite = unittest.TestSuite()
    empty = []
    for module in modules:
        tests = unittest.defaultTestLoader.loadTestsFromName(module)
        if not tests.countTestCases():
            empty.append(module)
        suite.addTests(tests)
    result = unittest.TextTestRunner(verbosity=1 if args.quiet else 2).run(suite)
    ran = result.testsRun - len(result.skipped)
    print(f'{ran} tests ran in {len(modules)} modules ({len(result.skipped)} skipped)')
    # A test file that holds no test, or a run where every test skipped, checked nothing.
    for module in empty:
        print(f'{module} defines no tests', file=sys.stderr)
    return 0 if result.wasSuccessful() and ran and not empty else 1


if __name__ == '__main__':
    raise SystemExit(main())
