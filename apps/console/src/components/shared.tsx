import { ReceiptTime } from './receipt-time';
import { Fragment, type ReactNode } from 'react';
import { AlertCircle, Bookmark, Code2, FileText } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import type { BundleFile, FileKind } from '@anveld/acclimate-sdk';
import type { ConsoleState } from '../server/channel';
import { WorkspaceMenuButton } from './workspace-chrome';
import { PageHeader } from './page-header';

export function PageTitle({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <PageHeader
      title={title}
      description={description}
      actions={actions}
      utility={<WorkspaceMenuButton />}
    />
  );
}
export function ConnectionNotice({ state }: { state: Extract<ConsoleState, { status: 'error' }> }) {
  return (
    <Alert variant="destructive" role="alert" className="connection-notice">
      <AlertCircle aria-hidden="true" />
      <AlertTitle>Could not connect</AlertTitle>
      <AlertDescription className="text-sm">
        <p>{state.message} The connection will retry automatically.</p>
        <p>
          {state.lastSuccessfulRead
            ? <>Last read at <ReceiptTime value={state.lastSuccessfulRead} />. Content is hidden until a verified refresh succeeds.</>
            : 'No successful read yet. Current state is unknown.'}
        </p>
      </AlertDescription>
    </Alert>
  );
}
export function FileGlyph({ kind }: { kind: FileKind }) {
  const Icon = kind === 'skill' ? Code2 : kind === 'memory' ? Bookmark : FileText;
  return (
    <span className={`file-glyph file-glyph-${kind}`} aria-hidden="true">
      <Icon className="size-4" aria-hidden="true" />
    </span>
  );
}
export function fileTitle(file: BundleFile) {
  const parts = file.path.split('/');
  return file.kind === 'skill' && parts.at(-1) === 'SKILL.md' ? parts.at(-2)! : parts.at(-1)!;
}
/** Prefer directory boundaries while keeping the exact path copyable. */
export function PathText({ value }: { value: string }) {
  const parts = value.split('/');
  return parts.map((part, index) => (
    <Fragment key={index}>
      {part}
      {index < parts.length - 1 && (
        <>
          /<wbr />
        </>
      )}
    </Fragment>
  ));
}
export function KindBadge({ kind }: { kind: FileKind }) {
  return (
    <Badge variant="secondary" className="kind-badge">
      {kind === 'instruction' ? 'Instruction' : kind === 'skill' ? 'Skill' : 'Memory'}
    </Badge>
  );
}
