"""Real isolated console/browser fixture; all assertions live in readable step files."""
import time
from urllib.parse import quote, urlencode
from playwright.sync_api import Error as PlaywrightError, sync_playwright, expect
from scripts.productization.qualify import ROOT, port
from scripts.testing.identity import TLSProxy
from scripts.testing.runtime import ConsoleProcess


def goto(page, url):
    """Navigate, retrying when the host's network interfaces change mid-navigation.

    Docker adds an interface when a scenario starts a container, and Chromium aborts
    navigations in flight with ERR_NETWORK_CHANGED. That says nothing about the console.
    """
    for attempt in range(3):
        try:
            return page.goto(url)
        except PlaywrightError as error:
            if 'ERR_NETWORK_CHANGED' not in str(error) or attempt == 2:
                raise
            time.sleep(1)


class BrowserFixture:
    def __init__(self, world):
        self.world = world
        self.errors = []
        self.console_port = port()
        self.internal_base = 'http://127.0.0.1:' + str(self.console_port)
        subject = world.prepare_browser_identity()
        self.identity = world.h.identity()
        self.proxy = TLSProxy(world.h.dir / ('proxy-' + str(self.console_port)), self.internal_base, world.h.base)
        self.base = self.origin = self.proxy.base
        self.identity.register_client(self.origin)
        self.ca_path = world.h.dir / ('console-ca-' + str(self.console_port) + '.pem')
        self.ca_path.write_bytes(self.identity.ca_path.read_bytes() + self.proxy.ca_path.read_bytes())
        env = {key: value for key,value in world.h.env.items() if not key.startswith('CONSOLE_')}
        env.update(PORT=str(self.console_port),HOST='127.0.0.1',CONSOLE_SERVICE_URL=getattr(world,"console_service_base",world.h.base),
                   CONSOLE_SERVICE_TOKEN=world.console_token, CONSOLE_LOGIN_TOKEN=world.login_token,
                   CONSOLE_ORIGIN=self.origin, CONSOLE_PUBLIC_API_URL=self.origin,
                   CONSOLE_OIDC_ISSUER=self.identity.issuer, CONSOLE_OIDC_CLIENT_ID=self.identity.client_id,
                   CONSOLE_OIDC_CLIENT_SECRET=self.identity.client_secret,
                   NODE_EXTRA_CA_CERTS=str(self.ca_path),CONSOLE_WORKSPACE=world.h.project,CONSOLE_ALLOW_EDITS='true')
        self.env = env
        dev = getattr(world, 'dev_console', False)
        self.console = None
        self.process = None
        try:
            self.console = ConsoleProcess(
                ROOT,
                env,
                self.base,
                runtime='vite' if dev else 'built',
                port=self.console_port,
                log_path=world.h.dir / ('console-' + str(self.console_port) + '.log'),
                ca=self.ca_path,
                timeout=30,
                stop_timeout=15,
            ).start()
            self.process = self.console.process
            if callable(getattr(world, 'acquire_browser', None)):
                self._owns_browser = False
                self.playwright = None
                self.browser = world.acquire_browser()
            else:
                self._owns_browser = True
                self.playwright = sync_playwright().start()
                self.browser = self.playwright.chromium.launch(headless=True)
            self.context = self.browser.new_context(ignore_https_errors=True,viewport={'width':1440,'height':1000},accept_downloads=True,permissions=['clipboard-read','clipboard-write'])
            self.trace_enabled = not getattr(world, 'sensitive_fixture', False)
            if self.trace_enabled:
                self.context.tracing.start(screenshots=True, snapshots=True, sources=True)
            self.sign_in(self.context, subject)
            self.new_page()
            if dev:
                self.page.goto(self.base)
                # Dev ESM loads barrel exports eagerly; production tree shaking
                # can hide Node-only SDK exports accidentally imported by UI.
                self.page.evaluate('''async () => {
                    for (const name of ['bundle-library', 'import-content', 'bundle-content', 'bundle-releases', 'bundle-learning'])
                        await import('/src/components/' + name + '.tsx');
                }''')
                assert not self.errors, 'Development browser errors: ' + '\n'.join(self.errors)
        except BaseException:
            self.close()
            raise

    def sign_in(self, context=None, subject='operator'):
        """Normal browser login through discovery/code/JWKS, including native Chrome contexts."""
        context = context or self.context
        page = context.new_page()
        page.set_default_timeout(15000)
        response = goto(page, self.base + '/auth/login')
        assert response and response.status == 200, 'OIDC fixture authorization did not load'
        page.get_by_label('Fixture subject').fill(subject)
        with page.expect_response(lambda response: response.url.startswith(self.base + '/auth/callback?')):
            page.get_by_role('button', name='Sign in to fixture').click()
        page.wait_for_url(self.base + '/**', timeout=15000)
        assert any(cookie['name'] == 'acclimate_session' and cookie.get('secure') and cookie.get('httpOnly')
                   for cookie in context.cookies(self.base)), 'Verified OIDC callback did not set a secure session'
        page.close()

    def new_page(self):
        self.page = self.context.new_page()
        self.page.set_default_timeout(10000)
        self.page.on('pageerror',lambda error:self.errors.append(str(error)))

    def workspace_path(self, view='bundles', workspace_id=None):
        project=quote(workspace_id or self.world.h.project,safe='')
        settings=view in ('members','model-provider','tokens')
        return '/w/'+project+('/settings/' if settings else '/')+view

    def bundle_path(self, view='content', bundle_id=None, channel='stable', **search):
        project=quote(self.world.h.project,safe='')
        bundle=quote(bundle_id or self.world.setup['bundle']['id'],safe='')
        path='/w/'+project+'/bundles/'+bundle+'/channels/'+quote(channel,safe='')+'/'+view
        return path+('?' + urlencode({k:v for k,v in search.items() if v is not None}) if search else '')

    def canonical(self, path):
        if path in ('/setup','/'): return self.workspace_path()
        if path=='/access': return self.workspace_path('members')
        if path=='/integrations': return self.workspace_path('connections')
        if path in ('/content','/releases','/connect'): return self.bundle_path(path[1:])
        return path

    def visit(self, path, *, page=None):
        page = page or self.page
        path = self.canonical(path)
        response = goto(page, self.base + path)
        assert response and response.status == 200, 'Console route did not load: ' + path
        # The rail exposes its expansion state only once React has hydrated.
        page.locator('#desktop-workspace-rail[data-rail-expanded]').wait_for(state='attached')
        expect(page.get_by_role('main')).to_be_visible()

    def select_bundle(self):
        path=self.bundle_path('content')
        self.visit(path)
        expect(self.page).to_have_url(self.base+path)
        expect(self.page.get_by_test_id('entry-content')).to_be_visible()

    def restart_browser(self):
        state=self.context.storage_state()
        self.context.close()
        if getattr(self, '_owns_browser', True):
            self.browser.close()
            self.browser=self.playwright.chromium.launch(headless=True)
        else:
            if getattr(self.world, '_browser', None) is self.browser:
                self.world._browser = None
            self.browser.close()
            self.browser = self.world.acquire_browser()
        self.context=self.browser.new_context(ignore_https_errors=True,storage_state=state,viewport={'width':1440,'height':1000},accept_downloads=True,permissions=['clipboard-read','clipboard-write'])
        if self.trace_enabled:
            self.context.tracing.start(screenshots=True, snapshots=True, sources=True)
        self.new_page()

    def close(self):
        try:
            context = getattr(self, 'context', None)
            self.context = None
            if context:
                context.close()
        finally:
            try:
                if getattr(self, '_owns_browser', False):
                    browser = getattr(self, 'browser', None)
                    self.browser = None
                    if browser:
                        browser.close()
            finally:
                try:
                    if getattr(self, '_owns_browser', False):
                        driver = getattr(self, 'playwright', None)
                        self.playwright = None
                        if driver:
                            driver.stop()
                finally:
                    try:
                        console = getattr(self, 'console', None)
                        self.console = None
                        if console:
                            console.close()
                    finally:
                        proxy = getattr(self, 'proxy', None)
                        if proxy:
                            proxy.close()
