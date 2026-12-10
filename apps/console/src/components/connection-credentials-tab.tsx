import { Plus } from 'lucide-react';
import type { CredentialRecovery } from '../lib/credential-recovery';
import type { ConnectionsState } from '../server/integration-core';
import { ReceiptTime } from './receipt-time';
import { Button } from './ui/button';
import { Disclosure, DisclosureContent, DisclosureTrigger } from './ui/disclosure';
import { Input } from './ui/input';
import { Label } from './ui/label';

export type CredentialKind = 'content-read' | 'receipt-write';
export type SelectedConnection = NonNullable<ConnectionsState['selected']>['integration'];

export function CredentialRecoveryNotice({
  selected,
  recovery,
  busy,
  canManage,
  onCheckCreation,
  onRevokeOriginal,
  onCreateReplacement,
}: {
  selected: SelectedConnection;
  recovery: CredentialRecovery;
  busy: boolean;
  canManage: boolean;
  onCheckCreation: (trigger: HTMLElement) => void;
  onRevokeOriginal: (credentialId: string, trigger: HTMLElement) => void;
  onCreateReplacement: (credentialId: string, trigger: HTMLElement) => void;
}) {
  const recoveredOriginal = selected.credentials?.find(
    (item) => item.id === recovery.credentialId,
  );
  return (
    <div className="space-y-3 rounded border border-amber-500/50 p-3" role="status">
      <p>
        We couldn’t confirm this {recovery.kind === 'content-read' ? 'read' : 'receipt'}{' '}
        credential creation. Check its result before creating another credential. Previously issued
        secrets cannot be retrieved.
      </p>
      {recovery.credentialId ? (
        <>
          <p className="break-all">
            Original credential: {recovery.credentialId} ·{' '}
            {recoveredOriginal?.revokedAt ? 'Revocation confirmed' : 'Revocation not confirmed'}
          </p>
          {!recoveredOriginal?.revokedAt ? (
            <Button
              variant="destructive"
              disabled={busy || !canManage}
              onClick={(event) => onRevokeOriginal(recovery.credentialId!, event.currentTarget)}
            >
              Confirm revoke original credential
            </Button>
          ) : (
            <Button
              disabled={busy || !canManage || !selected.enabled}
              onClick={(event) => onCreateReplacement(recovery.credentialId!, event.currentTarget)}
            >
              Create replacement credential
            </Button>
          )}
        </>
      ) : (
        <Button
          disabled={busy || !canManage}
          onClick={(event) => onCheckCreation(event.currentTarget)}
        >
          Check creation result
        </Button>
      )}
      <p className="text-sm text-muted-foreground">
        {recovery.credentialId
          ? 'A replacement uses a new operation ID and is available only after the original revocation is confirmed.'
          : 'Checking reuses the original operation ID. It may confirm a credential whose secret is no longer available.'}
      </p>
    </div>
  );
}

