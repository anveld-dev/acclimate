"""Keep what a failed gate needs for diagnosis, with the fixture's credentials removed.

Fixture logs live in a private temporary directory that is deleted when the gate exits.
Set ACCLIMATE_TEST_ARTIFACTS to a directory to keep redacted copies after a failure; CI
points it at the directory each job uploads. Nothing is copied after a passing run.

Every text that leaves the fixture directory goes through `redact`. It removes the values
the fixture generated or was given, the caller's own credential variables, and anything
shaped like a bearer token, URL password, credential parameter or assignment, issued machine
token or long random string. Digests and commit SHAs stay readable.
It never writes an environment.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import traceback
from urllib.parse import quote, quote_plus

ARTIFACTS_ENV = 'ACCLIMATE_TEST_ARTIFACTS'
REDACTED = '[redacted]'
ROOT = Path(__file__).resolve().parents[2]
# Shorter values are too common in ordinary log text to replace everywhere.
MIN_SECRET_LENGTH = 6
# Enough of a log to hold the failure without uploading an unbounded file.
MAX_LOG_BYTES = 5 * 1024 * 1024
SENSITIVE_NAME = re.compile(r'TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|(^|_)KEY($|_)|^ACCLIMATE_AUTH$', re.I)
RUN = r'[A-Za-z0-9_-]'
# A variable or field name that ends in a credential word. A bare `key` is too common to count.
CREDENTIAL_NAME = r'[a-z0-9_]*(?:token|secret|password|passwd)|[a-z0-9_]+key'
SHAPES = [
    # Private keys, whole block.
    (re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)', re.S), REDACTED),
    # Credential headers, to the end of the line.
    (re.compile(r'(?im)\b((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*)[^\r\n]+'),
     r'\1' + REDACTED),
    # A scheme and its credential. The credential has a character that prose such as
    # "Basic authentication" lacks.
    (re.compile(r'(?i:\b(bearer|basic|token))\s+(?=[A-Za-z0-9._~+/=-]*[0-9A-Z+/=._~-])[A-Za-z0-9._~+/=-]{8,}'),
     r'\1 ' + REDACTED),
    (re.compile(r'(://[^/\s:@]+:)[^@\s/]+@'), r'\1' + REDACTED + '@'),
    # JSON members named for a credential. Error codes ("code") are diagnosis, not secrets.
    (re.compile(r'(?i)("[a-z_]*(?:password|secret|token|api_?key|credential|cookie|authorization)[a-z_]*"\s*:\s*)'
                r'"(?:[^"\\]|\\.)*"'), r'\1"' + REDACTED + '"'),
    (re.compile(r'(?i)([?&](?:code|session_state|api_?key|key|sig|signature)=)[^&\s"\'<>,;]+'), r'\1' + REDACTED),
    # An authorization code leading a form body. A short value there is a status or exit code.
    (re.compile(r'(?i)((?:^|[\s"\'])code=)[A-Za-z0-9._~-]{16,}', re.M), r'\1' + REDACTED),
    # Environment and form assignments whose name ends in a credential word:
    # OPENAI_API_KEY=..., client_secret=..., PASSWORD="...".
    (re.compile(r'(?i)\b((?:' + CREDENTIAL_NAME + r'|id_token_hint)=)(?:"[^"\r\n]*"|\'[^\'\r\n]*\'|[^&\s"\'<>,;]+)'),
     r'\1' + REDACTED),
    # YAML mappings and `name: value` lines whose name ends in a credential word, to the end of
    # the line. Only at the start of a line, so prose such as "invalid token: expired" stays.
    (re.compile(r'(?im)^([ \t]*(?:-[ \t]+)?["\']?(?:' + CREDENTIAL_NAME + r')["\']?[ \t]*:[ \t]+)(?!"?' + re.escape(REDACTED) + r')\S[^\r\n]*'),
     r'\1' + REDACTED),
    # "password: value" anywhere on a line names its value.
    (re.compile(r'(?i)\b(pass(?:word|wd)[ \t]*:[ \t]*)(?!' + re.escape(REDACTED) + r')[^\s"\',;]+'),
     r'\1' + REDACTED),
    # Machine tokens the service issues, which no fixture records.
    (re.compile(r'\bacm_[0-9a-f]{32,}\b'), REDACTED),
    # Random tokens: more hex digits than a SHA-256 digest, or 40 or more URL-safe characters
    # mixing both cases and a digit. Lower-case names with digits (containers, migrations,
    # tests), commit SHAs and digests stay readable. A labelled digest (sha256:..., sha512-...)
    # is never a credential and stays whole, in any encoding.
    (re.compile(r'(?<!' + RUN + r')(?:(?P<digest>(?i:sha(?:1|224|256|384|512))[:-][A-Za-z0-9+/=_-]+)|'
                r'[0-9a-f]{65,}|[0-9A-F]{65,}|(?=' + RUN + r'*[a-z])(?=' + RUN + r'*[A-Z])(?='
                + RUN + r'*[0-9])' + RUN + r'{40,})(?!' + RUN + r')'),
     lambda match: match.group() if match.group('digest') else REDACTED),
]
_hinted = False


def strings(*values):
    """Flatten strings out of nested iterables and dictionary values. Bytes are decoded."""
    for value in values:
        if isinstance(value, str):
            yield value
        elif isinstance(value, (bytes, bytearray)):
            yield bytes(value).decode('utf-8', 'replace')
        elif isinstance(value, dict):
            yield from strings(*value.values())
        elif hasattr(value, '__iter__'):
            yield from strings(*value)


def spellings(value):
    """A secret as written, and as it appears inside JSON, a URL or a form body."""
    return {value, json.dumps(value)[1:-1], quote(value, safe=''), quote_plus(value)}


def whole_lines(text, started_inside):
    """Drop the first line of a read that began mid-file: it may be the end of a secret."""
    return text.partition('\n')[2] if started_inside and '\n' in text else text


def _named_secrets(value):
    if isinstance(value, dict):
        for name, item in value.items():
            if isinstance(item, str) and SENSITIVE_NAME.search(str(name)):
                yield item
            else:
                yield from _named_secrets(item)
    elif isinstance(value, list):
        for item in value:
            yield from _named_secrets(item)


def env_secrets(env):
    """Values of the credential variables in an environment, including those inside JSON values."""
    found = set()
    for name, value in env.items():
        if not SENSITIVE_NAME.search(name) or not isinstance(value, str):
            continue
        found.add(value)
        try:
            found.update(_named_secrets(json.loads(value)))
        except ValueError:
            pass
    return found


def redact(text, secrets=()):
    """Replace known secret values, then anything that has the shape of a credential."""
    known = set(strings(secrets)) | env_secrets(os.environ)
    known = {spelling for value in known if len(value) >= MIN_SECRET_LENGTH for spelling in spellings(value)}
    for value in sorted(known, key=len, reverse=True):
        text = text.replace(value, REDACTED)
    for pattern, replacement in SHAPES:
        text = pattern.sub(replacement, text)
    return text


def tail(text, lines=40):
    kept = text.strip().splitlines()[-lines:]
    return '\n'.join(kept)


def log_tail(path, secrets=(), lines=40):
    """The redacted end of a log file, or an empty string when there is none."""
    try:
        with open(path, 'rb') as stream:
            stream.seek(0, os.SEEK_END)
            start = max(0, stream.tell() - 64 * 1024)
            stream.seek(start)
            text = whole_lines(stream.read().decode('utf-8', 'replace'), start > 0)
    except OSError:
        return ''
    return tail(redact(text, secrets), lines)


def command_output(error, secrets=()):
    """The redacted end of what a failed or timed-out command wrote."""
    parts = []
    for name in ('stderr', 'stdout'):
        value = getattr(error, name, None)
        if isinstance(value, bytes):
            value = value.decode('utf-8', 'replace')
        if value and value.strip():
            parts.append(name + ':\n' + tail(redact(value, secrets), 40))
    return '\n'.join(parts)


class CommandFailed(subprocess.CalledProcessError):
    """A CalledProcessError whose message carries the command's redacted output."""

    def __init__(self, returncode, cmd, output=None, stderr=None, secrets=()):
        super().__init__(returncode, cmd, output, stderr)
        self.summary = redact(super().__str__(), secrets)
        self.detail = command_output(self, secrets)

    def __str__(self):
        return self.summary + ('\n' + self.detail if self.detail else '')


