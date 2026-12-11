#!/usr/bin/env python3
"""Run Rust tests against an isolated PostgreSQL cluster, never the demo database.

The service's integration test targets are found in tests/ at startup, so a new target
runs without an entry here. Targets named in SERIAL_TESTS run one test at a time; every
other target runs in the parallel batch.
"""
import argparse
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# These targets share process-wide or database-wide state between their tests, so they run
# with --test-threads=1. Add a target here only when its tests cannot run side by side.
SERIAL_TESTS = frozenset({
    'process_ownership',
    'access_remediation',
    'http_contract',
    'integrations',
    'machine_tokens',
    'native_publication',
    'operation_recovery',
    'postgres',
    'production_authority',
    'productization_regressions',
    'workspace_access',
})


def integration_targets(tests_dir=ROOT / 'tests'):
    """Cargo's automatically discovered test targets: tests/*.rs and tests/*/main.rs."""
    targets = {path.stem for path in tests_dir.glob('*.rs')}
    targets |= {path.parent.name for path in tests_dir.glob('*/main.rs')}
    if not targets:
        raise SystemExit(f'No Rust integration test targets were found in {tests_dir}')
    return sorted(targets)


def batches(targets, serial=SERIAL_TESTS):
    """Split the targets into the parallel batch and the single-threaded batch."""
    missing = sorted(set(serial) - set(targets))
    if missing:
        raise SystemExit(
            f'SERIAL_TESTS in {Path(__file__).name} names targets that tests/ does not have: '
            + ', '.join(missing))
    parallel = [target for target in targets if target not in serial]
    return parallel, [target for target in targets if target in serial]


def test_args(targets):
    args = []
    for target in targets:
        args.extend(['--test', target])
    return args


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-bin', required=True)
    args = parser.parse_args()
    parallel, serial = batches(integration_targets())
    from scripts.productization.qualify import Harness
    h = Harness(args.pg_bin)
    try:
        h.start_database()
        env = dict(h.env, ACCLIMATE_TEST_DATABASE_URL=h.env['DATABASE_URL'])
        # Every target of the shared address library, including doctests. It needs no database.
        subprocess.run(
            [
                'scripts/cargo-agent',
                'test',
                '--locked',
                '-p',
                'acclimate-provider-address',
                '--',
                '--include-ignored',
                '--test-threads=4',
            ],
            cwd=ROOT,
            env=env,
            check=True,
        )
        subprocess.run(
            [
                'scripts/cargo-agent',
                'test',
                '--locked',
                '-p',
                'acclimate-service',
                '-p',
                'acclimate-executor-protocol',
                '--lib',
                *test_args(parallel),
                '--',
                '--include-ignored',
                '--test-threads=4',
            ],
            cwd=ROOT,
            env=env,
            check=True,
        )
        # Without a --test, Cargo would run every target of the package single-threaded.
        if not serial:
            return
        subprocess.run(
            [
                'scripts/cargo-agent',
                'test',
                '--locked',
                '-p',
                'acclimate-service',
                *test_args(serial),
                '--',
                '--include-ignored',
                '--test-threads=1',
            ],
            cwd=ROOT,
            env=env,
            check=True,
        )
    finally:
        h.close()


if __name__ == '__main__':
    main()
