"""Failure diagnostics leave the fixture directory only redacted, and only after a failure."""
import contextlib
import io
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from executor.tests import sandbox
from scripts.productization.qualify import Harness
from scripts.testing import diagnostics
from scripts.testing.diagnostics import ARTIFACTS_ENV, CommandFailed, describe, keep, location, redact


def quiet(function, *args, **kwargs):
    with contextlib.redirect_stderr(io.StringIO()) as stderr:
        return function(*args, **kwargs), stderr.getvalue()


class RedactionTests(unittest.TestCase):
    def test_known_and_ambient_credentials_are_removed(self):
        token, ambient = 'fixture-token-value', 'ambient-value-123'
        with patch.dict(os.environ, {'SOME_API_TOKEN': ambient, 'UNRELATED': 'kept-value-456'}):
            text = redact(f'used {token} and {ambient} with kept-value-456', [token])
        self.assertEqual(text, 'used [redacted] and [redacted] with kept-value-456')

    def test_json_grants_give_up_their_tokens_but_not_their_names(self):
        grants = '[{"token":"grant-token-value","principalId":"operator","rights":["read"]}]'
        found = diagnostics.env_secrets({'ACCLIMATE_AUTH': grants, 'ACCLIMATE_BIND': '127.0.0.1:1'})
        self.assertEqual(found, {grants, 'grant-token-value'})

    def test_credential_shapes_are_removed_without_knowing_the_value(self):
        for text, expected in [
            ('Authorization: Bearer abc.def-123', 'Authorization: [redacted]'),
            ('sent Bearer abc.def-123 upstream', 'sent Bearer [redacted] upstream'),
            ('postgresql://acclimate:hunter2@postgres:5432/db', 'postgresql://acclimate:[redacted]@postgres:5432/db'),
            ('GET /auth/callback?code=abc&iss=x', 'GET /auth/callback?code=[redacted]&iss=x'),
            ('client_secret=abc scope=openid', 'client_secret=[redacted] scope=openid'),
            # Longer than a SHA-256 digest; a 64-digit run is left to the known-value pass.
            ('session ' + 'a1' * 40, 'session [redacted]'),
            ('session ' + 'aB3_' * 11, 'session [redacted]'),
            ('{"password":"hunter2","client_secret":"s3","code":"denied"}',
             '{"password":"[redacted]","client_secret":"[redacted]","code":"denied"}'),
            ('{"apiKey": "sk-\\"x"}', '{"apiKey": "[redacted]"}'),
            ('GET /v1?api_key=abc&sig=def&limit=5', 'GET /v1?api_key=[redacted]&sig=[redacted]&limit=5'),
            ('code=SplxlOBeZQQYbYS6WxSbIA&grant_type=authorization_code',
             'code=[redacted]&grant_type=authorization_code'),
            ('x-api-key: 0123abcd', 'x-api-key: [redacted]'),
            ('Authorization: Token abcdefgh', 'Authorization: [redacted]'),
            ('Cookie: acclimate_session=abc; other=1\nnext line', 'Cookie: [redacted]\nnext line'),
            ('ACCLIMATE_PROVIDER_KEY=hunter2hunter2 OPENAI_API_KEY=sk-abc123',
             'ACCLIMATE_PROVIDER_KEY=[redacted] OPENAI_API_KEY=[redacted]'),
            ('export DB_PASSWORD="two words" next', 'export DB_PASSWORD=[redacted] next'),
            ('password: hunter2hunter2', 'password: [redacted]'),
            ('auth:\n  client_secret: "abc def"\n  - token: abc\nport: 5432',
             'auth:\n  client_secret: [redacted]\n  - token: [redacted]\nport: 5432'),
            ('login failed for password:hunter2, retrying', 'login failed for password:[redacted], retrying'),
            ('{\n  "password": "hunter2"\n}', '{\n  "password": "[redacted]"\n}'),
            ('issued acm_' + 'a1' * 32 + ' once', 'issued [redacted] once'),
            ('key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIB+a/b\nxyz\n-----END RSA PRIVATE KEY-----\nafter',
             'key:\n[redacted]\nafter'),
        ]:
            with self.subTest(text=text):
                self.assertEqual(redact(text), expected)

    def test_digests_and_commit_shas_stay_readable(self):
        expected, actual = 'sha256:' + 'ab' * 32, 'sha256:' + 'cd' * 32
        for text in [
            f'digest mismatch: expected {expected} got {actual}',
            '{"requestFingerprint":"' + expected + '"}',
            'image@sha512:' + 'ef' * 64,
            'integrity sha512-' + 'aB3+/x' * 14 + 'aB==',
            'SHA256:' + 'AB' * 32,
            'ab' * 32 + '  acclimate-0.1.0.tgz',
            'HEAD is now at 3923d3c8a1b2c3d4e5f60718293a4b5c6d7e8f90 Harden codebase',
            'fatal: bad object 3923d3c8a1b2c3d4e5f60718293a4b5c6d7e8f903923d3c8a1b2c3d4e5f60718',
        ]:
            with self.subTest(text=text):
                self.assertEqual(redact(text), text)
        # The known-value pass still removes a generated hex token of the same length.
        token = 'ab' * 32
        self.assertEqual(redact(f'grant {token}', [token]), 'grant [redacted]')

    def test_a_known_secret_is_removed_in_json_and_url_spellings(self):
        secret = 'pa ss"w/rd+1'
        for written in ['pa ss\\"w/rd+1', 'pa%20ss%22w%2Frd%2B1', 'pa+ss%22w%2Frd%2B1']:
            with self.subTest(written=written):
                self.assertEqual(redact('value=' + written + ';', [secret]), 'value=[redacted];')
        # Secrets arrive in any container, and as bytes.
        self.assertEqual(redact('a known-value b', (item for item in [b'known-value'])), 'a [redacted] b')
        self.assertEqual(redact('a known-value b', {'k': 'known-value'}.values()), 'a [redacted] b')

    def test_a_read_that_starts_mid_file_drops_its_first_partial_line(self):
        self.assertEqual(diagnostics.whole_lines('ret-tail\nnext\n', True), 'next\n')
        self.assertEqual(diagnostics.whole_lines('first\nnext\n', False), 'first\nnext\n')
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory, 'service.log')
            log.write_text('x' * (64 * 1024) + 'SECRETTAIL\nlast line\n')
            self.assertEqual(diagnostics.log_tail(log), 'last line')

    def test_ordinary_log_text_survives(self):
        for text in [
            'test failure_feedback::waiting_loop_reports_the_tasks_needed_and_the_next_round_time ... FAILED',
            'round 6f1c2a3e-8b7d-4c1e-9f00-1234567890ab state=completed exit code=1',
            'FATAL:  postmaster became multithreaded during startup',
            '/var/folders/sx/T/acclimate-productization-r5kug6n1/pg/postmaster.pid',
            'container acclimate-qual-0123456789ab-keycloak-db-1 is unhealthy',
            'migration 0003_connected_learning_replay_obligations_and_more failed',
            'test outcome_returns_401_for_unauthenticated_and_403_for_wrong_workspace ... ok',
            'workspace keycloak-0123456789abcdef0123456789abcdef/content',
            'HTTP Basic authentication is not supported',
            '{"error":{"code":"invalid_content","message":"Invalid path parameter"}}',
            'process exited with code=75',
            'error: invalid token: expired',
            'idempotency key=abc retried',
        ]:
            with self.subTest(text=text):
                self.assertEqual(redact(text), text)

    def test_command_failure_message_carries_redacted_output(self):
        error = CommandFailed(1, ['psql', '-c', "SELECT 'fixture-token-value'"], '',
                              'ERROR:  relation "missing" does not exist near fixture-token-value\n',
                              ['fixture-token-value'])
        self.assertIsInstance(error, subprocess.CalledProcessError)
        self.assertIn('relation "missing" does not exist', str(error))
        self.assertIn('returned non-zero exit status 1', str(error))
        self.assertNotIn('fixture-token-value', str(error))

    def test_description_keeps_the_failing_line_and_drops_the_credential(self):
        try:
            assert 'fixture-token-value' == 'other', 'compared fixture-token-value'
        except AssertionError as error:
            report, where = describe(error, ['fixture-token-value']), location(error)
        self.assertRegex(where, r'^scripts/testing/test_diagnostics\.py:\d+ in test_description')
        self.assertIn('test_diagnostics.py', report)
        self.assertIn('AssertionError: compared [redacted]', report)
        self.assertNotIn("compared fixture-token-value", report)


class KeepTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.log = self.root / 'service.log'
        self.log.write_text('started with fixture-token-value\n')

    def test_nothing_is_kept_without_the_variable(self):
        with patch.dict(os.environ), patch.object(diagnostics, '_hinted', False):
            os.environ.pop(ARTIFACTS_ENV, None)
            kept, message = quiet(keep, ['fixture-token-value'], [self.log])
        self.assertIsNone(kept)
        self.assertIn(ARTIFACTS_ENV, message)
        self.assertEqual(sorted(path.name for path in self.root.iterdir()), ['service.log'])

    def test_logs_and_notes_are_kept_redacted_and_private(self):
        with patch.dict(os.environ, {ARTIFACTS_ENV: str(self.root / 'kept')}):
            kept, _ = quiet(keep, ['fixture-token-value'], [self.log, self.root / 'absent.log'],
                            {'failure.txt': 'failed with fixture-token-value'}, label='gate')
        self.assertEqual(kept.parent, (self.root / 'kept').resolve())
        self.assertTrue(kept.name.startswith('gate-'))
        self.assertEqual((kept / 'service.log').read_text(), 'started with [redacted]\n')
        self.assertEqual((kept / 'failure.txt').read_text(), 'failed with [redacted]')
        self.assertEqual(stat.S_IMODE((kept / 'service.log').stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(kept.stat().st_mode), 0o700)


class HarnessLogTests(unittest.TestCase):
    """The harness needs no PostgreSQL to be constructed, written to and closed."""

    def close(self, failed, flagged=False):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {ARTIFACTS_ENV: directory}):
            harness = Harness('/nonexistent/postgresql/bin')
            discarded = harness.tokens['operator']
            harness.tokens = {'operator': 'replacement-token-value'}
            harness.log.write(f'grants {discarded} then replacement-token-value and {harness.login_token}\n')
            harness.log.flush()
            fixture = harness.dir
            harness.failed = flagged
            if isinstance(failed, BaseException):
                try:
                    raise failed
                except BaseException:
                    quiet(harness.close)
            else:
                quiet(harness.close, failed)
            self.assertFalse(fixture.exists())
            return {path.name: path.read_text() for path in Path(directory).glob('*/*')}

    def test_passing_run_keeps_nothing(self):
        self.assertEqual(self.close(None), {})
        self.assertEqual(self.close(SystemExit(0)), {})

    def test_failure_keeps_logs_without_current_or_discarded_credentials(self):
        for failed, flagged in [(True, False), (None, True), (RuntimeError('gate failed'), False),
                                (SystemExit('gate failed'), False)]:
            with self.subTest(failed=failed, flagged=flagged):
                self.assertEqual(self.close(failed, flagged),
                                 {'service.log': 'grants [redacted] then [redacted] and [redacted]\n'})

    def test_database_tool_failure_reports_what_the_tool_wrote(self):
        harness = Harness('/bin')
        self.addCleanup(lambda: quiet(harness.close, False))
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            harness.pg('ls', '/nonexistent-' + harness.tokens['operator'])
        self.assertIn('No such file or directory', str(failure.exception))
        self.assertNotIn(harness.tokens['operator'], str(failure.exception))


