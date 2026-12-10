"""Provision the loopback-only Compose stack with real Keycloak identity."""

import argparse
import json
import os
import secrets
import shlex
import shutil
import ssl
import subprocess
import sys
import time
from urllib.error import HTTPError
from urllib.request import HTTPSHandler, ProxyHandler, build_opener

from scripts.local.bootstrap import (
    ADMIN,
    ADOPTION_REASON,
    API,
    CA_BUNDLE_CANDIDATES,
    CLIENT,
    CONSOLE,
    EXAMPLE_BUNDLE,
    EXAMPLE_CHANNEL,
    EXAMPLE_PAYLOAD,
    ISSUER,
    KEYCLOAK,
    OPERATOR,
    PRINCIPAL,
    PROJECT,
    api,
    bootstrap_workspace,
    keycloak_operator,
    probe,
    seed_example,
    shell_value,
    system_ca_bundle,
    write_application,
    write_client_files as _bootstrap_write_client_files,
    write_infrastructure,
)
from scripts.local.ports import (
    AUTO_ATTEMPTS,
    AUTO_PORTS,
    DEFAULT,
    DEFAULT_MAIL_PORT,
    DEFAULT_PORT,
    Endpoints,
    current_endpoints,
    derived_port,
    port_free,
    save_endpoints,
    saved_endpoints,
    select_endpoints,
)
from scripts.local.provider import (
    CONTAINER_HOST,
    DERIVED_SETTINGS,
    LEARNING_SETTINGS,
    PROVIDER_SETTINGS,
    PROVIDER_VERIFY_SECONDS,
    Provider,
    SERVICE_BINARY,
    apply_provider as _provider_apply_provider,
    learning_settings,
    mail_settings,
    provider_settings,
    save_provider,
    saved_provider,
)
from scripts.local.state import (
    ROOT,
    SECRET_NAMES,
    credentials,
    directory,
    existing_file,
    locked_state,
    project_suffix,
    write_env,
    write_file,
)

RELEASE_IMAGES = dict(service='ghcr.io/anveld-dev/acclimate-service',
                      console='ghcr.io/anveld-dev/acclimate-console',
                      executor='ghcr.io/anveld-dev/acclimate-executor',
                      runner='ghcr.io/anveld-dev/acclimate-runner')
EXECUTOR_START_SECONDS = 90

__all__ = [
    'ADMIN',
    'ADOPTION_REASON',
    'API',
    'AUTO_ATTEMPTS',
    'AUTO_PORTS',
    'CA_BUNDLE_CANDIDATES',
    'CLIENT',
    'CONSOLE',
    'CONTAINER_HOST',
    'DEFAULT',
    'DEFAULT_MAIL_PORT',
    'DEFAULT_PORT',
    'DERIVED_SETTINGS',
    'EXAMPLE_BUNDLE',
    'EXAMPLE_CHANNEL',
    'EXAMPLE_PAYLOAD',
    'EXECUTOR_START_SECONDS',
    'Endpoints',
    'HTTPError',
    'ISSUER',
    'KEYCLOAK',
    'LEARNING_SETTINGS',
    'OPERATOR',
    'PRINCIPAL',
    'PROJECT',
    'PROVIDER_SETTINGS',
    'PROVIDER_VERIFY_SECONDS',
    'Provider',
    'RELEASE_IMAGES',
    'ROOT',
    'SECRET_NAMES',
    'SERVICE_BINARY',
    'api',
    'apply_provider',
    'bootstrap_workspace',
    'choose_source',
    'compose',
    'compose_command',
    'credentials',
    'current_endpoints',
    'derived_port',
    'directory',
    'docker_running',
    'down',
    'executor_status',
    'existing_file',
    'image_environment',
    'keycloak_operator',
    'learning_settings',
    'locked_state',
    'mail_settings',
    'main',
    'port_free',
    'prepare_images',
    'probe',
    'project_suffix',
    'provider_settings',
    'release_version',
    'reset',
    'save_endpoints',
    'save_provider',
    'saved_endpoints',
    'saved_provider',
    'saved_source',
    'secrets',
    'seed_example',
    'select_endpoints',
    'shell_value',
    'stack_running',
    'start_executor',
    'subprocess',
    'system_ca_bundle',
    'time',
    'up',
    'write_application',
    'write_client_files',
    'write_env',
    'write_file',
    'write_infrastructure',
]


def apply_provider(root, state, ports, source, opener, token, provider):
    """Give local-demo the model provider, then report what the executor's check found."""
    return _provider_apply_provider(
        root, state, ports, source, opener, token, provider, compose=compose,
    )


