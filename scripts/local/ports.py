"""Loopback port selection and persistence for the local stack."""

import json
import os
import re
import socket
from typing import NamedTuple

from scripts.local.state import existing_file, project_suffix, write_file

# Stacks saved before automatic port selection used these defaults.
DEFAULT_PORT = 3443
DEFAULT_MAIL_PORT = 8025
# Automatic selection starts at a per-checkout block below the usual ephemeral ranges.
AUTO_PORTS = (10000, 30000)
AUTO_ATTEMPTS = 200


class Endpoints(NamedTuple):
    """Loopback ports. Each one is identical inside the proxy namespace and on the host."""

    port: int = DEFAULT_PORT
    mail_port: int = DEFAULT_MAIL_PORT

    def ports(self):
        return (self.port, self.port + 1, self.port + 2, self.mail_port)

    @property
    def console(self):
        return f'https://localhost:{self.port}'

    @property
    def api(self):
        return f'https://127.0.0.1:{self.port + 1}'

    @property
    def keycloak(self):
        return f'https://127.0.0.1:{self.port + 2}'

    @property
    def issuer(self):
        return self.keycloak + '/realms/acclimate'

    @property
    def mailpit(self):
        return f'http://localhost:{self.mail_port}'

    def environment(self):
        return dict(
            ACCLIMATE_LOCAL_CONSOLE_PORT=str(self.port),
            ACCLIMATE_LOCAL_API_PORT=str(self.port + 1),
            ACCLIMATE_LOCAL_KEYCLOAK_PORT=str(self.port + 2),
            ACCLIMATE_LOCAL_MAIL_PORT=str(self.mail_port),
        )


DEFAULT = Endpoints()


def requested_port(environ, name):
    raw = environ.get(name)
    if raw is None or raw == '':
        return None
    if not re.fullmatch(r'[0-9]{4,5}', raw) or not 1024 <= int(raw) <= 65532:
        raise ValueError(f'{name} must be a port between 1024 and 65532')
    return int(raw)


def derived_port(root):
    """Start each checkout at its own block so parallel checkouts rarely collide."""
    low, high = AUTO_PORTS
    blocks = (high - low) // 10
    return low + int(project_suffix(root), 16) % blocks * 10


def port_free(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe_socket:
        try:
            probe_socket.bind(('127.0.0.1', port))
        except OSError:
            return False
    return True


def busy(candidate, is_free):
    return [port for port in candidate.ports() if not is_free(port)]


def describe_ports(ports):
    return ('port ' if len(ports) == 1 else 'ports ') + ', '.join(str(port) for port in ports)


def free_block(start, is_free, mail_port=None):
    low, high = AUTO_PORTS
    port = start
    for _ in range(AUTO_ATTEMPTS):
        candidate = Endpoints(port, port + 3 if mail_port is None else mail_port)
        if not busy(candidate, is_free):
            return candidate
        port = port + 10 if port + 13 <= high else low
    raise ValueError('Could not find four free loopback ports. '
                     'Set ACCLIMATE_LOCAL_PORT and ACCLIMATE_LOCAL_MAIL_PORT to free ports.')


def saved_endpoints(state):
    path = state / 'ports.json'
    saved = existing_file(path, 0o600) if state.exists() else None
    if saved is None:
        return None
    data = json.loads(saved)
    if (not isinstance(data, dict) or set(data) != set(Endpoints._fields)
            or any(type(value) is not int for value in data.values())):
        raise ValueError(f'Invalid local ports in {path}')
    return Endpoints(**data)


def current_endpoints(state):
    """Ports for down and reset. Compose finds containers by project, so defaults suffice."""
    return saved_endpoints(state) or DEFAULT


def select_endpoints(root, state, environ=os.environ, is_free=port_free, running=False):
    """Choose the stack's ports without saving them.

    Keycloak and the service record the console and issuer addresses after the first
    successful start, so saved ports cannot change without a reset. Before that,
    every start checks its ports and an explicit request always wins.
    """
    port = requested_port(environ, 'ACCLIMATE_LOCAL_PORT')
    mail_port = requested_port(environ, 'ACCLIMATE_LOCAL_MAIL_PORT')
    saved = saved_endpoints(state)
    if saved is not None:
        for name, field, value in (('ACCLIMATE_LOCAL_PORT', 'port', port),
                                   ('ACCLIMATE_LOCAL_MAIL_PORT', 'mail_port', mail_port)):
            if value is not None and value != getattr(saved, field):
                raise ValueError(
                    f'This stack was first started with {name}={getattr(saved, field)}, and Keycloak '
                    'recorded that address. Unset the variable to keep it, or run npm run local:reset '
                    'to start over with new ports.')
        taken = [] if running else busy(saved, is_free)
        if taken:
            raise ValueError(
                f'Another process is using {describe_ports(taken)}. This stack keeps the ports from its '
                f'first start ({saved.console}). Stop that process, or run npm run local:reset and start '
                'again to choose new ports.')
        return saved
    if port is not None:
        candidate = Endpoints(port, port + 3 if mail_port is None else mail_port)
        taken = busy(candidate, is_free)
        if taken:
            free = free_block(derived_port(root), is_free)
            raise ValueError(
                f'Another process is using {describe_ports(taken)}. Run '
                f'ACCLIMATE_LOCAL_PORT={free.port} ACCLIMATE_LOCAL_MAIL_PORT={free.mail_port} npm run local:up, '
                'or unset both variables to pick free ports automatically.')
        return candidate
    if mail_port is not None and not is_free(mail_port):
        free = free_block(derived_port(root), is_free)
        raise ValueError(
            f'Another process is using port {mail_port}. Run ACCLIMATE_LOCAL_MAIL_PORT={free.mail_port} '
            'npm run local:up, or unset it to pick a free port automatically.')
    return free_block(derived_port(root), is_free, mail_port)


def save_endpoints(state, ports):
    write_file(state / 'ports.json', (json.dumps(ports._asdict(), indent=2) + '\n').encode())
