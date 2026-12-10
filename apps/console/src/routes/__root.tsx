import {
  createRootRoute,
  HeadContent,
  Link,
  Outlet,
  Scripts,
  redirect,
} from '@tanstack/react-router';
import { signInHref } from '../lib/return-destination';
import { PendingChangesProvider } from '../components/pending-changes';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Shell } from '../components/shell';
import { readNavigation } from '../server/navigation-state';
import { Button } from '@/components/ui/button';
import styles from '../styles.css?url';

export const Route = createRootRoute({
  loader: async ({ location, cause }) => {
    const nav = await readNavigation({ data: { path: location.pathname } });
    // Background revalidation must not navigate away from browser edits.
    if (
      !nav.access.ok &&
      nav.access.requiresSignIn &&
      cause !== 'stay' &&
      !location.pathname.startsWith('/auth/')
    ) {
      throw redirect({ href: signInHref(location.href), reloadDocument: true });
    }
    return nav;
  },
  staleTime: 0,
  shouldReload: true,
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'Acclimate · Agent context' },
      { name: 'description', content: 'Manage instructions, skills and memory for your agents.' },
    ],
    links: [
      { rel: 'stylesheet', href: styles },
      { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
    ],
  }),
  headers: () => ({ 'Cache-Control': 'private, no-store' }),
  component: Root,
  notFoundComponent: () => (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <p>This page is not part of the console.</p>
      <Button asChild variant="outline">
        <Link to="/">Back to bundles</Link>
      </Button>
    </div>
  ),
  errorComponent: () => (
    <div className="space-y-4" role="alert">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p>Refresh the page to try again. Check Releases before repeating a publish.</p>
      <Button asChild variant="outline">
        <a href="/">Back to bundles</a>
      </Button>
    </div>
  ),
});

function Root() {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <TooltipProvider>
          <PendingChangesProvider>
            <Shell>
              <Outlet />
            </Shell>
          </PendingChangesProvider>
        </TooltipProvider>
        <Toaster theme="system" position="bottom-right" richColors />
        <Scripts />
      </body>
    </html>
  );
}
