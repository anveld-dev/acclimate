#!/usr/bin/env python3
"""Run Rust tests against an isolated PostgreSQL cluster, never the demo database."""
import argparse
import subprocess
from qualify import Harness, ROOT

BATCH_1_TESTS = [
    'grant_preflight',
    'native_content',
    'optimizer_provider_http',
    'proposal_patch',
    'runtime_preflight',
    'production_schema',
    'learning_loop',
]

BATCH_2_TESTS = [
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
]


def test_args(targets):
    args = []
    for target in targets:
        args.extend(['--test', target])
    return args


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-bin', required=True)
    args = parser.parse_args()
    h = Harness(args.pg_bin)
    try:
        h.start_database()
        env = dict(h.env, ACCLIMATE_TEST_DATABASE_URL=h.env['DATABASE_URL'])
        subprocess.run(
            [
                'scripts/cargo-agent',
                'test',
                '--locked',
                '-p',
                'acclimate-provider-address',
                '--lib',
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
                *test_args(BATCH_1_TESTS),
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
                *test_args(BATCH_2_TESTS),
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
