import type { ReactNode, RefObject } from 'react';
import type { CompatibilityTarget } from '@anveld/acclimate-sdk';
import type { PendingOperation } from '../lib/pending-operation';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';

export type RestoreTarget = {
  sourceRevision: string;
  versionId: string;
  reviewedRevision: string;
};

export function RestoreReleaseDialog({
  target,
  submitting,
  operation,
  staleReview,
  reason,
  error,
  canEdit,
  channel,
  bundleName,
  bundleId,
  compatibilityTarget,
  returnFocusRef,
  recovery,
  onClose,
  onReasonChange,
  onRestore,
  onReviewCurrentRelease,
}: {
  target: RestoreTarget | null;
  submitting: boolean;
  operation: PendingOperation | null;
  staleReview: string;
  reason: string;
  error: string;
  canEdit: boolean;
  channel: string;
  bundleName?: string;
  bundleId: string;
  compatibilityTarget: CompatibilityTarget;
  returnFocusRef: RefObject<HTMLElement | null>;
  recovery: ReactNode;
  onClose: () => void;
  onReasonChange: (value: string) => void;
  onRestore: () => void;
  onReviewCurrentRelease: () => void;
}) {
  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogContent
        size="decision"
        returnFocusRef={returnFocusRef}
        className="max-h-[90dvh] overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>Restore revision {target?.sourceRevision}?</DialogTitle>
          <DialogDescription>
            Replace the current {channel} release (revision {target?.reviewedRevision}) with this
            content version. This creates a new manual revision and retains the existing history.
          </DialogDescription>
        </DialogHeader>
        <dl className="release-restore-summary">
          <div>
            <dt>Bundle</dt>
            <dd>{bundleName || bundleId}</dd>
          </div>
          <div>
            <dt>Channel</dt>
            <dd>{channel}</dd>
          </div>
          <div>
            <dt>Current revision</dt>
            <dd>{target?.reviewedRevision}</dd>
          </div>
          <div>
            <dt>Restore content from</dt>
            <dd>Revision {target?.sourceRevision}</dd>
          </div>
        </dl>
        <Disclosure className="text-sm text-muted-foreground">
          <DisclosureTrigger className="cursor-pointer">Selected version details</DisclosureTrigger>
          <DisclosureContent>
            <p className="break-all">Version: {target?.versionId}</p>
            <p>Compatibility target: {compatibilityTarget}</p>
          </DisclosureContent>
        </Disclosure>
        {recovery}
        <div className="space-y-2">
          <Label htmlFor="restore-reason" className="text-sm">
            Reason for restoring
          </Label>
          <Textarea
            disabled={submitting || Boolean(staleReview) || Boolean(operation)}
            id="restore-reason"
            value={reason}
            maxLength={1000}
            onChange={(event) => onReasonChange(event.target.value)}
            placeholder="Explain why this version is being restored"
            className="text-sm"
          />
        </div>
        {(error || staleReview) && (
          <p role="alert" className="text-sm text-destructive">
            {error || staleReview}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            {operation ? 'Close dialog' : 'Cancel'}
          </Button>
          {staleReview ? (
            <Button disabled={submitting} onClick={onReviewCurrentRelease}>
              {submitting ? 'Loading current release…' : 'Review current release'}
            </Button>
          ) : (
            <Button
              disabled={!canEdit || !reason.trim() || submitting || Boolean(operation)}
              onClick={onRestore}
            >
              {submitting ? 'Restoring…' : 'Restore version'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
