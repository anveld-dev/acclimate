import type { ConsoleState } from '../server/channel';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group';
import { CopyButton } from './copy-button';
import { SyntaxCode } from './syntax-code';
import releaseMetadata from '../../../../scripts/packaging/release-metadata.json';

type Ready = Extract<ConsoleState, { status: 'ready' }>;
export type SetupScope = Pick<
  Ready,
  'workspaceId' | 'bundleId' | 'bundleName' | 'channel' | 'publicApiUrl'
>;
export type Language = 'typescript' | 'python';

export function SdkLanguage({
  language,
  onChange,
}: {
  language: Language;
  onChange: (language: Language) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      value={language}
      aria-label="Recipe language"
      onValueChange={(value) => {
        if (value === 'typescript' || value === 'python') onChange(value);
      }}
    >
      <ToggleGroupItem className="min-h-9" value="typescript">
        TypeScript
      </ToggleGroupItem>
      <ToggleGroupItem className="min-h-9" value="python">
        Python
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

function sdkArtifact(language: Language) {
  return releaseMetadata.artifacts.find(
    (item) => item.package === (language === 'typescript' ? '@anveld/acclimate-sdk' : 'acclimate-sdk'),
  )!;
}

export function sdkInstallCommand(language: Language, pluginFile?: string) {
  const path = '/absolute/path/to/release/';
  const artifact = path + sdkArtifact(language).file;
  return language === 'typescript'
    ? `npm install ${artifact}${pluginFile ? ' ' + path + pluginFile : ''}`
    : `python3 -m pip install ${artifact}`;
}

export function InstallSnippet({ command }: { command: string }) {
  return (
    <div className="sdk-install-command">
      <SyntaxCode
        code={command}
        language="bash"
        aria-label="SDK package install command"
        className="sdk-command-code select-text"
      />
      <CopyButton value={command} label="Copy install command" iconOnly />
    </div>
  );
}

export function EnvironmentSnippet({ apiUrl }: { apiUrl: string }) {
  return (
    <pre className="sdk-environment-snippet">
      {`ACCLIMATE_URL=${apiUrl}\nACCLIMATE_TOKEN=<connection credential>\nACCLIMATE_CONNECTION=<connection ID>`}
    </pre>
  );
}