def write_client_files(state, ports, certificate, bundle, provider=None):
    """Write a merged CA bundle and ready-to-source client variables."""
    return _bootstrap_write_client_files(
        state, ports, certificate, bundle, provider, ca_bundle=system_ca_bundle,
    )


def release_version(root):
    metadata = json.loads((root / 'scripts' / 'packaging' / 'release-metadata.json').read_text())
    return metadata['version']


def image_environment(root, source):
    """Use published images, or tag source builds for this checkout only."""
    if source == 'release':
        version = release_version(root)
        return dict(ACCLIMATE_LOCAL_SERVICE_IMAGE=f"{RELEASE_IMAGES['service']}:{version}",
                    ACCLIMATE_LOCAL_CONSOLE_IMAGE=f"{RELEASE_IMAGES['console']}:{version}",
                    ACCLIMATE_LOCAL_EXECUTOR_IMAGE=f"{RELEASE_IMAGES['executor']}:{version}",
                    ACCLIMATE_RUNNER_IMAGE=f"{RELEASE_IMAGES['runner']}:{version}",
                    ACCLIMATE_LOCAL_PULL_POLICY='missing')
    name = f'acclimate-local-{project_suffix(root)}'
    return dict(ACCLIMATE_LOCAL_SERVICE_IMAGE=f'{name}-service:source',
                ACCLIMATE_LOCAL_CONSOLE_IMAGE=f'{name}-console:source',
                ACCLIMATE_LOCAL_EXECUTOR_IMAGE=f'{name}-executor:source',
                ACCLIMATE_RUNNER_IMAGE=f'{name}-runner:source',
                ACCLIMATE_LOCAL_PULL_POLICY='build')


def compose_command(root):
    return ['docker', 'compose', '--env-file', os.devnull, '--project-name',
            f'acclimate-local-{project_suffix(root)}', '-f', 'compose.local.yaml']


def compose(root, *args, capture=False, ports=DEFAULT, source='build', environment=None, input=None):
    return subprocess.run(
        [*compose_command(root), *args],
        cwd=root, check=True, stdout=subprocess.PIPE if capture else None, input=input,
        env={**os.environ, **ports.environment(), **image_environment(root, source),
             **(environment or {})},
    ).stdout


def saved_source(state):
    saved = existing_file(state / 'images.json', 0o600) if state.exists() else None
    if saved is None:
        return None
    source = json.loads(saved).get('source')
    if source not in ('release', 'build'):
        raise ValueError(f'Invalid image source in {state / "images.json"}')
    return source


def choose_source(requested, saved):
    if requested is not None:
        return requested
    return saved or 'release'


def prepare_images(root, ports, source, saved):
    """Pull released images, falling back to a source build when none is published."""
    if source == 'build':
        print('Building the service and console from this checkout. '
              'A cold build takes about 10-20 minutes.', flush=True)
        return 'build'
    if saved == 'build':
        print('Switching from source builds to released images. If this checkout added database '
              'migrations, run npm run local:up -- --build instead.', flush=True)
    version = release_version(root)
    try:
        compose(root, 'pull', 'service', 'console', 'acclimate-executor', 'acclimate-runner',
                ports=ports, source='release')
    except subprocess.CalledProcessError:
        print(f'Released images for {version} are not available. Building from source instead; '
              'a cold build takes about 10-20 minutes. Pass --build to skip the download attempt.',
              flush=True)
        return 'build'
    return 'release'


def start_executor(root, state, ports, source, environ=os.environ, learning=None):
    """Give the executor a credential on first start, then run it beside the service."""
    path = state / 'executor-token'
    if existing_file(path, 0o600) is None:
        created = compose(root, 'exec', '-T', 'service', SERVICE_BINARY,
                          '--create-executor-token', capture=True, ports=ports, source=source)
        write_file(path, json.loads(created)['token'].encode() + b'\n')
    # The executor applies the same provider allowlist as the service.
    if learning is None:
        learning = learning_settings(state, environ)
    hosts = learning.get('ACCLIMATE_PROVIDER_HTTP_HOSTS', '')
    # A source start rebuilds the executor and runner from this checkout.
    rebuild = ['--build'] if source == 'build' else []
    compose(root, 'up', '--detach', *rebuild, 'acclimate-executor', ports=ports, source=source,
            environment=dict(ACCLIMATE_PROVIDER_HTTP_HOSTS=hosts))
    logs = shlex.join([*compose_command(root), 'logs', 'acclimate-executor'])
    # Healthy means the service has answered the executor with its credential, after the
    # sandbox preflight passed. A running container alone can be between restarts.
    for _ in range(EXECUTOR_START_SECONDS):
        container_state, health = executor_status(root, ports, source)
        if container_state == 'running' and health == 'healthy':
            return
        if container_state in ('restarting', 'exited', 'dead'):
            raise ValueError(f'The executor stopped. To see why, run {logs} in {root}')
        time.sleep(1)
    raise ValueError(f'The executor did not become healthy within {EXECUTOR_START_SECONDS} '
                     f'seconds. To see why, run {logs} in {root}')


