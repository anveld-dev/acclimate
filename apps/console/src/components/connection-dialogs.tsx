import { useState, type RefObject } from 'react';
import type { CredentialRecovery } from '../lib/credential-recovery';
import type { ConnectionsState } from '../server/integration-core';
import type { SelectedConnection } from './connection-credentials-tab';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { NativeSelect } from './ui/native-select';

export function ConnectionDialogs({
  creating,
  confirm,
  workspaceId,
  bundles,
  selected,
  initialBundleId,
  initialChannel,
  credentialId,
  recovery,
  busy,
  canManage,
  error,
  createTriggerRef,
  revokeTriggerRef,
  bundleName,
  onCreatingChange,
  onConfirmChange,
  onCreate,
  onRevoke,
}: {
  creating: boolean;
  confirm: 'integration' | 'credential' | null;
  workspaceId: string;
  bundles: ConnectionsState['bundles'];
  selected?: SelectedConnection;
  initialBundleId?: string;
  initialChannel?: string;
  credentialId: string;
  recovery?: CredentialRecovery;
  busy: boolean;
  canManage: boolean;
  error: string;
  createTriggerRef: RefObject<HTMLElement | null>;
  revokeTriggerRef: RefObject<HTMLElement | null>;
  bundleName: (id: string) => string;
  onCreatingChange: (open: boolean) => void;
  onConfirmChange: (next: 'integration' | 'credential' | null) => void;
  onCreate: (input: { displayName: string; bundleId: string; channel: string }) => Promise<boolean>;
  onRevoke: (kind: 'integration' | 'credential', credentialId: string) => void;
}) {
  const [name, setName] = useState('');
  const [bundleId, setBundle] = useState(initialBundleId ?? (bundles[0]?.id ?? ''));
  const bundle = bundles.find((item) => item.id === bundleId);
  const [channel, setChannel] = useState(initialChannel ?? (bundle?.channels[0]?.name ?? ''));

  const revokeCredentialId = credentialId.trim();
  const knownRevokedCredential = selected?.credentials?.some(
    (item) => item.id === revokeCredentialId && Boolean(item.revokedAt),
  );
  const revokeCredentialKind =
    selected?.credentials?.find((item) => item.id === revokeCredentialId)?.kind ??
    (recovery?.credentialId === revokeCredentialId ? recovery.kind : undefined);

  return (
    <>
      <Dialog
        open={creating}
        onOpenChange={(open) => {
          if (!busy) onCreatingChange(open);
        }}
      >
        <DialogContent size="decision" returnFocusRef={createTriggerRef}>
          <DialogHeader>
            <DialogTitle>New connection</DialogTitle>
            <DialogDescription>
              Name the app and choose the bundle and channel it can use. Next, create its
              credentials and add them to your app.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="connection-name">Display name</Label>
            <Input
              id="connection-name"
              placeholder="e.g. Support assistant"
              disabled={busy}
              maxLength={120}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="connection-bundle">Bundle</Label>
            <NativeSelect
              id="connection-bundle"
              disabled={busy}
              value={bundleId}
              onChange={(event) => {
                const id = event.target.value;
                setBundle(id);
                setChannel(bundles.find((item) => item.id === id)?.channels[0]?.name ?? '');
              }}
            >
              {bundles.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.id}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-2">
            <Label htmlFor="connection-channel">Channel</Label>
            <NativeSelect
              id="connection-channel"
              disabled={busy}
              value={channel}
              onChange={(event) => setChannel(event.target.value)}
            >
              {bundle?.channels.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                </option>
              ))}
            </NativeSelect>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => onCreatingChange(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                !canManage ||
                busy ||
                !name.trim() ||
                !bundle?.channels.some((item) => item.name === channel)
              }
              onClick={async () => {
                if (await onCreate({ displayName: name, bundleId, channel })) setName('');
              }}
            >
              {busy ? 'Creating…' : 'Create connection'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !busy) onConfirmChange(null);
        }}
      >
        <DialogContent size="decision" returnFocusRef={revokeTriggerRef}>
          <DialogHeader>
            <DialogTitle>
              Revoke {confirm === 'integration' ? 'connection' : 'credential'}?
            </DialogTitle>
            <DialogDescription>
              This blocks future service access. It cannot remove application caches or stop an
              existing prepared session.
            </DialogDescription>
          </DialogHeader>
          {selected && (
            <dl className="space-y-2 rounded-md border p-3 text-sm">
              <div>
                <dt className="text-muted-foreground">App connection</dt>
                <dd className="break-words font-medium">{selected.displayName}</dd>
                <dd className="break-all font-mono text-xs">{selected.id}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Workspace</dt>
                <dd className="break-all">{workspaceId}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Bundle / channel</dt>
                <dd className="break-words">
                  {bundleName(selected.bundleId)} / {selected.channel}
                </dd>
                <dd className="break-all font-mono text-xs">{selected.bundleId}</dd>
              </div>
              {confirm === 'credential' && (
                <div>
                  <dt className="text-muted-foreground">Credential to revoke</dt>
                  <dd className="break-all font-mono text-xs">{revokeCredentialId}</dd>
                  <dd>
                    {revokeCredentialKind === 'content-read'
                      ? 'Read credential (content-read)'
                      : revokeCredentialKind === 'receipt-write'
                        ? 'Receipt credential (receipt-write)'
                        : 'Credential kind is unavailable for this ID.'}
                  </dd>
                </div>
              )}
            </dl>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => onConfirmChange(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={
                busy ||
                !selected ||
                !canManage ||
                (confirm === 'credential' && knownRevokedCredential)
              }
              onClick={() => {
                if (confirm) onRevoke(confirm, revokeCredentialId);
              }}
            >
              {busy ? 'Revoking…' : 'Revoke'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