def location(error):
    """The innermost repository frame of an exception, as path:line in function."""
    for frame in reversed(traceback.extract_tb(error.__traceback__)):
        path = Path(frame.filename)
        if path.is_relative_to(ROOT) and 'node_modules' not in path.parts:
            return f'{path.relative_to(ROOT).as_posix()}:{frame.lineno} in {frame.name}'
    return 'unknown location'


def describe(error, secrets=()):
    """A redacted traceback, with the output of a failed command when the error carries one."""
    text = redact(''.join(traceback.format_exception(error)), secrets)
    if not isinstance(error, CommandFailed):
        output = command_output(error, secrets)
        if output:
            text += output + '\n'
    return text


def gate_name():
    script = Path(sys.argv[0] or 'gate')
    name = script.parent.name if script.stem == '__main__' else script.stem
    return re.sub(r'[^A-Za-z0-9_.-]+', '-', name).strip('-.') or 'gate'


def keep(secrets=(), logs=(), texts=None, label=None):
    """Write redacted copies of logs and named texts under ACCLIMATE_TEST_ARTIFACTS.

    Returns the new directory, or None when the variable is unset or there is nothing to keep.
    """
    global _hinted
    logs = [Path(path) for path in logs if Path(path).is_file() and Path(path).stat().st_size]
    texts = {name: text for name, text in (texts or {}).items() if text}
    if not logs and not texts:
        return None
    root = os.environ.get(ARTIFACTS_ENV, '').strip()
    if not root:
        if not _hinted:
            _hinted = True
            print(f'The fixture logs were deleted. Set {ARTIFACTS_ENV}=/a/directory to keep redacted copies '
                  'after a failure.', file=sys.stderr)
        return None
    root = Path(root).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    directory = Path(tempfile.mkdtemp(prefix=(label or gate_name()) + '-', dir=root))

    def write(name, text):
        target, number = directory / name, 1
        while target.exists():
            number += 1
            target = directory / f'{Path(name).stem}-{number}{Path(name).suffix}'
        descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
            stream.write(redact(text, secrets))

    for path in logs:
        with open(path, 'rb') as stream:
            stream.seek(0, os.SEEK_END)
            size = stream.tell()
            stream.seek(max(0, size - MAX_LOG_BYTES))
            text = whole_lines(stream.read().decode('utf-8', 'replace'), size > MAX_LOG_BYTES)
        if size > MAX_LOG_BYTES:
            text = f'[the first {size - MAX_LOG_BYTES} bytes were left out]\n' + text
        write(path.name, text)
    for name, text in texts.items():
        write(name, text)
    print(f'Kept redacted fixture diagnostics in {directory}', file=sys.stderr)
    return directory
