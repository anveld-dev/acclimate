"""Fixtures close what they opened when they fail to start."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scripts.testing import identity, mail


class MailpitStartFailureTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.opened = []
        real_open = Path.open

        def tracking_open(path, *args, **kwargs):
            stream = real_open(path, *args, **kwargs)
            self.opened.append(stream)
            return stream
        patcher = patch.object(Path, 'open', tracking_open)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_missing_binary_opens_nothing(self):
        with patch.object(mail, 'binary', side_effect=RuntimeError('Unsupported native platform')):
            with self.assertRaisesRegex(RuntimeError, 'Unsupported'):
                mail.MailpitFixture(self.directory)
        self.assertEqual(self.opened, [])

    def test_binary_that_cannot_start_closes_the_log(self):
        with patch.object(mail, 'binary', return_value=self.directory / 'absent-mailpit'):
            with self.assertRaises(FileNotFoundError):
                mail.MailpitFixture(self.directory)
        self.assertEqual(len(self.opened), 1)
        self.assertTrue(self.opened[0].closed)

    def test_readiness_failure_stops_the_process_and_closes_the_log(self):
        class Process:
            terminated = False
            def poll(self): return None if not self.terminated else 0
            def terminate(self): self.terminated = True
            def wait(self, timeout=None): return 0
        process = Process()
        with patch.object(mail, 'binary', return_value='mailpit'), \
                patch.object(mail.subprocess, 'Popen', return_value=process), \
                patch.object(mail, 'wait_url', side_effect=RuntimeError('not ready')):
            with self.assertRaisesRegex(RuntimeError, 'not ready'):
                mail.MailpitFixture(self.directory)
        self.assertTrue(process.terminated)
        self.assertTrue(self.opened[0].closed)


class SecureServerStartFailureTests(unittest.TestCase):
    def test_bad_certificate_closes_the_listening_socket(self):
        closed = []

        class Server(identity.ThreadingHTTPServer):
            def server_close(self):
                closed.append(True)
                super().server_close()

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(identity, 'certificate', return_value=(Path(directory) / 'no.pem', Path(directory) / 'no.key')), \
                patch.object(identity, 'ThreadingHTTPServer', Server):
            with self.assertRaises(OSError):
                identity.SecureServer()._start(directory, identity.BaseHTTPRequestHandler)
        self.assertEqual(closed, [True])


if __name__ == '__main__':
    unittest.main()
