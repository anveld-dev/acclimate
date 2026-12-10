"""Keycloak operator, workspace bootstrap, configuration, and CA client-file helpers."""

import json
import os
from pathlib import Path
import ssl
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import Request
from uuid import UUID, uuid4

from scripts.local.ports import DEFAULT
from scripts.local.provider import learning_settings, mail_settings
from scripts.local.state import write_env, write_file

CONSOLE = DEFAULT.console
API = DEFAULT.api
KEYCLOAK = DEFAULT.keycloak
ISSUER = DEFAULT.issuer
ADMIN = 'bootstrap-admin'
OPERATOR = 'operator@acclimate.invalid'
CLIENT = 'acclimate-console'
PROJECT = 'local-demo'
PRINCIPAL = 'local-runtime'
ADOPTION_REASON = 'local stack bootstrap'
EXAMPLE_BUNDLE = 'Example agent'
EXAMPLE_CHANNEL = 'stable'
EXAMPLE_PAYLOAD = dict(schemaVersion=1, files=[dict(
    path='instructions.md', kind='instruction',
    text='You are a support agent for a small software company.\n\n'
         'Answer in two short paragraphs. Ask one clarifying question when the request is ambiguous.\n',
)])
CA_BUNDLE_CANDIDATES = (
    '/etc/ssl/cert.pem',
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/ssl/ca-bundle.pem',
    '/opt/homebrew/etc/ca-certificates/cert.pem',
    '/usr/local/etc/ca-certificates/cert.pem',
)


def write_infrastructure(state, values, ports=DEFAULT):
    for secret in ('postgres', 'keycloak_postgres'):
        write_file(state / (secret.replace('_', '-') + '-password'), values[secret].encode() + b'\n')
    write_env(state / 'keycloak.env', dict(
        KC_DB_PASSWORD=values['keycloak_postgres'],
        KC_BOOTSTRAP_ADMIN_USERNAME=ADMIN,
        KC_BOOTSTRAP_ADMIN_PASSWORD=values['keycloak_admin'],
        ACCLIMATE_CONSOLE_ORIGIN=ports.console,
        ACCLIMATE_OIDC_CLIENT_SECRET=values['oidc_client'],
    ))


def write_application(state, values, subject, ports=DEFAULT, environ=os.environ, learning=None):
    if learning is None:
        learning = learning_settings(state, environ)
    write_env(state / 'service.env', dict(
        DATABASE_URL=f"postgresql://acclimate:{values['postgres']}@postgres:5432/acclimate",
        ACCLIMATE_OIDC_ISSUER=ports.issuer,
        ACCLIMATE_LOGIN_TOKEN=values['login'],
        ACCLIMATE_CONSOLE_TOKEN=values['console'],
        ACCLIMATE_OPERATORS=json.dumps([dict(issuer=ports.issuer, subject=str(UUID(subject)))]),
        ACCLIMATE_AUTH=json.dumps([dict(token=values['runtime'], principalId=PRINCIPAL,
                                        workspaceId=PROJECT, rights=['read', 'write'])]),
        ACCLIMATE_CONSOLE_ORIGIN=ports.console,
        ACCLIMATE_SMTP_HOST='mailpit',
        ACCLIMATE_SMTP_PORT=1025,
        ACCLIMATE_SMTP_FROM='Acclimate <noreply@acclimate.local>',
        ACCLIMATE_SMTP_TLS='none',
        ACCLIMATE_PROVIDER_ENCRYPTION_KEY=values['provider_key'],
        **learning,
    ))
    write_env(state / 'console.env', dict(
        CONSOLE_ORIGIN=ports.console,
        CONSOLE_SERVICE_URL='http://127.0.0.1:3000',
        CONSOLE_PUBLIC_API_URL=ports.api,
        CONSOLE_OIDC_ISSUER=ports.issuer,
        CONSOLE_OIDC_CLIENT_ID=CLIENT,
        CONSOLE_OIDC_CLIENT_SECRET=values['oidc_client'],
        CONSOLE_LOGIN_TOKEN=values['login'],
        CONSOLE_SERVICE_TOKEN=values['console'],
        CONSOLE_ALLOW_EDITS='true',
    ))
    config = dict(schemaVersion=1, serviceUrl=ports.api, workspaceId=PROJECT,
                  scope=PRINCIPAL, token=values['runtime'],
                  cacheDir=str(state / 'pull-cache'))
    write_file(state / 'pull.json', (json.dumps(config, indent=2) + '\n').encode())