def executor_status(root, ports, source):
    """The executor container's state and health, such as ('running', 'healthy')."""
    output = compose(root, 'ps', '--all', '--format', '{{.State}} {{.Health}}',
                     'acclimate-executor', capture=True, ports=ports, source=source)
    state, _, health = (output or b'').decode().strip().partition(' ')
    return state, health.strip()


def docker_running():
    try:
        return subprocess.run(['docker', 'info'], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, check=False).returncode == 0
    except OSError:
        return False


def stack_running(root):
    return bool(compose(root, 'ps', '--status', 'running', '--quiet', capture=True).strip())


def _print_summary(state, ports, ca, ca_source, learning, provider, provider_status,
                   workspace, bootstrap_error, previous_subject, subject, values, env):
    print(f'\nConsole       {ports.console}\nLogin         {OPERATOR}\nAPI           {ports.api}')
    print(f'Mailpit       {ports.mailpit}\nPull config   {state / "pull.json"}\n'
          f'Local CA      {ca}')
    if 'ACCLIMATE_MODEL_ENDPOINT' in learning:
        print(f'Optimizer     {learning.get("ACCLIMATE_MODEL", "model not set")} at '
              f'{learning["ACCLIMATE_MODEL_ENDPOINT"]}')
    else:
        print('Optimizer     Not configured. To run learning rounds, set ACCLIMATE_PROVIDER_URL, '
              'ACCLIMATE_PROVIDER_KEY, ACCLIMATE_PROVIDER_MODELS and ACCLIMATE_MODEL, '
              'then run npm run local:up again.')
    if provider_status is not None:
        print(f'Provider      {provider_status}')
    if workspace['adopted']:
        print(f'Workspace     {PROJECT}, adopted for {OPERATOR} ("{ADOPTION_REASON}")')
        if workspace.get('bundle'):
            print(f'Example       bundle {workspace["bundle"]} on channel {EXAMPLE_CHANNEL}')
    elif bootstrap_error is not None:
        print(f'Workspace     Could not adopt {PROJECT} automatically ({bootstrap_error}). '
              'Run npm run local:up again, or adopt it in the console under Operator tools.')
    else:
        print(f'Workspace     {PROJECT} already belongs to another account. Adopt it from Operator tools.')
    if previous_subject is None:
        print(f'Initial login password (printed once)  {values["operator"]}', flush=True)
        write_file(state / 'operator-subject', subject.encode())
    print(f'Initial password is stored as "operator" in {state / "credentials.json"}.')
    print(f'\nClient settings for this shell, also saved in {state / "env.sh"}:\n')
    # The provider key stays out of the terminal.
    print(''.join(line for line in env.splitlines(True)
                  if not line.startswith('export OPENAI_API_KEY=')).rstrip())
    if provider is not None:
        print('env.sh also sets OPENAI_API_KEY to the provider key.')
    if ca_source is None:
        print('\nNo system CA bundle was found, so ca-bundle.pem trusts only the local CA. '
              'Point SSL_CERT_FILE at a merged bundle before calling an external model provider.')
    print('\nTo trust the local CA in your browser, run npm run local:trust.')


