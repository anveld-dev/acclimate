import { useState } from 'react';
import { Code } from 'lucide-react';
import { ConsoleLink } from './console-link';
import { CopyButton } from './copy-button';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { connectionHref } from '../lib/connection-navigation';
import { bundleHref } from '../navigation';
import {
  EnvironmentSnippet,
  InstallSnippet,
  SdkLanguage,
  sdkInstallCommand,
  type Language,
  type SetupScope,
} from './sdk-setup-snippets';

export function UseInAnApp({ state }: { state: SetupScope }) {
  const [language, setLanguage] = useState<Language>('typescript');
  const [open, setOpen] = useState(false);
  const install = sdkInstallCommand(language);
  const ids = `Workspace: ${state.workspaceId}\nBundle: ${state.bundleId}\nChannel: ${state.channel}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="use-in-app-trigger min-h-9">
          <Code aria-hidden="true" /> <span className="use-in-app-label">Use in an app</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[26rem] p-4" aria-label="Use this bundle in an app">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-sm">Use this bundle in an app</h2>
          <SdkLanguage language={language} onChange={setLanguage} />
        </div>
        <InstallSnippet command={install} />
        <EnvironmentSnippet apiUrl={state.publicApiUrl} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <pre className="min-w-0 whitespace-pre-wrap break-all">{ids}</pre>
          <CopyButton value={ids} label="Copy IDs" />
        </div>
        <div className="flex flex-wrap gap-2 border-t pt-3">
          <Button asChild>
            <ConsoleLink
              href={connectionHref(state.workspaceId, state)}
              onClick={() => setOpen(false)}
            >
              Connect an app
            </ConsoleLink>
          </Button>
          <Button asChild variant="outline">
            <ConsoleLink href={bundleHref(state, 'connect')} onClick={() => setOpen(false)}>
              Full setup guide
            </ConsoleLink>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