def keycloak_operator(opener, values, expected_subject=None, ports=DEFAULT):
    token_url = ports.keycloak + '/realms/master/protocol/openid-connect/token'
    form = urlencode(dict(client_id='admin-cli', grant_type='password',
                         username=ADMIN, password=values['keycloak_admin'])).encode()
    with opener.open(Request(token_url, data=form), timeout=15) as response:
        token = json.load(response)['access_token']
    headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}
    realm = ports.keycloak + '/admin/realms/acclimate'
    users = realm + '/users'
    exact_user = Request(users + '?' + urlencode(dict(username=OPERATOR, exact='true')), headers=headers)

    def lookup():
        with opener.open(exact_user, timeout=15) as response:
            return json.load(response)

    matches = lookup()
    if not matches and expected_subject is None:
        user = dict(username=OPERATOR, email=OPERATOR, emailVerified=True, enabled=True,
                    firstName='Local', lastName='Operator',
                    credentials=[dict(type='password', value=values['operator'], temporary=False)])
        with opener.open(Request(users, data=json.dumps(user).encode(), headers=headers), timeout=15):
            pass
        matches = lookup()
    if len(matches) != 1 or matches[0]['username'] != OPERATOR:
        raise ValueError('Could not identify the local Keycloak operator.')
    subject = str(UUID(matches[0]['id']))
    if expected_subject is not None and subject != expected_subject:
        raise ValueError('The local Keycloak operator subject changed. Restore the realm or reset the stack.')

    settings = mail_settings('mailpit')
    with opener.open(Request(realm, headers=headers), timeout=15) as response:
        current = json.load(response)
    if any(current.get(key) != value for key, value in settings.items()):
        update = Request(realm, data=json.dumps(settings).encode(), headers=headers, method='PUT')
        with opener.open(update, timeout=15):
            pass

    # Keycloak keeps the redirect from its first realm import. An earlier start that
    # failed before saving its ports may have imported a different console address.
    clients = Request(realm + '/clients?' + urlencode(dict(clientId=CLIENT)), headers=headers)
    with opener.open(clients, timeout=15) as response:
        found = json.load(response)
    if len(found) != 1 or found[0].get('clientId') != CLIENT:
        raise ValueError('Could not find the local console client in Keycloak.')
    redirect = [ports.console + '/auth/callback']
    if found[0].get('redirectUris') != redirect:
        client = {**found[0], 'redirectUris': redirect}
        update = Request(realm + '/clients/' + quote(found[0]['id'], safe=''),
                         data=json.dumps(client).encode(), headers=headers, method='PUT')
        with opener.open(update, timeout=15):
            pass
    return subject


def probe(opener, url, field, expected):
    # Caddy's health endpoint can come up before its TLS listeners are ready.
    deadline = time.monotonic() + 15
    while True:
        try:
            with opener.open(url, timeout=3) as response:
                result = json.load(response)
            break
        except URLError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.5)
    if result.get(field) != expected:
        raise ValueError(f'Unexpected {field} from {url}')


def api(opener, ports, method, route, token, session=None, body=None, mutation=False):
    headers = {'Authorization': 'Bearer ' + token, 'Accept': 'application/json'}
    if session is not None:
        headers['X-Acclimate-Session'] = session
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers['Content-Type'] = 'application/json'
    if mutation:
        headers['Idempotency-Key'] = str(uuid4())
    with opener.open(Request(ports.api + route, data=data, headers=headers, method=method),
                     timeout=30) as response:
        raw = response.read()
    return json.loads(raw) if raw else None


