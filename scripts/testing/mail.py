"""Owned Mailpit process for browser fixtures. Never shares the developer inbox."""
import os
import subprocess
from scripts.mailpit import binary
from scripts.productization.qualify import port
from scripts.testing.runtime import wait_url


class MailpitFixture:
    def __init__(self, directory):
        self.smtp_port, self.ui_port = port(), port()
        self.base = f'http://127.0.0.1:{self.ui_port}'
        # Locate (and on first use download) the binary before opening anything to close.
        command = [str(binary()), '--smtp', f'127.0.0.1:{self.smtp_port}', '--listen', f'127.0.0.1:{self.ui_port}', '--database', str(directory/'mailpit.db'), '--disable-version-check', '--quiet']
        self.process = None
        self.log = (directory/'mailpit.log').open('w')
        try:
            self.process = subprocess.Popen(command, env={key:value for key,value in os.environ.items() if not key.startswith('MP_')}, stdout=self.log, stderr=self.log)
            wait_url(self.base+'/livez', timeout=10, process=self.process, name='Disposable Mailpit')
        except BaseException:
            self.close()
            raise

    def smtp_env(self, console_origin='https://console.fixture.invalid'):
        """Service settings that send mail to this inbox, with links to console_origin."""
        return dict(ACCLIMATE_SMTP_HOST='127.0.0.1', ACCLIMATE_SMTP_PORT=str(self.smtp_port), ACCLIMATE_SMTP_TLS='none',
                    ACCLIMATE_SMTP_FROM='Acclimate <noreply@acclimate.local>', ACCLIMATE_CONSOLE_ORIGIN=console_origin)

    def close(self):
        try:
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
                try: self.process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    self.process.kill(); self.process.wait(timeout=5)
        finally:
            self.log.close()
