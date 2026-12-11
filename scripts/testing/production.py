"""Private test configuration for the real production service (no authentication bypass).

It never reads dotenv, user configuration or a database URL.
"""
import json
import os


# Fixtures keep these credentials in the token map so they can call as them, but the service
# takes them from ACCLIMATE_LOGIN_TOKEN and ACCLIMATE_CONSOLE_TOKEN. A machine grant would make
# them machine principals with publish rights.
NOT_MACHINE_PRINCIPALS = frozenset({'login-authority', 'console-transport'})


def machine_grants(tokens, project, outsider_prefix='other-'):
    """ACCLIMATE_AUTH for one token per principal. The outsider's grant names another workspace."""
    return json.dumps([dict(token=token, principalId=principal,
                            workspaceId=outsider_prefix + project if principal == 'outsider' else project,
                            rights=['read'] if principal in ('viewer', 'outsider') else
                            ['read', 'write'] if principal in ('evaluator', 'other') else
                            ['read', 'write', 'promote'])
                       for principal, token in tokens.items()
                       if principal not in NOT_MACHINE_PRINCIPALS])


def service_env(*, database_url, bind, tokens, login_token, console_token,
                project='product-gate', issuer='https://identity.example.invalid', base_env=None):
    env = {k: v for k, v in (os.environ if base_env is None else base_env).items()
           if not k.startswith(('ACCLIMATE_', 'CONSOLE_')) and k not in
           ('DATABASE_URL', 'EVALUATION_TEST_DATABASE_URL', 'ACCLIMATE_TEST_DATABASE_URL')}
    env.update(DATABASE_URL=database_url, ACCLIMATE_BIND=bind, ACCLIMATE_INTERNAL_BIND="127.0.0.1:0",
               ACCLIMATE_AUTH=machine_grants(tokens, project), ACCLIMATE_LOGIN_TOKEN=login_token,
               ACCLIMATE_CONSOLE_TOKEN=console_token, ACCLIMATE_OIDC_ISSUER=issuer,
               ACCLIMATE_OPERATORS=json.dumps([dict(issuer=issuer, subject='operator')]))
    return env