def up(root, state, requested_source=None):
    directory(state, private=True)
    # Check the model settings before any container starts.
    provider = provider_settings(state, os.environ)
    learning = learning_settings(state, os.environ)
    save_provider(state, provider, saved_provider(state).get('applied'))
    saved_ports = saved_endpoints(state)
    running = stack_running(root)
    if running and saved_ports is None:
        # Containers from a start that never finished may hold ports this run would choose.
        print('Stopping containers left by an earlier incomplete start.', flush=True)
        compose(root, 'down')
        running = False
    ports = select_endpoints(root, state, running=running)
    values = credentials(state)
    previous_source = saved_source(state)
    source = prepare_images(root, ports, choose_source(requested_source, previous_source), previous_source)
    write_infrastructure(state, values, ports)
    # The service requires a nonempty operator list. Bring up identity first.
    compose(root, 'up', '--wait', '--wait-timeout', '600', 'proxy', 'mailpit', 'postgres',
            ports=ports, source=source)
    # The Caddyfile is bind-mounted, so Compose keeps a running proxy after it changes.
    compose(root, 'exec', '-T', 'proxy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile',
            '--adapter', 'caddyfile', ports=ports, source=source)
    ca = state / 'root.crt'
    certificate = compose(root, 'exec', '-T', 'proxy', 'cat',
                          '/data/caddy/pki/authorities/local/root.crt', capture=True, ports=ports,
                          source=source)
    context = ssl.create_default_context(cadata=certificate.decode())
    write_file(ca, certificate, mode=0o644)
    opener = build_opener(ProxyHandler({}), HTTPSHandler(context=context))
    probe(opener, ports.issuer + '/.well-known/openid-configuration', 'issuer', ports.issuer)
    marker = state / 'operator-subject'
    saved_subject = existing_file(marker, 0o600)
    previous_subject = saved_subject.decode() if saved_subject is not None else None
    subject = keycloak_operator(opener, values, previous_subject, ports)
    write_application(state, values, subject, ports, learning=learning)
    # Compose recreates the service when its effective environment changes.
    compose(root, 'up', '--wait', '--wait-timeout', '600', 'console', ports=ports, source=source)
    probe(opener, ports.api + '/ready', 'ready', True)
    probe(opener, ports.console + '/ready', 'status', 'ready')
    with opener.open(ports.console + '/auth/login', timeout=15) as response:
        if not response.geturl().startswith(ports.issuer + '/protocol/openid-connect/auth?'):
            raise ValueError('The console did not redirect sign-in to the local Keycloak issuer.')
    print('Starting the executor.' + (' Its first build takes a few minutes.' if source == 'build' else ''),
          flush=True)
    start_executor(root, state, ports, source, learning=learning)
    save_endpoints(state, ports)
    write_file(state / 'images.json', (json.dumps(dict(source=source)) + '\n').encode())

    saved_workspace = existing_file(state / 'workspace.json', 0o600)
    workspace = json.loads(saved_workspace) if saved_workspace is not None else None
    bootstrap_error = None
    if workspace is None:
        try:
            workspace = bootstrap_workspace(opener, values, subject, ports)
        except (OSError, ValueError, KeyError, TypeError) as error:
            workspace, bootstrap_error = dict(adopted=False, bundle=None), error
        if workspace['adopted']:
            write_file(state / 'workspace.json', (json.dumps(workspace) + '\n').encode())
    provider_status = None
    if provider is not None:
        provider_status = apply_provider(root, state, ports, source, opener, values['runtime'], provider)
    env, ca_source = write_client_files(state, ports, certificate, workspace.get('bundle'), provider)
    _print_summary(
        state, ports, ca, ca_source, learning, provider, provider_status,
        workspace, bootstrap_error, previous_subject, subject, values, env,
    )


def down(root, state):
    compose(root, 'down', ports=current_endpoints(state))


def reset(root, state):
    if (state / 'trust.json').exists():
        print('Your system trusts this checkout’s local CA. Run npm run local:trust -- --remove '
              'first to remove it.')
    if input(f'Delete this checkout’s local stack volumes and {state}? Type reset: ') != 'reset':
        print('Reset canceled.')
        return
    compose(root, 'down', '--volumes', ports=current_endpoints(state))
    if state.exists():
        shutil.rmtree(state)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('up', 'down', 'reset'))
    images = parser.add_mutually_exclusive_group()
    images.add_argument('--build', dest='source', action='store_const', const='build',
                        help='build the service and console images from this checkout')
    images.add_argument('--release', dest='source', action='store_const', const='release',
                        help='use the published images for this checkout’s release version')
    arguments = parser.parse_args(argv)
    command = arguments.command
    if arguments.source and command != 'up':
        parser.error('--build and --release apply only to up')
    try:
        if not docker_running():
            raise SystemExit(f'Local stack {command} failed: Docker is not running. '
                             'Start Docker Desktop or the Docker daemon and run the command again.')
        with locked_state(ROOT) as state:
            if command == 'up':
                up(ROOT, state, arguments.source)
            elif command == 'down':
                down(ROOT, state)
            else:
                reset(ROOT, state)
    except EOFError:
        raise SystemExit('Reset canceled. Run interactively to confirm.') from None
    except subprocess.CalledProcessError as error:
        hint = ''
        if command == 'up':
            hint = (' If Docker reported a port that is already allocated, run '
                    'ACCLIMATE_LOCAL_PORT=<free port> npm run local:up, or stop the other process.')
        raise SystemExit(f'Local stack {command} failed: {error}.{hint}') from None
    except (OSError, ValueError) as error:
        raise SystemExit(f'Local stack {command} failed: {error}') from None


if __name__ == '__main__':
    main(sys.argv[1:])