function IssuedCredentials({
  kind,
  selected,
  canManage,
  busy,
  onRevokeCredential,
}: {
  kind: CredentialKind;
  selected: SelectedConnection;
  canManage: boolean;
  busy: boolean;
  onRevokeCredential: (credentialId: string, trigger: HTMLElement) => void;
}) {
  const items = (selected.credentials ?? []).filter((item) => item.kind === kind);
  return (
    <div
      className="connection-issued-credentials"
      aria-label={
        kind === 'content-read' ? 'Issued read credentials' : 'Issued receipt credentials'
      }
    >
      {!items.length && (
        <p className="connection-credential-empty">
          No {kind === 'content-read' ? 'read' : 'receipt'} credentials yet.
        </p>
      )}
      {items.map((item) => (
        <div
          key={item.id}
          className="connection-credential-row"
          data-revoked={Boolean(item.revokedAt)}
        >
          <div className="min-w-0">
            <p className="connection-credential-title">
              {item.kind === 'content-read' ? 'Read credential' : 'Receipt credential'} ·{' '}
              {item.revokedAt ? 'Revoked' : 'Active'}
            </p>
            <code>{item.id}</code>
            <span className="connection-credential-time">
              {item.revokedAt ? 'Revoked ' : 'Created '}
              <ReceiptTime value={item.revokedAt ?? item.createdAt} relative />
            </span>
          </div>
          {!item.revokedAt && (
            <Button
              variant="ghost"
              size="sm"
              className="connection-credential-revoke"
              aria-label={`Revoke ${item.kind === 'content-read' ? 'read' : 'receipt'} credential ${item.id}`}
              disabled={!canManage || busy}
              onClick={(event) => onRevokeCredential(item.id, event.currentTarget)}
            >
              Revoke
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

export function CredentialSection({
  kind,
  selected,
  canManage,
  busy,
  hasRecovery,
  className = '',
  onIssue,
  onRevokeCredential,
}: {
  kind: CredentialKind;
  selected: SelectedConnection;
  canManage: boolean;
  busy: boolean;
  hasRecovery: boolean;
  className?: string;
  onIssue: (kind: CredentialKind, trigger: HTMLElement) => void;
  onRevokeCredential: (credentialId: string, trigger: HTMLElement) => void;
}) {
  const read = kind === 'content-read';
  return (
    <section className={`connection-credential-section ${className}`}>
      <div className="connection-credential-heading">
        <div className="min-w-0">
          <h3>
            {read ? 'Read credentials' : 'Receipt credentials'}
            {!read && <span className="connection-optional">Optional</span>}
          </h3>
          <p>
            {read
              ? 'Your app’s SDK uses this to fetch published content.'
              : 'Lets your app report what it delivered. Keep it separate from read access.'}
          </p>
        </div>
        <Button
          variant={read ? 'default' : 'outline'}
          disabled={!canManage || busy || !selected.enabled || hasRecovery}
          onClick={(event) => onIssue(kind, event.currentTarget)}
        >
          <Plus aria-hidden="true" />{' '}
          {read ? 'Create read credential' : 'Create receipt credential'}
        </Button>
      </div>
      <IssuedCredentials
        kind={kind}
        selected={selected}
        canManage={canManage}
        busy={busy}
        onRevokeCredential={onRevokeCredential}
      />
    </section>
  );
}

export function ConnectionCredentialsTab({
  selected,
  bundleName,
  canManage,
  busy,
  recovery,
  credentialId,
  onCredentialIdChange,
  onIssue,
  onCheckCreation,
  onCreateReplacement,
  onRevokeCredential,
}: {
  selected: SelectedConnection;
  bundleName: string;
  canManage: boolean;
  busy: boolean;
  recovery?: CredentialRecovery;
  credentialId: string;
  onCredentialIdChange: (value: string) => void;
  onIssue: (kind: CredentialKind, trigger: HTMLElement) => void;
  onCheckCreation: (trigger: HTMLElement) => void;
  onCreateReplacement: (credentialId: string, trigger: HTMLElement) => void;
  onRevokeCredential: (credentialId: string, trigger: HTMLElement) => void;
}) {
  const trimmedId = credentialId.trim();
  const knownRevokedCredential = selected.credentials?.some(
    (item) => item.id === trimmedId && Boolean(item.revokedAt),
  );
  return (
    <>
      <h2 className="sr-only">App credentials</h2>
      <p className="connection-tab-intro" id="app-credentials">
        Credentials work only for {bundleName} on the{' '}
        <code className="connection-channel">{selected.channel}</code> channel. Each secret appears
        once; save it in your app’s secret manager.
      </p>
      {(busy || !selected.enabled || recovery) && (
        <p className="connection-tab-notice">
          {busy
            ? 'An operation is in progress.'
            : !selected.enabled
              ? 'This connection is revoked; new credentials cannot be issued.'
              : 'Resolve the pending credential creation before issuing another credential.'}
        </p>
      )}
      {recovery && (
        <CredentialRecoveryNotice
          selected={selected}
          recovery={recovery}
          busy={busy}
          canManage={canManage}
          onCheckCreation={onCheckCreation}
          onRevokeOriginal={onRevokeCredential}
          onCreateReplacement={onCreateReplacement}
        />
      )}
      <CredentialSection
        kind="content-read"
        className="workspace-panel"
        selected={selected}
        canManage={canManage}
        busy={busy}
        hasRecovery={Boolean(recovery)}
        onIssue={onIssue}
        onRevokeCredential={onRevokeCredential}
      />
      <CredentialSection
        kind="receipt-write"
        className="workspace-panel"
        selected={selected}
        canManage={canManage}
        busy={busy}
        hasRecovery={Boolean(recovery)}
        onIssue={onIssue}
        onRevokeCredential={onRevokeCredential}
      />
      <Disclosure className="connection-advanced">
        <DisclosureTrigger>Advanced credential actions</DisclosureTrigger>
        <DisclosureContent className="connection-advanced-content">
          <Label htmlFor="connection-credential-id">Revoke by credential ID</Label>
          <div className="flex flex-wrap gap-2">
            <Input
              id="connection-credential-id"
              className="min-w-0 flex-1 basis-52"
              value={credentialId}
              onChange={(event) => onCredentialIdChange(event.target.value)}
              placeholder="Credential ID, not its secret"
            />
            <Button
              variant="outline"
              disabled={!canManage || busy || !trimmedId || knownRevokedCredential}
              onClick={(event) => onRevokeCredential(credentialId, event.currentTarget)}
            >
              Revoke credential
            </Button>
          </div>
          {knownRevokedCredential && (
            <p className="text-sm text-muted-foreground">This credential is already revoked.</p>
          )}
        </DisclosureContent>
      </Disclosure>
    </>
  );
}
