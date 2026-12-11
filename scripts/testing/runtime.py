"""Shared process, readiness polling, and venv re-exec helpers for testing scripts."""

import importlib.util
import os
from pathlib import Path
import signal
import ssl
import subprocess
import sys
import time
from urllib.request import Request, urlopen


def ensure_venv_python(min_version, venv_dir, hint, *, require_module=None, script=None):
    """Re-exec under venv_dir when Python is below min_version or lacks require_module."""
    too_old = sys.version_info < min_version
    missing = bool(require_module and importlib.util.find_spec(require_module) is None)
    if not (too_old or missing):
        return
    executable = Path(venv_dir) / 'bin' / 'python'
    if executable.exists() and Path(sys.executable).resolve() != executable.resolve():
        target = str(script if script is not None else sys.argv[0])
        os.execv(str(executable), [str(executable), target, *sys.argv[1:]])
    sys.exit(hint)


def wait_url(url, timeout=30, headers=None, *, ca=None, process=None, interval=0.2):
    """Poll an HTTP(S) URL until 2xx, or fail early if process exits or deadline passes."""
    deadline = time.monotonic() + timeout
    context = ssl.create_default_context(cafile=str(ca)) if ca else None
    request = Request(url, headers=headers) if headers else url
    while time.monotonic() < deadline:
        if process is not None and process.poll() is not None:
            raise RuntimeError('Owned process exited before readiness')
        try:
            with urlopen(request, timeout=2, context=context) as response:
                if 200 <= response.status < 300:
                    return
        except OSError:
            if process is not None and process.poll() is not None:
                raise RuntimeError('Owned process exited before readiness')
            time.sleep(interval)
    raise RuntimeError('Owned process readiness timed out')


def stop_process_group(proc, timeout=5):
    """Terminate a child process group cleanly, falling back to SIGKILL after timeout."""
    if proc is None or proc.poll() is not None:
        return
    try:
        pgid = os.getpgid(proc.pid)
    except ProcessLookupError:
        proc.wait(timeout=max(timeout, 5))
        return
    use_group = pgid == proc.pid
    try:
        if use_group:
            os.killpg(pgid, signal.SIGTERM)
        else:
            proc.terminate()
    except ProcessLookupError:
        proc.wait(timeout=max(timeout, 5))
        return
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            if use_group:
                os.killpg(pgid, signal.SIGKILL)
            else:
                proc.kill()
        except ProcessLookupError:
            pass
        proc.wait(timeout=max(timeout, 5))


class ConsoleProcess:
    """Context manager launching the console server (built or Vite) and stopping its group."""

    def __init__(
        self,
        root,
        env,
        ready_url,
        *,
        runtime='built',
        port=None,
        log_path=None,
        ca=None,
        timeout=180,
        stop_timeout=15,
    ):
        self.root = Path(root)
        self.env = env
        self.ready_url = ready_url
        self.runtime = runtime
        self.port = port
        self.log_path = Path(log_path) if log_path is not None else None
        self.ca = ca
        self.timeout = timeout
        self.stop_timeout = stop_timeout
        self.process = None
        self._log = None

    def _command(self):
        if self.runtime == 'vite':
            if self.port is None:
                raise ValueError('port is required for Vite console runtime')
            return [
                'node',
                str(self.root / 'node_modules/vite/bin/vite.js'),
                '--host',
                '127.0.0.1',
                '--port',
                str(self.port),
                '--strictPort',
            ]
        return ['node', '.output/server/index.mjs']

    def start(self):
        command = self._command()
        try:
            stdout = subprocess.DEVNULL
            if self.log_path is not None:
                self._log = open(self.log_path, 'w+')
                stdout = self._log
            self.process = subprocess.Popen(
                command,
                cwd=self.root / 'apps/console',
                env=self.env,
                stdout=stdout,
                stderr=stdout,
                start_new_session=True,
            )
            wait_url(self.ready_url, timeout=self.timeout, ca=self.ca, process=self.process)
        except BaseException as error:
            self.close()
            if isinstance(error, RuntimeError) and self.log_path is not None:
                # Readiness errors only say that the console stopped or stalled; its log says why.
                from scripts.testing.diagnostics import env_secrets, log_tail
                lines = log_tail(self.log_path, env_secrets(self.env))
                if lines:
                    raise RuntimeError(f'{error}. Last lines of the console log, redacted:\n{lines}') from error
            raise
        return self

    def close(self):
        try:
            stop_process_group(self.process, timeout=self.stop_timeout)
        finally:
            self.process = None
            if self._log is not None:
                self._log.close()
                self._log = None

    def __enter__(self):
        return self.start()

    def __exit__(self, *_):
        self.close()
