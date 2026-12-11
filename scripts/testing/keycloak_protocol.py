#!/usr/bin/env python3
"""Real Keycloak/console OIDC check on disposable PostgreSQL, without Docker or models.

Requires an explicitly supplied Keycloak 26.8.2 distribution and Java21 home.
Checks built and Vite consoles by default, each with a fresh database and server.
Copies the distribution before building it; never changes a caller's installation.
Browser TLS exceptions are limited to this disposable context. Node verifies the
test CA. No credential or raw upstream diagnostic is written to the report. A failure
prints its traceback with the fixture's credentials removed, and keeps redacted fixture
logs in ACCLIMATE_TEST_ARTIFACTS when that names a directory.
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from urllib.parse import parse_qs, urlencode, urlsplit

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from scripts.testing.runtime import (
    ConsoleProcess,
    ensure_venv_python,
    stop_process_group,
    wait_url,
)

if __name__ == '__main__':
    ensure_venv_python(
        (3, 11),
        ROOT / '.venv-bdd',
        'Keycloak protocol check requires Python 3.11+; use a Python 3.11+ .venv-bdd.',
        script=__file__,
    )
from scripts.productization.qualify import Harness, port
from scripts.testing.diagnostics import describe, env_secrets, location
from scripts.testing.identity import TLSProxy
from scripts.testing.mail import MailpitFixture


def prepare_keycloak(args, home):
    source = args.keycloak_home.resolve()
    java = args.java_home.resolve()
    if not (source / 'bin/kc.sh').is_file() or not (java / 'bin/java').is_file():
        raise RuntimeError('Explicit Keycloak distribution and Java home are required')
    theme = ROOT / 'apps/keycloak-theme/dist_keycloak/acclimate-keycloak-theme.jar'
    if not theme.is_file():
        raise RuntimeError('Build the sign-in theme first: npm run build:theme')
    shutil.copytree(source, home)
    shutil.copyfile(theme, home / 'providers/acclimate-keycloak-theme.jar')
    # Build-time settings must match the optimized server. Realm imports,
    # database URLs and credentials belong only in the per-runtime copies.
    env = dict(PATH=os.environ['PATH'], JAVA_HOME=str(java),
               JAVA_OPTS='-Xms64m -Xmx768m -XX:MaxMetaspaceSize=384m',
               KC_DB='postgres', KC_HEALTH_ENABLED='true', KC_METRICS_ENABLED='true')
    subprocess.run([str(home / 'bin/kc.sh'), 'build'], env=env, check=True, timeout=180)
    return env


class KeycloakFixture:
    """Context manager owning the disposable Keycloak, PostgreSQL, proxy, Mailpit, and console."""

    def __init__(self, args, prepared_home, build_env):
        self.args = args
        self.prepared_home = prepared_home
        self.build_env = build_env
        self.stage = 'prepare'
        self.h = None
        self.kc = None
        self.kc_log = None
        self.console = None
        self.auth_proxy = None
        self.console_proxy = None
        self.mailpit = None
        self.checks = []
        self.errors = []
        self.contexts = {}
        self.kc_port = None
        self.management_port = None
        self.console_port = None
        self.users = {name: str(uuid.uuid4()) for name in ('operator', 'viewer')}
        self.passwords = {name: secrets.token_urlsafe(32) for name in self.users}
        # The operator is the template's first person, who signs in by email with a
        # temporary password. The viewer is an ordinary user added to the realm.
        self.logins = dict(operator='operator@fixture.invalid', viewer='viewer')
        self.temporary_password = secrets.token_hex(12)
        self.client_secret = secrets.token_urlsafe(32)
        self.issuer = None
        self.home = None
        self.kc_env = None
        self.reported_version = None
        self.restart_exit = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, _exc, _tb):
        self.close(primary_failed=exc_type is not None)

    def secrets(self):
        """Every credential of this fixture, for redacting what a failure writes out."""
        known = {*self.passwords.values(), self.client_secret, self.temporary_password or ''}
        known |= env_secrets(self.kc_env or {})
        if self.h is not None:
            self.h.add_secrets(known)
            known = self.h.secrets()
        return known

    def record(self, message):
        self.checks.append(message)
        print(self.args.runtime + ': ' + message, flush=True)

    def _prepare_realm_import(self):
        # The real Keycloak importer expands the production template's placeholders.
        realm = json.loads((ROOT / 'deploy/keycloak/acclimate-realm.json').read_text())
        if getattr(self.args, 'email', False):
            realm.update(
                registrationAllowed=True,
                registrationEmailAsUsername=True,
                verifyEmail=True,
                resetPasswordAllowed=True,
                smtpServer=dict(
                    host='127.0.0.1',
                    port=str(self.mailpit.smtp_port),
                    **{'from': 'noreply@acclimate.local'},
                    fromDisplayName='Acclimate',
                    ssl='false',
                    starttls='false',
                    auth='false',
                ),
            )
        realm['users'] = [dict(
            id=self.users['viewer'], username='viewer', enabled=True,
            email='viewer@fixture.invalid', emailVerified=True,
            firstName='viewer', lastName='Qualification',
            credentials=[dict(type='password', value=self.passwords['viewer'], temporary=False)],
        )]
        imports = self.home / 'data/import'
        imports.mkdir(parents=True, exist_ok=True, mode=0o700)
        realm_path = imports / 'acclimate-realm.json'
        realm_path.write_text(json.dumps(realm))
        realm_path.chmod(0o600)
        # The first person comes from the unmodified template that compose.keycloak.yaml mounts.
        shutil.copyfile(ROOT / 'deploy/keycloak/acclimate-users-0.json', imports / 'acclimate-users-0.json')

    def start_keycloak(self):
        process = subprocess.Popen(
            [str(self.home / 'bin/kc.sh'), 'start', '--optimized', '--cache=local', '--import-realm'],
            env=self.kc_env, stdout=self.kc_log, stderr=self.kc_log, start_new_session=True,
        )
        try:
            wait_url(f'http://127.0.0.1:{self.management_port}/health/ready', timeout=180, process=process)
            wait_url(self.issuer + '/.well-known/openid-configuration', timeout=180,
                     ca=self.auth_proxy.ca_path, process=process)
        except BaseException as error:
            stop_process_group(process, timeout=45)
            self.secrets()
            lines = self.h.log_tail('keycloak.log') if isinstance(error, RuntimeError) else ''
            if lines:
                # Readiness errors only say that Keycloak stopped or stalled; its log says why.
                raise RuntimeError(f'{error}. Last lines of keycloak.log, redacted:\n{lines}') from error
            raise
        return process

    def restart_keycloak(self):
        stop_process_group(self.kc, timeout=45)
        # A JVM can report the normal terminating signal as 143/-15.
        # SIGKILL, a timeout fallback, or any other exit remains a failure.
        self.restart_exit = self.kc.returncode
        assert self.restart_exit in (0, -signal.SIGTERM, 128 + signal.SIGTERM)
        # Initial import is not a live configuration/secret rotation mechanism.
        self.secrets()
        self.kc_env['ACCLIMATE_OIDC_CLIENT_SECRET'] = secrets.token_urlsafe(32)
        self.kc_env['ACCLIMATE_CONSOLE_ORIGIN'] = 'https://changed.invalid'
        self.kc = self.start_keycloak()

    def start(self):
        self.h = Harness(self.args.pg_bin)
        self.home = self.h.dir / 'keycloak'
        shutil.copytree(self.prepared_home, self.home)
        self.kc_port, self.management_port, self.console_port = port(), port(), port()
        self.auth_proxy = TLSProxy(self.h.dir / 'auth-tls', f'http://127.0.0.1:{self.kc_port}', forwarded=True)
        self.console_proxy = TLSProxy(self.h.dir / 'console-tls', f'http://127.0.0.1:{self.console_port}')
        self.issuer = self.auth_proxy.base + '/realms/acclimate'
        self.h.env.update(
            ACCLIMATE_OIDC_ISSUER=self.issuer,
            ACCLIMATE_OPERATORS=json.dumps([dict(issuer=self.issuer, subject=self.users['operator'])]),
        )
        if getattr(self.args, 'email', False):
            self.mailpit = MailpitFixture(self.h.dir)
            self.h.env.update(
                ACCLIMATE_SMTP_HOST='127.0.0.1',
                ACCLIMATE_SMTP_PORT=str(self.mailpit.smtp_port),
                ACCLIMATE_SMTP_TLS='none',
                ACCLIMATE_SMTP_FROM='Acclimate <noreply@acclimate.local>',
                ACCLIMATE_CONSOLE_ORIGIN=self.console_proxy.base,
            )
        self.h.start()
        self.h.sql('CREATE DATABASE keycloak')
        self._prepare_realm_import()
        self.kc_env = dict(
            self.build_env,
            KC_DB_URL=f'jdbc:postgresql://127.0.0.1:{self.h.pg_port}/keycloak',
            KC_DB_USERNAME='qualification', KC_DB_PASSWORD='',
            KC_HTTP_ENABLED='true', KC_HTTP_HOST='127.0.0.1',
            KC_HTTP_PORT=str(self.kc_port), KC_HTTP_MANAGEMENT_HOST='127.0.0.1',
            KC_HTTP_MANAGEMENT_PORT=str(self.management_port), KC_HTTP_MANAGEMENT_SCHEME='http',
            KC_HOSTNAME=self.auth_proxy.base, KC_HOSTNAME_STRICT='true', KC_PROXY_HEADERS='xforwarded',
            # As in compose.keycloak.yaml: the admin console only on the private listener,
            # and no bootstrap administrator.
            KC_HOSTNAME_ADMIN=f'http://127.0.0.1:{self.kc_port}',
            ACCLIMATE_CONSOLE_ORIGIN=self.console_proxy.base,
            ACCLIMATE_OIDC_CLIENT_SECRET=self.client_secret,
            ACCLIMATE_FIRST_USER_ID=self.users['operator'],
            ACCLIMATE_FIRST_USER_EMAIL=self.logins['operator'],
            ACCLIMATE_FIRST_USER_PASSWORD=self.temporary_password,
        )
        self.secrets()
        self.kc_log = open(self.h.dir / 'keycloak.log', 'w')
        self.stage = 'verify-keycloak-version'
        version = subprocess.run(
            [str(self.home / 'bin/kc.sh'), '--version'],
            env=self.kc_env, capture_output=True, text=True, check=True, timeout=30,
        )
        self.reported_version = re.search(r'\bKeycloak\s+(\d+\.\d+\.\d+)\b', version.stdout)
        assert self.reported_version and self.reported_version.group(1) == '26.8.2'

        self.stage = 'start-keycloak'
        self.kc = self.start_keycloak()
        # Prove identity rows were written to PostgreSQL rather than a fallback database.
        keycloak_database = self.h.env['DATABASE_URL'].rsplit('/', 1)[0] + '/keycloak'
        stored_users = self.h.pg(
            'psql', keycloak_database, '-XAt', '-v', 'ON_ERROR_STOP=1',
            '-c', "SELECT count(*) FROM public.user_entity WHERE username IN ('operator@fixture.invalid','viewer')",
        ).stdout.strip()
        assert stored_users == '2'

        ca = self.h.dir / 'console-trust.pem'
        ca.write_bytes(self.auth_proxy.ca_path.read_bytes() + self.console_proxy.ca_path.read_bytes())
        console_env = dict(
            self.h.env, HOST='127.0.0.1', PORT=str(self.console_port),
            CONSOLE_ORIGIN=self.console_proxy.base, CONSOLE_SERVICE_URL=self.h.base,
            CONSOLE_PUBLIC_API_URL=self.console_proxy.base,
            CONSOLE_OIDC_ISSUER=self.issuer, CONSOLE_OIDC_CLIENT_ID='acclimate-console',
            CONSOLE_OIDC_CLIENT_SECRET=self.client_secret,
            CONSOLE_LOGIN_TOKEN=self.h.login_token, CONSOLE_SERVICE_TOKEN=self.h.console_token,
            CONSOLE_ALLOW_EDITS='true', NODE_EXTRA_CA_CERTS=str(ca),
        )
        self.stage = 'start-console'
        self.console = ConsoleProcess(
            ROOT, console_env, self.console_proxy.base + '/health',
            runtime=self.args.runtime, port=self.console_port,
            log_path=self.h.dir / 'console.log', ca=ca, timeout=180, stop_timeout=45,
        ).start()

    def _complete_first_sign_in(self, page):
        # The template forces a new password, then Keycloak asks for the
        # name its user profile requires.
        self.stage = 'login-operator-update-password'
        page.locator('input[name="password-new"]').wait_for(state='visible', timeout=30000)
        page.locator('input[name="password-new"]').fill(self.passwords['operator'])
        page.locator('input[name="password-confirm"]').fill(self.passwords['operator'])
        page.locator('input[type="submit"], button[type="submit"]').first.click()
        self.stage = 'login-operator-profile'
        profile = page.locator('input[name="firstName"]')
        try:
            profile.wait_for(state='visible', timeout=10000)
        except Exception:
            profile = None
        if profile is not None and urlsplit(page.url).netloc == urlsplit(self.auth_proxy.base).netloc:
            profile.fill('operator')
            page.locator('input[name="lastName"]').fill('Qualification')
            page.locator('input[type="submit"], button[type="submit"]').first.click()
        self.temporary_password = None

    def login(self, browser, name, context=None, credentials=True):
        self.stage = 'login-' + name + '-credentials'
        context = context or browser.new_context(ignore_https_errors=True)
        self.contexts[name] = context
        page = context.new_page()
        page.on('pageerror', lambda error: self.errors.append(type(error).__name__))
        callbacks = []
        page.on(
            'response',
            lambda response: callbacks.append(response.url)
            if response.url.startswith(self.console_proxy.base + '/auth/callback?') else None,
        )
        page.goto(self.console_proxy.base + '/auth/login')
        if credentials:
            first = name == 'operator' and self.temporary_password is not None
            page.locator('input[name="username"]').fill(self.logins[name])
            page.locator('input[name="password"]').fill(
                self.temporary_password if first else self.passwords[name]
            )
            page.locator('#kc-login').click()
            if first:
                self._complete_first_sign_in(page)
        self.stage = 'login-' + name + '-callback'
        page.wait_for_url(
            lambda url: url.startswith(self.console_proxy.base + '/') and '/auth/' not in url,
            timeout=30000,
        )
        page.wait_for_load_state('networkidle')
        cookie = next(c for c in context.cookies(self.console_proxy.base) if c['name'] == 'acclimate_session')
        assert cookie['secure'] and cookie['httpOnly'] and cookie['sameSite'] == 'Lax'
        assert 0 < cookie['expires'] - time.time() <= 28800
        assert len(callbacks) == 1
        assert context.request.get(callbacks[0], max_redirects=0).status == 400
        page.close()
        return cookie['value']

    def api(self, context, secret, method, route, body=None):
        return context.request.fetch(
            self.h.base + route, method=method, data=body,
            headers={'Authorization': 'Bearer ' + self.h.console_token, 'X-Acclimate-Session': secret},
        )

    def result(self):
        return dict(
            passed=True,
            executedAt=datetime.now(timezone.utc).isoformat(),
            keycloakVersion=self.reported_version.group(1),
            runtime=self.args.runtime,
            server='native copied distribution, Java21',
            database='owned PostgreSQL',
            verifiedIdentityRows=2,
            issuerTLS='test-owned CA',
            checks=self.checks,
            restartSigtermExitCode=self.restart_exit,
            dockerExecuted=False,
            publicDeploymentQualified=False,
            modelCalls=0,
        )

    def close(self, *, primary_failed=False):
        cleanup_failed = False
        known = self.secrets()
        # Every owned resource gets cleanup even if an earlier process already died.
        # The harness closes last of the processes: after a failure it keeps their logs.
        cleanups = [
            lambda: self.console.close() if self.console else None,
            lambda: stop_process_group(self.kc, timeout=45),
            lambda: self.mailpit.close() if self.mailpit else None,
            lambda: self.console_proxy.close() if self.console_proxy else None,
            lambda: self.auth_proxy.close() if self.auth_proxy else None,
            lambda: self.h.close(failed=primary_failed or cleanup_failed) if self.h else None,
            lambda: self.kc_log.close() if self.kc_log else None,
        ]
        for cleanup in cleanups:
            try:
                cleanup()
            except Exception as error:
                cleanup_failed = True
                print(describe(error, known), file=sys.stderr)
        if cleanup_failed:
            if not primary_failed:
                raise RuntimeError('Owned Keycloak fixture cleanup failed; its redacted traceback is above') from None
            print('Owned Keycloak fixture cleanup also failed after the primary failure', file=sys.stderr)


def check_rejected_login(fixture, browser):
    fixture.stage = 'rejected-credentials'
    denied_context = browser.new_context(ignore_https_errors=True)
    denied_page = denied_context.new_page()
    denied_page.goto(fixture.console_proxy.base + '/')
    denied_page.locator('[data-acclimate-theme="keycloakify"]').wait_for(state='visible')
    assert denied_page.get_by_role('heading', name='Sign in to Acclimate', exact=True).is_visible()
    assert denied_page.locator('input[name="username"]').get_attribute('autocomplete') == 'username'
    assert denied_page.locator('input[name="password"]').get_attribute('autocomplete') == 'current-password'
    fixture.record('packaged Keycloakify theme serves the branded sign-in form with native password-manager fields')
    denied_page.locator('input[name="username"]').fill('viewer')
    denied_page.locator('input[name="password"]').fill(secrets.token_urlsafe(32))
    denied_page.locator('#kc-login').click()
    denied_page.locator('input[name="username"][aria-invalid="true"]').wait_for(state='visible')
    assert not any(c['name'] == 'acclimate_session'
                   for c in denied_context.cookies(fixture.console_proxy.base))
    assert urlsplit(denied_page.url).netloc == urlsplit(fixture.auth_proxy.base).netloc
    denied_context.close()
    fixture.record('wrong Keycloak password cannot create an application session')


def check_operator_session_and_admin(fixture, browser):
    operator = fixture.login(browser, 'operator')
    fixture.stage = 'operator-session'
    admin_context = fixture.contexts['operator']
    session = fixture.api(admin_context, operator, 'GET', '/v1/auth/session')
    assert session.status == 200
    person = session.json()
    assert person['issuer'] == fixture.issuer and person['subject'] == fixture.users['operator']
    assert person['displayName'] == 'operator Qualification'
    assert person['canCreateWorkspace'] is True
    fixture.record('real Keycloak login, exact issuer/subject, bounded secure cookie and callback replay denial')
    fixture.record('template first person signs in by email, changes the temporary password and is the operator')

    fixture.stage = 'realm-admin-console'
    # The first person manages people in the realm's own admin console on the
    # private listener, with no master-realm account.
    admin_page = admin_context.new_page()
    admin_page.goto(f'http://127.0.0.1:{fixture.kc_port}/admin/acclimate/console/#/acclimate/users')
    # With email as username, the realm lists the viewer by email.
    admin_page.get_by_role('link', name=re.compile(r'^viewer(@fixture\.invalid)?$')).wait_for(
        state='visible', timeout=60000,
    )
    admin_page.close()
    assert not any(path.startswith('/admin') for path in fixture.auth_proxy.requests)
    fixture.record('first person opens the acclimate realm admin console on the private listener and lists users')

    fixture.stage = 'reauthentication'
    previous = operator
    operator = fixture.login(browser, 'operator', admin_context, credentials=False)
    assert operator != previous
    assert fixture.api(admin_context, previous, 'GET', '/v1/auth/session').status == 401
    assert fixture.api(admin_context, operator, 'GET', '/v1/auth/session').json()['userId'] == person['userId']
    fixture.record('Keycloak SSO reauthentication rotates and revokes the prior Rust session')
    return admin_context, operator, person


def check_client_policies(fixture, admin_context):
    fixture.stage = 'client-policies'
    authorization = fixture.issuer + '/protocol/openid-connect/auth'
    missing_pkce = dict(
        client_id='acclimate-console',
        redirect_uri=fixture.console_proxy.base + '/auth/callback',
        response_type='code', scope='openid',
        state=secrets.token_urlsafe(24), nonce=secrets.token_urlsafe(24),
    )
    denied = admin_context.request.get(authorization + '?' + urlencode(missing_pkce), max_redirects=0)
    if denied.status in (302, 303):
        # OAuth errors may return to an already validated callback.
        location = urlsplit(denied.headers['location'])
        query = parse_qs(location.query)
        assert location.scheme + '://' + location.netloc + location.path == fixture.console_proxy.base + '/auth/callback'
        assert query.get('error') == ['invalid_request'] and 'code' not in query
        assert query.get('state') == [missing_pkce['state']]
    else:
        assert denied.status == 400
    wrong_redirect = dict(
        missing_pkce,
        redirect_uri='https://untrusted.invalid/auth/callback',
        code_challenge='a' * 43, code_challenge_method='S256',
    )
    denied = admin_context.request.get(authorization + '?' + urlencode(wrong_redirect), max_redirects=0)
    assert denied.status == 400
    fixture.record('production environment placeholders resolved; missing PKCE and unregistered callback rejected')

    token_endpoint = fixture.issuer + '/protocol/openid-connect/token'
    for grant, expected_status in (('password', 400), ('client_credentials', 401)):
        fixture.stage = 'disabled-' + grant + '-grant'
        denied = admin_context.request.post(token_endpoint, form=dict(
            client_id='acclimate-console', client_secret=fixture.client_secret,
            grant_type=grant, username='viewer', password=fixture.passwords['viewer'],
        ))
        assert denied.status == expected_status
        assert denied.json().get('error') == 'unauthorized_client'
        assert 'access_token' not in denied.json()
    fixture.record('password and service-account grants rejected by the real confidential client')


def check_viewer_membership_and_email(fixture, browser, admin_context, operator):
    project = 'keycloak-' + uuid.uuid4().hex
    fixture.stage = 'operator-workspace'
    created = fixture.api(admin_context, operator, 'POST', '/v1/workspaces', dict(id=project, name='Keycloak qualification'))
    assert created.status in (200, 201)

    viewer = fixture.login(browser, 'viewer')
    fixture.stage = 'viewer-membership'
    viewer_context = fixture.contexts['viewer']
    viewer_person = fixture.api(viewer_context, viewer, 'GET', '/v1/auth/session').json()
    assert viewer_person['subject'] == fixture.users['viewer']
    assert viewer_person['canCreateWorkspace'] is False
    assert fixture.api(viewer_context, viewer, 'GET', f'/v1/workspaces/{project}/bundles').status == 403
    membership = fixture.api(
        admin_context, operator, 'PUT',
        f'/v1/workspaces/{project}/memberships/{viewer_person["userId"]}', dict(role='viewer'),
    )
    assert membership.status in (200, 201, 204)
    assert fixture.api(viewer_context, viewer, 'GET', f'/v1/workspaces/{project}/bundles').status == 200
    assert fixture.api(
        viewer_context, viewer, 'POST', '/v1/workspaces', dict(id=project + '-denied', name='Denied'),
    ).status == 403
    fixture.record('ordinary verified user denied before membership, viewer read and creation denial')

    if getattr(fixture.args, 'email', False):
        fixture.stage = 'email-invitation-and-verified-signup'
        from scripts.testing.keycloak_email import check_email_join
        check_email_join(
            browser=browser, admin_context=admin_context, console_origin=fixture.console_proxy.base,
            issuer=fixture.issuer, project=project, inbox=fixture.mailpit.base, api=fixture.api,
            admin_secret=operator, record=fixture.record,
            output=fixture.args.report.parent / (fixture.args.runtime + '-emails'),
        )

    fixture.stage = 'membership-removal'
    removed = fixture.api(
        admin_context, operator, 'DELETE', f'/v1/workspaces/{project}/memberships/{viewer_person["userId"]}',
    )
    assert removed.status == 204
    assert fixture.api(viewer_context, viewer, 'GET', f'/v1/workspaces/{project}/bundles').status == 403
    assert fixture.api(viewer_context, viewer, 'GET', '/v1/auth/session').status == 200
    fixture.record('membership removal denies workspace access immediately with the same valid Keycloak-backed session')


def check_restart_and_logout(fixture, browser, person):
    fixture.stage = 'restart-keycloak'
    fixture.restart_keycloak()
    # A fresh browser proves user/client persistence after PostgreSQL-backed restart.
    fresh = fixture.login(browser, 'operator')
    fresh_context = fixture.contexts['operator']
    assert fixture.api(fresh_context, fresh, 'GET', '/v1/auth/session').json()['userId'] == person['userId']
    fixture.record('restart preserves PostgreSQL users/client/application identity and skips changed import values')

    fixture.stage = 'logout-csrf'
    rejected = fresh_context.request.post(
        fixture.console_proxy.base + '/auth/logout',
        headers={'Origin': 'https://untrusted.invalid'}, max_redirects=0,
    )
    assert rejected.status == 403
    assert next(c['value'] for c in fresh_context.cookies(fixture.console_proxy.base)
                if c['name'] == 'acclimate_session') == fresh
    assert fixture.api(fresh_context, fresh, 'GET', '/v1/auth/session').status == 200
    fixture.record('cross-site logout rejected without revoking the application session')

    fixture.stage = 'logout'
    logout = fresh_context.request.post(
        fixture.console_proxy.base + '/auth/logout',
        headers={'Origin': fixture.console_proxy.base}, max_redirects=0,
    )
    assert logout.status == 303
    assert not any(c['name'] == 'acclimate_session' for c in fresh_context.cookies(fixture.console_proxy.base))
    assert fixture.api(fresh_context, fresh, 'GET', '/v1/auth/session').status == 401
    fixture.record('app logout clears secure cookie and revokes real Rust session')

    assert logout.headers['location'] == '/auth/login?prompt=login'
    signed_out = fresh_context.new_page()
    signed_out.goto(fixture.console_proxy.base + logout.headers['location'])
    signed_out.locator('input[name="password"]').wait_for(state='visible')
    assert urlsplit(signed_out.url).netloc == urlsplit(fixture.auth_proxy.base).netloc
    signed_out.close()
    fixture.record('logout returns to the branded credential form instead of automatically reopening the app')

    fixture.stage = 'sso-after-app-logout'
    signed_in_again = fixture.login(browser, 'operator', fresh_context, credentials=False)
    assert signed_in_again != fresh
    assert fixture.api(fresh_context, signed_in_again, 'GET', '/v1/auth/session').json()['userId'] == person['userId']
    assert fixture.api(fresh_context, fresh, 'GET', '/v1/auth/session').status == 401
    fixture.record('app logout preserves Keycloak SSO; signing in again creates a new Rust session')

    required = {
        '/realms/acclimate/.well-known/openid-configuration',
        '/realms/acclimate/protocol/openid-connect/auth',
        '/realms/acclimate/protocol/openid-connect/token',
        '/realms/acclimate/protocol/openid-connect/certs',
    }
    assert required.issubset(set(fixture.auth_proxy.requests))
    assert not fixture.errors
    fixture.record('real discovery/token/JWKS requests and no browser runtime errors')


def qualify(args, prepared_home, build_env):
    from playwright.sync_api import sync_playwright

    with KeycloakFixture(args, prepared_home, build_env) as fixture:
        try:
            fixture.start()
            fixture.stage = 'browser-login'
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(headless=True)
                try:
                    check_rejected_login(fixture, browser)
                    admin_context, operator, person = check_operator_session_and_admin(fixture, browser)
                    check_client_policies(fixture, admin_context)
                    check_viewer_membership_and_email(fixture, browser, admin_context, operator)
                    check_restart_and_logout(fixture, browser, person)
                finally:
                    browser.close()
            return fixture.result()
        except Exception as error:
            # The raw exception can quote a credential, so print it redacted and raise a summary
            # that still names the failing line.
            report = describe(error, fixture.secrets())
            if fixture.h is not None:
                fixture.h.notes['failure.txt'] = report
            print(report, file=sys.stderr, flush=True)
            raise RuntimeError(
                'Keycloak qualification failed at '
                + fixture.stage
                + ' ('
                + type(error).__name__
                + ' at '
                + location(error)
                + '); the redacted traceback is above'
            ) from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--keycloak-home', type=Path, required=True)
    parser.add_argument('--java-home', type=Path, required=True)
    parser.add_argument('--pg-bin', required=True)
    parser.add_argument('--report', type=Path, required=True)
    parser.add_argument('--email', action='store_true', help='Also check real Mailpit delivery, native email invite UI and Keycloak verified signup')
    parser.add_argument('--runtime', choices=['built', 'vite', 'both'], default='both')
    args = parser.parse_args()
    if args.report.exists():
        parser.error('Report already exists; use a fresh output path')
    results = {}
    with tempfile.TemporaryDirectory(prefix='acclimate-keycloak-build-') as directory:
        prepared_home = Path(directory) / 'keycloak'
        build_env = prepare_keycloak(args, prepared_home)
        for runtime in (['built', 'vite'] if args.runtime == 'both' else [args.runtime]):
            print('Checking real Keycloak with ' + runtime + ' console…', flush=True)
            runtime_args = argparse.Namespace(**dict(vars(args), runtime=runtime))
            results[runtime] = qualify(runtime_args, prepared_home, build_env)
    evidence = dict(schemaVersion=2, passed=True, executedAt=datetime.now(timezone.utc).isoformat(),
                    runtimes=results, dockerExecuted=False, publicDeploymentQualified=False, modelCalls=0)
    args.report.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor = os.open(args.report, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        json.dump(evidence, stream, indent=2)
        stream.write('\n')
    print('Real Keycloak login, membership, restart and logout checks passed. No public deployment or models.')


if __name__ == '__main__':
    main()
