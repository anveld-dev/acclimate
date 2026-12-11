"""The production test configuration grants machine rights only to machine principals."""
import json
import unittest

from scripts.testing.production import machine_grants, service_env


class MachineGrantTests(unittest.TestCase):
    tokens = {'operator': 'operator-token', 'viewer': 'viewer-token', 'outsider': 'outsider-token',
              'login-authority': 'login-token', 'console-transport': 'console-token'}

    def test_login_and_console_credentials_never_become_machine_principals(self):
        grants = json.loads(machine_grants(self.tokens, 'gate'))
        self.assertEqual({grant['principalId'] for grant in grants}, {'operator', 'viewer', 'outsider'})
        self.assertNotIn('login-token', json.dumps(grants))
        self.assertNotIn('console-token', json.dumps(grants))

    def test_rights_and_workspaces_follow_the_principal(self):
        grants = {grant['principalId']: grant for grant in json.loads(machine_grants(self.tokens, 'gate', 'outside-'))}
        self.assertEqual(grants['operator']['rights'], ['read', 'write', 'promote'])
        self.assertEqual(grants['viewer']['rights'], ['read'])
        self.assertEqual((grants['outsider']['workspaceId'], grants['outsider']['rights']), ('outside-gate', ['read']))

    def test_service_env_uses_the_same_filter(self):
        env = service_env(database_url='postgresql://x@127.0.0.1:1/postgres', bind='127.0.0.1:2',
                          tokens=self.tokens, login_token='login-token', console_token='console-token',
                          base_env={})
        principals = {grant['principalId'] for grant in json.loads(env['ACCLIMATE_AUTH'])}
        self.assertEqual(principals, {'operator', 'viewer', 'outsider'})
        self.assertEqual((env['ACCLIMATE_LOGIN_TOKEN'], env['ACCLIMATE_CONSOLE_TOKEN']), ('login-token', 'console-token'))


if __name__ == '__main__':
    unittest.main()
