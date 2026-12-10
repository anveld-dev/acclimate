"""Model provider and learning configuration helpers for the local stack."""

import hashlib
import ipaddress
import json
import subprocess
import sys
import time
from typing import NamedTuple
from urllib.parse import urlsplit, urlunsplit

from scripts.configure_dev_mail import mail_settings
from scripts.local.state import existing_file, write_file

# Learning needs a model endpoint for the optimizer, and an allowlist when the workspace
# provider is on this machine. Both come from the shell that runs local:up and are then kept.
LEARNING_SETTINGS = (
    'ACCLIMATE_MODEL_ENDPOINT',
    'ACCLIMATE_MODEL_TOKEN',
    'ACCLIMATE_MODEL',
    'ACCLIMATE_MODEL_REASONING_EFFORT',
    'ACCLIMATE_PROVIDER_HTTP_HOSTS',
)
# One OpenAI-compatible provider serves the optimizer, the workspace's task and judge models
# and the examples. The optimizer settings above override what is derived from it.
PROVIDER_SETTINGS = ('ACCLIMATE_PROVIDER_URL', 'ACCLIMATE_PROVIDER_KEY', 'ACCLIMATE_PROVIDER_MODELS')
DERIVED_SETTINGS = ('ACCLIMATE_MODEL_ENDPOINT', 'ACCLIMATE_MODEL_TOKEN')
# Containers reach a provider on this machine by this name. compose.local.yaml maps it on Linux.
CONTAINER_HOST = 'host.docker.internal'
SERVICE_BINARY = '/usr/local/bin/acclimate-service'
PROVIDER_VERIFY_SECONDS = 120

__all__ = [
    'CONTAINER_HOST',
    'DERIVED_SETTINGS',
    'LEARNING_SETTINGS',
    'PROVIDER_SETTINGS',
    'PROVIDER_VERIFY_SECONDS',
    'Provider',
    'SERVICE_BINARY',
    'apply_provider',
    'learning_settings',
    'loopback',
    'mail_settings',
    'private_address',
    'provider_settings',
    'provider_url',
    'save_provider',
    'saved_provider',
    'single_line',
]


def single_line(name, value):
    if any(character in value for character in '\r\n'):
        raise ValueError(f'{name} must be a single line')
    return value


def loopback(host):
    if host == 'localhost' or host.endswith('.localhost'):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def private_address(host):
    try:
        return ipaddress.ip_address(host).is_private
    except ValueError:
        return False


class Provider(NamedTuple):
    """The model provider, at the address this machine reaches it by."""

    url: str
    key: str
    models: tuple

    def container(self):
        """The base URL the containers use, and the hosts they must allow for it."""
        parts = urlsplit(self.url)
        if loopback(parts.hostname):
            netloc = CONTAINER_HOST + (f':{parts.port}' if parts.port else '')
            return urlunsplit(parts._replace(netloc=netloc)), [CONTAINER_HOST]
        # Plain HTTP and private addresses are refused unless the host is listed.
        listed = parts.scheme == 'http' or private_address(parts.hostname)
        return self.url, [parts.hostname] if listed else []

    def document(self):
        return dict(baseUrl=self.container()[0], apiKey=self.key, allowedModels=list(self.models))

    def digest(self):
        return hashlib.sha256(json.dumps(self.document(), sort_keys=True).encode()).hexdigest()


def provider_url(value):
    value = value.strip().rstrip('/')
    parts = urlsplit(value)
    try:
        # Reading the port checks it.
        valid_port = parts.port is None or parts.port > 0
    except ValueError:
        valid_port = False
    if (not valid_port or parts.scheme not in ('http', 'https') or not parts.hostname
            or parts.username or parts.password or parts.query or parts.fragment):
        raise ValueError('ACCLIMATE_PROVIDER_URL must be an http or https base URL, '
                         'such as https://api.openai.com/v1')
    if parts.path.endswith('/chat/completions'):
        raise ValueError('ACCLIMATE_PROVIDER_URL is the base URL, such as https://api.openai.com/v1. '
                         'Remove /chat/completions.')
    return value


def saved_provider(state):
    saved = existing_file(state / 'provider.json', 0o600) if state.exists() else None
    data = json.loads(saved) if saved is not None else {}
    if not isinstance(data, dict) or any(not isinstance(value, str) for value in data.values()):
        raise ValueError(f'Invalid model provider settings in {state / "provider.json"}')
    return data


def provider_settings(state, environ):
    """The model provider from the shell, or the one saved by an earlier start."""
    kept = saved_provider(state)
    raw = {}
    for name in PROVIDER_SETTINGS:
        # As for the learning settings, an exported empty value clears the saved one.
        value = environ[name] if name in environ else kept.get(name)
        if value and value.strip():
            raw[name] = single_line(name, value.strip())
    if not raw:
        return None
    missing = [name for name in PROVIDER_SETTINGS if name not in raw]
    if missing:
        raise ValueError(f'Set {" and ".join(missing)} as well. The three ACCLIMATE_PROVIDER_ '
                         'variables go together. Export all three empty to remove the provider.')
    models = tuple(model.strip() for model in raw['ACCLIMATE_PROVIDER_MODELS'].split(',') if model.strip())
    if len(models) < 2 or len(set(models)) != len(models):
        raise ValueError('ACCLIMATE_PROVIDER_MODELS needs at least two distinct model IDs separated by '
                         'commas, the first for tasks and the second for the judge.')
    return Provider(provider_url(raw['ACCLIMATE_PROVIDER_URL']), raw['ACCLIMATE_PROVIDER_KEY'], models)


