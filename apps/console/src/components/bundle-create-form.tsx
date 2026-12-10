import type { BundlePayload } from '@anveld/acclimate-sdk';
import type { CompatibilityIssue, CompatibilityTarget } from '@anveld/acclimate-sdk/validation';
import { ArrowRight, Files, FileText, Upload } from 'lucide-react';
import { ImportContent } from './import-content';
import { SyntaxCode } from './syntax-code';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { NativeSelect } from './ui/native-select';
import { RadioGroup, RadioGroupItem } from './ui/radio-group';
import { Textarea } from './ui/textarea';

export const EMPTY_IMPORT: BundlePayload = { schemaVersion: 1, files: [] };

export type BundleSource = 'created' | 'imported' | 'files';

export function BundleCreateForm({
  workspaceId,
  pending,
  source,
  name,
  initialText,
  importedFiles,
  readingFiles,
  json,
  channel,
  compatibilityTarget,
  confirmed,
  preview,
  validationError,
  importIssues,
  onSourceChange,
  onNameChange,
  onInitialTextChange,
  onImportedFilesChange,
  onReadingChange,
  onJsonChange,
  onChannelChange,
  onCompatibilityTargetChange,
  onConfirmedChange,
  onCreate,
  onCancel,
}: {
  workspaceId: string;
  pending: boolean;
  source: BundleSource;
  name: string;
  initialText: string;
  importedFiles: BundlePayload;
  readingFiles: boolean;
  json: string;
  channel: string;
  compatibilityTarget: CompatibilityTarget;
  confirmed: boolean;
  preview: { path: string; kind: string; text: string }[] | undefined;
  validationError: string;
  importIssues: CompatibilityIssue[];
  onSourceChange: (value: BundleSource) => void;
  onNameChange: (value: string) => void;
  onInitialTextChange: (value: string) => void;
  onImportedFilesChange: (value: BundlePayload) => void;
  onReadingChange: (reading: boolean) => void;
  onJsonChange: (value: string) => void;
  onChannelChange: (value: string) => void;
  onCompatibilityTargetChange: (value: CompatibilityTarget) => void;
  onConfirmedChange: (value: boolean) => void;
  onCreate: () => void;
  onCancel: () => void;
}) {
  return (
    <section
      className="bundle-create-form mx-auto max-w-3xl space-y-5 rounded-xl border bg-card p-5 sm:p-6"
      aria-label="Create a bundle"
    >
      <fieldset className="space-y-2" disabled={pending}>
        <legend className="sr-only">Source</legend>
        <RadioGroup
          name="bundle-source"
          aria-label="Bundle source"
          className="grid gap-2 sm:grid-cols-3"
          value={source}
          disabled={pending}
          onValueChange={(value) => onSourceChange(value as BundleSource)}
        >
          {(
            [
              ['created', 'Write instructions', FileText],
              ['files', 'Import files', Files],
              ['imported', 'Import JSON', Upload],
            ] as const
          ).map(([value, label, Icon]) => (
            <Label
              key={value}
              htmlFor={`bundle-source-${value}`}
              className={`flex min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-2 py-2.5 text-sm sm:px-3 ${source === value ? 'border-primary bg-primary/5 font-medium' : 'text-muted-foreground hover:bg-muted/50'}`}
            >
              <RadioGroupItem id={`bundle-source-${value}`} value={value} />
              <Icon className="hidden size-4 shrink-0 sm:block" aria-hidden="true" />
              {label}
            </Label>
          ))}
        </RadioGroup>
      </fieldset>
      <div className="space-y-2">
        <Label htmlFor="new-bundle-name">Bundle name</Label>
        <Input
          disabled={pending}
          id="new-bundle-name"
          autoFocus
          placeholder="e.g. Engineering guidelines"
          value={name}
          maxLength={200}
          onChange={(e) => onNameChange(e.target.value)}
        />
      </div>
      {source === 'created' && (
        <div className="space-y-2">
          <Label htmlFor="new-bundle-instructions">Instructions</Label>
          <Textarea
            disabled={pending}
            id="new-bundle-instructions"
            value={initialText}
            onChange={(e) => onInitialTextChange(e.target.value)}
            className="min-h-32 text-sm leading-relaxed"
            placeholder="How should your agent work? Describe your team’s conventions, review standards or preferred approach."
          />
        </div>
      )}
      {source === 'files' && (
        <div className="space-y-3">
          <ImportContent
            payload={importedFiles}
            disabled={pending}
            onReadingChange={onReadingChange}
            onApply={(payload) => {
              onImportedFilesChange(payload);
              onConfirmedChange(false);
            }}
          />
          {importedFiles.files.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              disabled={pending || readingFiles}
              onClick={() => {
                onImportedFilesChange(EMPTY_IMPORT);
                onConfirmedChange(false);
              }}
            >
              Clear imported files
            </Button>
          )}
        </div>
      )}
      {source === 'imported' && (
        <div className="space-y-2">
          <Label htmlFor="new-bundle-json">Bundle JSON</Label>
          <Textarea
            disabled={pending}
            id="new-bundle-json"
            className="min-h-48 font-mono text-sm"
            placeholder={
              '{"schemaVersion": 1, "files": [{"path": "AGENTS.md", "kind": "instruction", "text": "Your instructions"}]}'
            }
            value={json}
            onChange={(e) => onJsonChange(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            Paste a bundle export with schemaVersion and files. Review its entries below before
            publishing.
          </p>
          {validationError && (
            <p role="alert" className="text-sm text-destructive">
              {validationError}
            </p>
          )}
        </div>
      )}
      <Disclosure className="rounded-lg border px-4 py-3">
        <DisclosureTrigger className="cursor-pointer text-sm font-medium">
          Publishing settings{' '}
          <span className="font-normal text-muted-foreground">
            · {channel || 'Choose a channel'}
            {` · ${compatibilityTarget}`}
          </span>
        </DisclosureTrigger>
        <DisclosureContent>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="new-bundle-channel">Initial channel</Label>
              <Input
                disabled={pending}
                id="new-bundle-channel"
                value={channel}
                onChange={(e) => onChannelChange(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                A named release your agents can follow. Stable works for most teams.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="new-bundle-target">Compatibility target</Label>
              <NativeSelect
                disabled={pending}
                id="new-bundle-target"
                value={compatibilityTarget}
                onChange={(e) =>
                  onCompatibilityTargetChange(e.target.value as CompatibilityTarget)
                }
              >
                {['generic', 'codex', 'claude', 'pi', 'cursor'].map((target) => (
                  <option key={target} value={target}>
                    {target === 'generic' ? 'Generic · no native checks' : target}
                  </option>
                ))}
              </NativeSelect>
              <p className="text-xs text-muted-foreground">
                Fixed after creation. Choose your agent for native compatibility checks.
              </p>
            </div>
          </div>
        </DisclosureContent>
      </Disclosure>
      {preview && preview.length > 0 && source !== 'created' && (
        <div className="space-y-3 rounded-lg border p-4">
          <h3 className="font-medium">Import preview · {compatibilityTarget}</h3>
          {preview.map((file) => (
            <Disclosure key={`${source}-${file.path}`}>
              <DisclosureTrigger className="break-all text-sm">
                {file.path} · {file.kind}
              </DisclosureTrigger>
              <DisclosureContent>
                <SyntaxCode
                  className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-sm"
                  code={file.text}
                  path={file.path}
                />
              </DisclosureContent>
            </Disclosure>
          ))}
          <Label className="flex items-center gap-2 text-sm">
            <Checkbox
              aria-label="Confirm these entries for import"
              disabled={pending || readingFiles}
              checked={confirmed}
              onCheckedChange={(checked) => onConfirmedChange(checked === true)}
            />
            Confirm these entries for import
          </Label>
        </div>
      )}
      {importIssues.length > 0 && (
        <div role="status" className="space-y-2 rounded-md border p-3">
          <p>
            Repair native compatibility issues before publishing. Incomplete content can be found in
            an existing version.
          </p>
          <ul className="list-inside list-disc">
            {importIssues.map((issue, index) => (
              <li key={index}>
                {issue.path || issue.package || issue.code}: {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="border-t pt-5" aria-label="Initial publication summary">
        <p className="text-sm">
          Publishes{' '}
          {preview
            ? `${preview.length} ${preview.length === 1 ? 'entry' : 'entries'}`
            : 'the validated entries'}{' '}
          to <strong>{channel || '(choose a channel)'}</strong>.
        </p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Available immediately after creation. Existing bundles are not overwritten. No evaluation
          is run.
          {compatibilityTarget === 'generic'
            ? ' Native compatibility is unchecked.'
            : ` Target: ${compatibilityTarget}, fixed for this bundle.`}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={
            pending ||
            readingFiles ||
            !workspaceId ||
            !name.trim() ||
            !channel.trim() ||
            !preview ||
            !preview.length ||
            importIssues.length > 0 ||
            (source === 'created' && !initialText.trim()) ||
            ((source === 'imported' || source === 'files') && !confirmed)
          }
          onClick={onCreate}
        >
          {pending
            ? 'Publishing…'
            : source === 'imported' || source === 'files'
              ? 'Import and publish'
              : 'Create and publish'}
          {!pending && <ArrowRight aria-hidden="true" />}
        </Button>
        <Button variant="ghost" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}
