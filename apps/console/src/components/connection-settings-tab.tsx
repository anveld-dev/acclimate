import type { SelectedConnection } from './connection-credentials-tab';
import { CopyButton } from './copy-button';
import { Button } from './ui/button';

export function ConnectionSettingsTab({
  workspaceId,
  workspaceName,
  selected,
  canManage,
  busy,
  onRevokeConnection,
}: {
  workspaceId: string;
  workspaceName: string;
  selected: SelectedConnection;
  canManage: boolean;
  busy: boolean;
  onRevokeConnection: (trigger: HTMLElement) => void;
}) {
  return (
    <>
      <section className="workspace-panel connection-settings-section">
        <h3>Identifiers</h3>
        <p>Use these IDs in SDK configuration and support requests.</p>
        <dl className="connection-identities">
          <div>
            <dt>Workspace</dt>
            <dd>{workspaceName}</dd>
          </div>
          <div>
            <dt>Workspace ID</dt>
            <dd>
              <code>{workspaceId}</code>
              <CopyButton value={workspaceId} label="Copy workspace ID" iconOnly />
            </dd>
          </div>
          <div>
            <dt>Bundle ID</dt>
            <dd>
              <code>{selected.bundleId}</code>
              <CopyButton value={selected.bundleId} label="Copy bundle ID" iconOnly />
            </dd>
          </div>
          <div>
            <dt>Connection ID</dt>
            <dd>
              <code>{selected.id}</code>
              <CopyButton value={selected.id} label="Copy connection ID" iconOnly />
            </dd>
          </div>
        </dl>
      </section>
      <section className="workspace-panel connection-settings-section connection-danger-zone">
        <div>
          <h3>Revoke this connection</h3>
          <p>
            {selected.enabled
              ? 'Block all credentials for this app. This cannot recall cached files or stop prepared sessions.'
              : 'This connection is revoked. Its credentials no longer have access.'}
          </p>
        </div>
        <Button
          variant="destructive"
          disabled={!canManage || busy || !selected.enabled}
          onClick={(event) => onRevokeConnection(event.currentTarget)}
        >
          Revoke connection
        </Button>
      </section>
    </>
  );
}