def seed_example(call):
    """Publish a small example bundle to its default channel."""
    scope = f'/v1/workspaces/{PROJECT}/bundles'
    bundles = call('GET', scope + '?limit=100')['items']
    bundle = next((item for item in bundles if item['name'] == EXAMPLE_BUNDLE), None)
    if bundle is None:
        if bundles:
            return None
        bundle = call('POST', scope, body=dict(name=EXAMPLE_BUNDLE), mutation=True)
    bundle_scope = scope + '/' + quote(bundle['id'], safe='')
    channels = call('GET', bundle_scope + '/channels?limit=100')['items']
    if not any(channel['name'] == EXAMPLE_CHANNEL for channel in channels):
        version = call('POST', bundle_scope + '/versions', body=dict(payload=EXAMPLE_PAYLOAD), mutation=True)
        call('POST', f'{bundle_scope}/channels/{EXAMPLE_CHANNEL}/releases', mutation=True, body=dict(
            versionId=version['id'], expectedRevision='0',
            unevaluatedReason='Example bundle published by npm run local:up'))
    return bundle['id']


def bootstrap_workspace(opener, values, subject, ports):
    """Adopt local-demo for the bootstrap operator and publish an example bundle.

    This uses the console's own server path: a login-token session for the verified
    Keycloak operator, then the audited adoption route with a recorded reason.
    """
    session = api(opener, ports, 'POST', '/v1/auth/sessions', values['login'], body=dict(
        issuer=ports.issuer, subject=subject, email=OPERATOR, emailVerified=True,
        displayName='Local Operator'))['secret']

    def call(method, route, body=None, mutation=False):
        return api(opener, ports, method, route, values['console'], session, body, mutation)

    try:
        try:
            call('POST', '/v1/auth/workspace-adoptions', dict(workspaceId=PROJECT, reason=ADOPTION_REASON))
        except HTTPError as error:
            if error.code != 409:
                raise
            return dict(adopted=False, bundle=None)
        return dict(adopted=True, bundle=seed_example(call))
    finally:
        try:
            call('DELETE', '/v1/auth/session')
        except (HTTPError, URLError):
            pass


def shell_value(value):
    return "'" + str(value).replace("'", "'\\''") + "'"


def system_ca_bundle():
    paths = ssl.get_default_verify_paths()
    for candidate in (os.environ.get('SSL_CERT_FILE'), paths.cafile, paths.openssl_cafile,
                      *CA_BUNDLE_CANDIDATES):
        if not candidate:
            continue
        path = Path(candidate)
        try:
            text = path.read_bytes()
        except OSError:
            continue
        if b'BEGIN CERTIFICATE' in text:
            return path, text
    return None, b''


def write_client_files(state, ports, certificate, bundle, provider=None, *, ca_bundle=None):
    """Write a merged CA bundle and ready-to-source client variables."""
    if ca_bundle is None:
        stack_module = sys.modules.get('scripts.local.stack')
        ca_bundle = stack_module.system_ca_bundle if stack_module is not None else system_ca_bundle
    source, system = ca_bundle()
    if source is not None and source.resolve() == (state / 'ca-bundle.pem').resolve():
        source, system = None, b''
    merged = system.rstrip(b'\n') + b'\n' + certificate if system else certificate
    write_file(state / 'ca-bundle.pem', merged, mode=0o644)
    lines = {
        'ACCLIMATE_PULL_CONFIG': state / 'pull.json',
        'NODE_EXTRA_CA_CERTS': state / 'root.crt',
        'SSL_CERT_FILE': state / 'ca-bundle.pem',
        'ACCLIMATE_API': ports.api,
        # The SDKs and the examples read these two.
        'ACCLIMATE_URL': ports.api,
        'ACCLIMATE_WORKSPACE': PROJECT,
    }
    if bundle:
        lines['ACCLIMATE_BUNDLE'] = bundle
    if provider is not None:
        # The examples run on this machine, so they use the provider's own address.
        lines.update(OPENAI_BASE_URL=provider.url, OPENAI_API_KEY=provider.key,
                     TASK_MODEL=provider.models[0], JUDGE_MODEL=provider.models[1],
                     AGENT_MODEL=provider.models[0])
    text = ''.join(f'export {key}={shell_value(value)}\n' for key, value in lines.items())
    write_file(state / 'env.sh', text.encode(), mode=0o600)
    return text, source
