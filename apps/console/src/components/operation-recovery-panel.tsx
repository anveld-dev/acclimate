import type { ReactNode } from 'react';
import type { PendingOperation } from '../lib/pending-operation';
import { CopyButton } from './copy-button';
import { SyntaxCode } from './syntax-code';
import { Button } from './ui/button';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';

/** Shared recovery banner and disclosure for unconfirmed durable browser mutations. */
export function OperationRecoveryPanel({
  operation,
  busy,
  canRetry,
  sectionAriaLabel,
  sectionRole,
  heading,
  headingRole,
  headingClassName = 'font-semibold',
  lead,
  leadClassName,
  summary,
  disclosureTitle,
  disclosureClassName = 'space-y-3',
  disclosureTriggerClassName,
  operationNote,
  operationNoteClassName = 'break-all text-sm',
  copyOperationIdLabel,
  retryLabel,
  retryNote,
  retryBeforeCode = false,
  codeAriaLabel,
  codeClassName,
  codeTabIndex,
  copyCodeLabel,
  closeLabel,
  closeNote,
  forgetNote,
  forgetBeforeClose = false,
  noteClassName = 'text-sm text-muted-foreground',
  onCheckResult,
  onRetry,
  onClose,
  onForget,
}: {
  operation: PendingOperation;
  busy: boolean;
  canRetry: boolean;
  sectionAriaLabel?: string;
  sectionRole?: 'status';
  heading: string;
  headingRole?: 'status';
  headingClassName?: string;
  lead: string;
  leadClassName?: string;
  summary?: ReactNode;
  disclosureTitle: string;
  disclosureClassName?: string;
  disclosureTriggerClassName?: string;
  operationNote: string;
  operationNoteClassName?: string;
  copyOperationIdLabel?: string;
  retryLabel: string;
  retryNote: string;
  retryBeforeCode?: boolean;
  codeAriaLabel: string;
  codeClassName: string;
  codeTabIndex?: number;
  copyCodeLabel?: string;
  closeLabel: string;
  closeNote: string;
  forgetNote: string;
  forgetBeforeClose?: boolean;
  noteClassName?: string;
  onCheckResult: () => void;
  onRetry: () => void;
  onClose: () => void;
  onForget: () => void;
}) {
  const retryButton = (
    <Button variant="outline" disabled={busy || !canRetry} onClick={onRetry}>
      {retryLabel}
    </Button>
  );
  const codeBlock = operation.body && (
    <SyntaxCode
      code={operation.body}
      language="json"
      tabIndex={codeTabIndex}
      aria-label={codeAriaLabel}
      className={codeClassName}
    />
  );
  const closeSection = (
    <>
      <p className={noteClassName}>{closeNote}</p>
      <Button variant="outline" disabled={busy} onClick={onClose}>
        {closeLabel}
      </Button>
    </>
  );
  const forgetSection = operation.body && (
    <>
      <p className={noteClassName}>{forgetNote}</p>
      <Button variant="outline" disabled={busy} onClick={onForget}>
        Forget submitted text
      </Button>
    </>
  );

  return (
    <section
      role={sectionRole}
      aria-label={sectionAriaLabel}
      className="space-y-3 rounded-md border border-amber-500/50 bg-amber-500/5 p-4"
    >
      <h2 className={headingClassName} role={headingRole}>
        {heading}
      </h2>
      <p className={leadClassName}>{lead}</p>
      {summary}
      <Button disabled={busy} onClick={onCheckResult}>
        Check result
      </Button>
      <Disclosure className={disclosureClassName}>
        <DisclosureTrigger className={disclosureTriggerClassName}>{disclosureTitle}</DisclosureTrigger>
        <DisclosureContent className="space-y-3">
          <div className={disclosureClassName === 'text-sm' ? 'mt-3 space-y-3' : 'space-y-3'}>
            <p className={operationNoteClassName}>{operationNote}</p>
            {copyOperationIdLabel && (
              <CopyButton value={operation.key} label={copyOperationIdLabel} />
            )}
            {operation.body ? (
              retryBeforeCode ? (
                <>
                  <p>{retryNote}</p>
                  {retryButton}
                  {codeBlock}
                  {copyCodeLabel && <CopyButton value={operation.body} label={copyCodeLabel} />}
                </>
              ) : (
                <>
                  {codeBlock}
                  {retryButton}
                  <p className={noteClassName}>{retryNote}</p>
                </>
              )
            ) : (
              <p>
                Submitted text is unavailable. Exact retry is unavailable; check the result or close
                this operation.
              </p>
            )}
            {forgetBeforeClose ? (
              <>
                {forgetSection}
                {closeSection}
              </>
            ) : (
              <>
                {closeSection}
                {forgetSection}
              </>
            )}
          </div>
        </DisclosureContent>
      </Disclosure>
    </section>
  );
}
