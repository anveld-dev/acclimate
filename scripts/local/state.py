"""Filesystem state, locking, secrets, and atomic file helpers for the local stack."""

from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SECRET_NAMES = (
    'postgres',
    'keycloak_postgres',
    'keycloak_admin',
    'operator',
    'oidc_client',
    'login',
    'console',
    'runtime',
    'provider_key',
)


def directory(path, private=False):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError(f'Expected an owned directory at {path}')
    if private and info.st_mode & 0o077:
        raise ValueError(f'Set mode 0700 on {path}')


@contextmanager
def locked_state(root):
    local = root / '.local'
    directory(local)
    # Lock the parent so reset can remove stack/ without invalidating the lock.
    fd = os.open(local, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('Another local stack command is running.') from None
        yield local / 'stack'
    finally:
        os.close(fd)


def existing_file(path, mode):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != mode):
        raise ValueError(f'Expected an owned regular file with mode {mode:04o} at {path}')
    return path.read_bytes()


def write_file(path, value, mode=0o600):
    if existing_file(path, mode) == value:
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        temp_path = Path(temporary.name)
        try:
            os.fchmod(temporary.fileno(), mode)
            temporary.write(value)
            temporary.flush()
            os.replace(temp_path, path)
        finally:
            temp_path.unlink(missing_ok=True)


def write_env(path, values):
    write_file(path, ''.join(f'{key}={value}\n' for key, value in values.items()).encode())


def credentials(state):
    path = state / 'credentials.json'
    saved = existing_file(path, 0o600)
    if saved is None:
        values = {name: secrets.token_hex(32) for name in SECRET_NAMES}
    else:
        values = json.loads(saved)
    # Preserve the runtime credential in existing local installations.
    if isinstance(values, dict) and 'evaluator' in values and 'runtime' not in values:
        values['runtime'] = values.pop('evaluator')
        saved = None
    # Stacks created before learning ran on the service have no provider encryption key.
    if isinstance(values, dict) and 'provider_key' not in values:
        values['provider_key'] = secrets.token_hex(32)
        saved = None
    if (not isinstance(values, dict) or set(values) != set(SECRET_NAMES)
            or any(not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{64}', value)
                   for value in values.values())
            or len(set(values.values())) != len(SECRET_NAMES)):
        raise ValueError(f'Invalid local credentials in {path}')
    if saved is None:
        write_file(path, (json.dumps(values, indent=2) + '\n').encode())
    return values


def project_suffix(root):
    return hashlib.sha256(os.fsencode(root)).hexdigest()[:12]