class RequiredGateTests(unittest.TestCase):
    """A gate that cannot run must fail in CI. A skip there passes the job with nothing tested."""

    def environment(self, **values):
        environment = {key: value for key, value in os.environ.items() if key not in ('CI', 'ACCLIMATE_TEST_REQUIRE')}
        return patch.dict(os.environ, {**environment, **values}, clear=True)

    def test_ci_and_the_explicit_variable_require_the_gate(self):
        for values, required in [({}, False), ({'CI': 'true'}, True), ({'CI': 'false'}, False),
                                 ({'ACCLIMATE_TEST_REQUIRE': '1'}, True),
                                 ({'CI': 'true', 'ACCLIMATE_TEST_REQUIRE': '0'}, False),
                                 ({'CI': 'true', 'ACCLIMATE_TEST_REQUIRE': 'off'}, False)]:
            with self.subTest(values=values), self.environment(**values):
                self.assertEqual(sandbox.gate_required(), required)
                with self.assertRaises(RuntimeError if required else unittest.SkipTest):
                    sandbox.unavailable('PostgreSQL server tools unavailable')

    def run_gate(self, available, **values):
        with self.environment(**values), patch.object(sandbox, 'docker_available', return_value=available):
            @sandbox.requires_docker
            class Gate(unittest.TestCase):
                def test_runs(self):
                    pass
        result = unittest.TestResult()
        unittest.defaultTestLoader.loadTestsFromTestCase(Gate).run(result)
        return result

    def test_missing_docker_skips_locally_and_fails_where_required(self):
        local = self.run_gate(False)
        self.assertTrue(local.wasSuccessful())
        self.assertEqual(len(local.skipped), 1)
        required = self.run_gate(False, CI='true')
        self.assertFalse(required.wasSuccessful())
        self.assertEqual((len(required.errors), required.testsRun), (1, 0))
        present = self.run_gate(True, CI='true')
        self.assertEqual((present.wasSuccessful(), present.testsRun), (True, 1))


if __name__ == '__main__':
    unittest.main()
