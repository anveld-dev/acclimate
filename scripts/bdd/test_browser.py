"""The browser fixture stops what it started when a later setup step fails."""
import importlib
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


def load_browser():
    """Import the fixture module, standing in for Playwright where only behave is installed."""
    try:
        import playwright.sync_api  # noqa: F401
    except ImportError:
        stub = types.ModuleType('playwright.sync_api')
        stub.Error, stub.expect = Exception, None
        with patch.dict(sys.modules, {'playwright': types.ModuleType('playwright'), 'playwright.sync_api': stub}):
            return importlib.import_module('scripts.bdd.browser')
    return importlib.import_module('scripts.bdd.browser')


browser = load_browser()


class FakeProxy:
    instances = []

    def __init__(self, directory, target, api_target=None):
        self.base, self.ca_path, self.closed = 'https://localhost:1', Path(directory) / 'ca.pem', False
        FakeProxy.instances.append(self)

    def close(self):
        self.closed = True


class FailingIdentity:
    issuer, client_id, client_secret = 'https://issuer.invalid', 'client', 'secret'
    ca_path = Path('/nonexistent/identity-ca.pem')

    def __init__(self, register_error=None):
        self.register_error = register_error

    def register_client(self, origin):
        if self.register_error:
            raise self.register_error


class BrowserSetupFailureTests(unittest.TestCase):
    def world(self, identity):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        harness = types.SimpleNamespace(dir=Path(temp.name), base='http://127.0.0.1:2', env={}, project='p',
                                        identity=lambda: identity)
        return types.SimpleNamespace(h=harness, prepare_browser_identity=lambda: 'operator',
                                     console_token='c', login_token='l')

    def build(self, world):
        FakeProxy.instances.clear()
        with patch.object(browser, 'TLSProxy', FakeProxy), \
                patch.object(browser, 'ConsoleProcess', side_effect=AssertionError('must not start')):
            with self.assertRaises(Exception) as failure:
                browser.BrowserFixture(world)
        self.assertEqual(len(FakeProxy.instances), 1)
        return failure.exception, FakeProxy.instances[0]

    def test_client_registration_failure_stops_the_proxy(self):
        error, proxy = self.build(self.world(FailingIdentity(RuntimeError('registration refused'))))
        self.assertEqual(str(error), 'registration refused')
        self.assertTrue(proxy.closed)

    def test_ca_write_failure_stops_the_proxy(self):
        error, proxy = self.build(self.world(FailingIdentity()))
        self.assertIsInstance(error, FileNotFoundError)
        self.assertTrue(proxy.closed)


if __name__ == '__main__':
    unittest.main()