def save_provider(state, provider, applied=None):
    """Keep the provider for later starts, with the digest of the copy the workspace holds."""
    path = state / 'provider.json'
    if provider is None:
        path.unlink(missing_ok=True)
        return
    data = dict(ACCLIMATE_PROVIDER_URL=provider.url, ACCLIMATE_PROVIDER_KEY=provider.key,
                ACCLIMATE_PROVIDER_MODELS=','.join(provider.models))
    if applied:
        data['applied'] = applied
    write_file(path, (json.dumps(data, indent=2) + '\n').encode())


def learning_settings(state, environ):
    """Optional learning settings from the shell, or the ones saved by an earlier start."""
    saved = existing_file(state / 'service.env', 0o600)
    kept = dict(line.split('=', 1) for line in saved.decode().splitlines()) if saved else {}
    provider = provider_settings(state, environ)
    # A provider set in this shell replaces the optimizer endpoint and token saved from an
    # earlier one, unless this shell sets them too.
    fresh = any(name in environ for name in PROVIDER_SETTINGS)
    chosen = {}
    for name in LEARNING_SETTINGS:
        # An exported empty value clears the saved one; an unset name keeps it.
        if name in environ:
            value = environ[name]
        elif fresh and name in DERIVED_SETTINGS:
            value = None
        else:
            value = kept.get(name)
        if value:
            chosen[name] = single_line(name, value)
    if provider is not None:
        base, hosts = provider.container()
        chosen.setdefault('ACCLIMATE_MODEL_ENDPOINT', base + '/chat/completions')
        chosen.setdefault('ACCLIMATE_MODEL_TOKEN', provider.key)
        listed = [host.strip() for host in chosen.get('ACCLIMATE_PROVIDER_HTTP_HOSTS', '').split(',')
                  if host.strip()]
        listed += [host for host in hosts if host.lower() not in {item.lower() for item in listed}]
        if listed:
            chosen['ACCLIMATE_PROVIDER_HTTP_HOSTS'] = ','.join(listed)
    if 'ACCLIMATE_MODEL_ENDPOINT' in chosen and 'ACCLIMATE_MODEL' not in chosen:
        raise ValueError('Set ACCLIMATE_MODEL to the model ID the optimizer uses, '
                         'such as one your provider serves.')
    return chosen


def apply_provider(root, state, ports, source, opener, token, provider, *, compose=None):
    """Give local-demo the model provider, then report what the executor's check found.

    The operator command stores the provider as the console's Model provider page does. It
    runs again only when the provider changed, so a later start keeps edits made in the console.
    """
    from scripts.local.bootstrap import PROJECT, api

    if compose is None:
        stack_module = sys.modules.get('scripts.local.stack')
        if stack_module is None:
            from scripts.local import stack as stack_module
        compose = stack_module.compose

    digest = provider.digest()
    if saved_provider(state).get('applied') != digest:
        try:
            compose(root, 'exec', '-T', 'service', SERVICE_BINARY, '--set-model-provider', PROJECT,
                    ports=ports, source=source, input=json.dumps(provider.document()).encode())
        except subprocess.CalledProcessError as error:
            return (f'Could not save it for {PROJECT} (acclimate-service exited with status '
                    f'{error.returncode}). Check the ACCLIMATE_PROVIDER_ variables, then run npm run '
                    'local:up again.')
        save_provider(state, provider, digest)
        print('Waiting for the executor to verify the model provider.', flush=True)
    route = f'/v1/workspaces/{PROJECT}/model-provider'
    deadline = time.monotonic() + PROVIDER_VERIFY_SECONDS
    try:
        while True:
            stored = api(opener, ports, 'GET', route, token)
            verification = stored['verification']
            if verification['status'] != 'pending' or time.monotonic() >= deadline:
                break
            time.sleep(2)
    except (OSError, ValueError, KeyError, TypeError) as error:
        return f'Saved for {PROJECT}, but its verification could not be read ({error}).'
    where = f'{stored["baseUrl"]} ({", ".join(stored["allowedModels"])})'
    if verification['status'] == 'verified':
        return f'Verified at {where}'
    if verification['status'] == 'pending':
        return f'{where} is still being verified. See Model provider under Settings in the console.'
    failed = ', '.join(f'{result["model"]}: {result.get("message") or "no token usage"}'
                       for result in verification.get('models', []) if not (result['ok'] and result['usage']))
    return (f'Verification failed at {where}. {failed}. Fix the ACCLIMATE_PROVIDER_ variables and run '
            'npm run local:up again, or edit Model provider under Settings in the console.')
