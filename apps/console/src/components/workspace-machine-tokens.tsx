import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { History, KeyRound, MoreHorizontal, RotateCw, ShieldOff } from 'lucide-react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Field } from './ui/field';
import { NativeSelect } from './ui/native-select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Panel } from './panel';
import { PageTitle } from './shared';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { shortId } from '../lib/format';
import { CopyButton } from './copy-button';
import { ReceiptTime } from './receipt-time';
import { StatusBadge } from './status-badge';
import { runMachineTokenCommand } from '../server/machine-token-actions';
import type {
  MachineToken,
  MachineTokenCommand,
  MachineTokenEvent,
} from '../server/machine-token-core';
import { MACHINE_TOKEN_RIGHTS, type MachineTokenRight } from '../lib/machine-token-rights';

const RIGHT_LABELS: Record<MachineTokenRight, string> = {
  read: 'Read content',
  write: 'Write content',
  promote: 'Promote releases',
};
const RIGHT_SHORT_LABELS: Record<MachineTokenRight, string> = {
  read: 'Read',
  write: 'Write',
  promote: 'Promote',
};
/** What each right allows, as in the Rights table of the credentials reference. */
const RIGHT_HINTS: Record<MachineTokenRight, string> = {
  read: 'Resolve a channel and read the released content.',
  write: 'Add versions and import or edit tasks.',
  promote: 'Release versions to channels and change learning settings.',
};
const STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  revoked: 'Revoked',
  expired: 'Expired',
};
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
type Issued = { secret: string; token: MachineToken };

/**
 * Workspace admins issue, rotate and revoke machine tokens without a service restart. A read-only
 * console (`editsEnabled` false) lists tokens and their activity without those controls.
 */
export function WorkspaceMachineTokens({
  workspaceId,
  editsEnabled,
}: {
  workspaceId: string;
  editsEnabled: boolean;
}) {
  const [tokens, setTokens] = useState<MachineToken[]>();
  const [events, setEvents] = useState<MachineTokenEvent[]>([]);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [message, setMessage] = useState('');
  // A failed list read, kept apart from `message` so an action cannot erase it.
  const [loadError, setLoadError] = useState('');
  // A refused issue or revoke. The open dialog covers the page, so it is shown inside the dialog.
  const [dialogError, setDialogError] = useState('');
  const [pending, setPending] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [issued, setIssued] = useState<Issued>();
  const [revoking, setRevoking] = useState<MachineToken>();
  const issueTrigger = useRef<HTMLButtonElement>(null);
  const revokeTrigger = useRef<HTMLButtonElement | null>(null);
  const scope = useRef(workspaceId);
  scope.current = workspaceId;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (target: string) => {
    const value = await runMachineTokenCommand({ data: { kind: 'list', workspaceId: target } });
    if (!mounted.current || target !== scope.current) return;
    if (!value.ok) {
      if (value.denied) setHidden(true);
      else setLoadError(value.message);
      return;
    }
    setLoadError('');
    setTokens(value.items ?? []);
    setEvents(value.events ?? []);
  }, []);

  const load = useCallback(
    async (target: string) => {
      setLoadError('');
      try {
        await refresh(target);
      } catch {
        if (mounted.current && scope.current === target)
          setLoadError('Could not load machine tokens.');
      }
    },
    [refresh],
  );

  useEffect(() => {
    setTokens(undefined);
    setHidden(false);
    setIssued(undefined);
    setMessage('');
    setDialogError('');
    void load(workspaceId);
  }, [workspaceId, load]);

  async function run(command: MachineTokenCommand) {
    if (pending) return;
    const fail = failureTarget(command.kind) === 'dialog' ? setDialogError : setMessage;
    setPending(true);
    setMessage('');
    setDialogError('');
    try {
      let result: Awaited<ReturnType<typeof runMachineTokenCommand>>;
      try {
        result = await runMachineTokenCommand({ data: command });
      } catch {
        if (mounted.current && command.workspaceId === scope.current)
          fail('Could not confirm the token change. Refresh the token list before trying again.');
        return;
      }
      if (!mounted.current || command.workspaceId !== scope.current) return;
      if (!result.ok) {
        fail(result.message);
        return;
      }
      if (result.secret && result.token) setIssued({ secret: result.secret, token: result.token });
      if (command.kind === 'issue') setIssuing(false);
      if (command.kind === 'revoke') {
        setRevoking(undefined);
        setMessage(
          `Revoked ${result.token?.name ?? 'token'}. It stops working on its next request.`,
        );
      }
      // The change is confirmed and its dialog is closed, so a failed reload is a list error.
      await load(command.workspaceId);
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  const title = (actions?: ReactNode) => (
    <PageTitle
      title="Machine tokens"
      description="Credentials for applications and automation that call the API for this workspace."
      actions={actions}
    />
  );
  if (hidden)
    return (
      <div className="settings-page">
        {title()}
        <p role="alert" className="rounded-lg border p-4">
          Machine token management requires a workspace administrator.
        </p>
      </div>
    );
  return (
    <div className="machine-tokens settings-page">
      {title(
        editsEnabled ? (
          <Button
            ref={issueTrigger}
            disabled={pending}
            onClick={() => {
              setDialogError('');
              setIssuing(true);
            }}
          >
            <KeyRound aria-hidden="true" /> Issue token
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">
            Token changes are disabled for this console.
          </p>
        ),
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {tokens && loadError && (
        <TokenListStatus
          error={loadError}
          onRetry={() => void load(workspaceId)}
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm"
        />
      )}
      {issued && <IssuedSecret issued={issued} onDone={() => setIssued(undefined)} />}
      <Panel
        title={
          <>
            Issued tokens
            {tokens && <span className="settings-count">{tokens.length}</span>}
          </>
        }
        description="Rotate or revoke a token without restarting the service. Each secret is shown once."
        flush
      >
        {!tokens ? (
          <TokenListStatus error={loadError} onRetry={() => void load(workspaceId)} />
        ) : tokens.length === 0 ? (
          <div className="settings-empty">
            <KeyRound aria-hidden="true" />
            <p>No machine tokens yet.</p>
          </div>
        ) : (
          <MachineTokenTable
            tokens={tokens}
            editsEnabled={editsEnabled}
            pending={pending}
            onRotate={(token) =>
              void run({ kind: 'rotate', workspaceId, id: token.id, overlapSeconds: 3600 })
            }
            onRevoke={(token, trigger) => {
              revokeTrigger.current = trigger;
              setDialogError('');
              setRevoking(token);
            }}
          />
        )}
      </Panel>
      {events.length > 0 && (
        <Panel
          title="Token activity"
          description="Who issued, rotated or revoked each token, newest first."
          flush
        >
          <ul className="settings-list">
            {events.slice(0, showAllEvents ? 50 : 5).map((event, index) => (
              <li key={`${event.tokenId}-${event.createdAt}-${index}`}>
                <div className="settings-list-main">
                  <History aria-hidden="true" className="text-muted-foreground" />
                  <p className="min-w-0">
                    <strong className="font-medium">{event.tokenName}</strong>{' '}
                    {event.action} by{' '}
                    <code className="text-xs" title={event.actorPrincipal}>
                      {actorLabel(event.actorPrincipal)}
                    </code>
                    {event.reason && (
                      <span className="block text-muted-foreground">{event.reason}</span>
                    )}
                  </p>
                </div>
                <span className="settings-list-meta">
                  <ReceiptTime value={event.createdAt} relative />
                </span>
              </li>
            ))}
          </ul>
          {events.length > 5 && (
            <div className="settings-list-more">
              <Button variant="ghost" size="sm" onClick={() => setShowAllEvents((all) => !all)}>
                {showAllEvents ? 'Show recent only' : `Show all ${Math.min(events.length, 50)} events`}
              </Button>
            </div>
          )}
        </Panel>
      )}
      <Dialog open={issuing && editsEnabled} onOpenChange={(open) => !pending && setIssuing(open)}>
        <DialogContent returnFocusRef={issueTrigger}>
          <IssueTokenForm
            pending={pending}
            error={dialogError}
            onCancel={() => setIssuing(false)}
            onSubmit={(values) => void run({ kind: 'issue', workspaceId, ...values })}
          />
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(revoking) && editsEnabled}
        onOpenChange={(open) => !pending && !open && setRevoking(undefined)}
      >
        <DialogContent returnFocusRef={revokeTrigger}>
          <RevokeTokenForm
            token={revoking}
            pending={pending}
            error={dialogError}
            onCancel={() => setRevoking(undefined)}
            onSubmit={(reason) => {
              if (revoking) void run({ kind: 'revoke', workspaceId, id: revoking.id, reason });
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The issued tokens. Rotate and revoke appear on active rows only when the console allows edits. */
export function MachineTokenTable({
  tokens,
  editsEnabled,
  pending,
  onRotate,
  onRevoke,
}: {
  tokens: MachineToken[];
  editsEnabled: boolean;
  pending: boolean;
  onRotate: (token: MachineToken) => void;
  /** Asks for a revocation reason; focus returns to the row's action trigger. */
  onRevoke: (token: MachineToken, trigger: HTMLButtonElement | null) => void;
}) {
  const actionTriggers = useRef(new Map<string, HTMLButtonElement>());
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Token</TableHead>
          <TableHead>Rights</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Expires</TableHead>
          <TableHead>Last used</TableHead>
          {editsEnabled && (
            <TableHead className="text-right">
              <span className="sr-only">Actions</span>
            </TableHead>
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {tokens.map((token) => (
          <TableRow key={token.id}>
            <TableCell>
              <div className="token-identity">
                <span className="font-medium break-all">{token.name}</span>
                <code title={`Principal ${token.principalId}`}>{token.secretPrefix}…</code>
              </div>
            </TableCell>
            <TableCell>
              <div className="flex flex-wrap gap-1">
                {token.rights.map((right) => (
                  <StatusBadge
                    key={right}
                    title={RIGHT_LABELS[right as MachineTokenRight] ?? right}
                  >
                    {RIGHT_SHORT_LABELS[right as MachineTokenRight] ?? right}
                  </StatusBadge>
                ))}
              </div>
            </TableCell>
            <TableCell>
              <StatusBadge
                tone={
                  token.status === 'active'
                    ? 'success'
                    : token.status === 'revoked'
                      ? 'danger'
                      : 'warning'
                }
              >
                {STATUS_LABELS[token.status] ?? token.status}
              </StatusBadge>
            </TableCell>
            <TableCell className="whitespace-nowrap">
              <ReceiptTime value={token.expiresAt} relative />
            </TableCell>
            <TableCell className="whitespace-nowrap">
              {token.lastUsedAt ? <ReceiptTime value={token.lastUsedAt} relative /> : 'Never'}
            </TableCell>
            {editsEnabled && (
              <TableCell className="text-right">
                {token.status === 'active' && (
                  <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        disabled={pending}
                        aria-label={`Actions for ${token.name}`}
                        ref={(node) => {
                          if (node) actionTriggers.current.set(token.id, node);
                          else actionTriggers.current.delete(token.id);
                        }}
                      >
                        <MoreHorizontal aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuLabel className="break-words">{token.name}</DropdownMenuLabel>
                      <DropdownMenuItem
                        aria-label={`Rotate ${token.name}`}
                        onSelect={() => onRotate(token)}
                      >
                        <RotateCw aria-hidden="true" /> Rotate
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        aria-label={`Revoke ${token.name}`}
                        onSelect={() =>
                          onRevoke(token, actionTriggers.current.get(token.id) ?? null)
                        }
                      >
                        <ShieldOff aria-hidden="true" /> Revoke…
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </TableCell>
            )}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** Issue and revoke run from a dialog that covers the page; rotate runs from the row menu. */
export function failureTarget(kind: MachineTokenCommand['kind']): 'dialog' | 'page' {
  return kind === 'issue' || kind === 'revoke' ? 'dialog' : 'page';
}

/** The token list while it has no rows to show: progress, or the failure with a way to retry. */
export function TokenListStatus({
  error,
  onRetry,
  className = 'settings-empty',
}: {
  error: string;
  onRetry: () => void;
  className?: string;
}) {
  if (!error)
    return (
      <p role="status" className={className}>
        Loading machine tokens…
      </p>
    );
  return (
    <div role="alert" className={className}>
      <p>{error}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function DialogError({ message }: { message: string }) {
  return message ? (
    <p role="alert" className="text-sm text-destructive">
      {message}
    </p>
  ) : null;
}

type IssueValues = {
  name: string;
  rights: MachineTokenRight[];
  expiresInDays: number;
  reason?: string;
};

/** Mounted with the Issue dialog, so each opening starts from the default values. */
export function IssueTokenForm({
  pending,
  error,
  onSubmit,
  onCancel,
}: {
  pending: boolean;
  error: string;
  onSubmit: (values: IssueValues) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState('delivery-client');
  const [rights, setRights] = useState<MachineTokenRight[]>(['read']);
  const [days, setDays] = useState('90');
  const [reason, setReason] = useState('');
  const validIssue =
    NAME.test(name) && rights.length > 0 && Number(days) >= 1 && Number(days) <= 365;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!validIssue) return;
        onSubmit({ name, rights, expiresInDays: Number(days), reason: reason || undefined });
      }}
      className="space-y-4"
    >
      <DialogHeader>
        <DialogTitle>Issue machine token</DialogTitle>
        <DialogDescription>
          The token acts as <code>machine:{NAME.test(name) ? name : '…'}</code>. Rotating it later
          keeps that principal.
        </DialogDescription>
      </DialogHeader>
      <Field
        label="Name"
        htmlFor="token-name"
        hint="Lowercase letters, digits, dot, dash or underscore."
      >
        <Input
          id="token-name"
          value={name}
          aria-invalid={!NAME.test(name)}
          aria-describedby="token-name-hint"
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <fieldset className="grid gap-2">
        <legend className="form-field-label mb-1.5">Rights</legend>
        {MACHINE_TOKEN_RIGHTS.map((right) => (
          <div key={right} className="flex items-start gap-2">
            <input
              id={`token-right-${right}`}
              type="checkbox"
              className="mt-0.5"
              aria-describedby={`token-right-${right}-hint`}
              checked={rights.includes(right)}
              onChange={(event) =>
                setRights((current) =>
                  event.target.checked
                    ? [...current, right]
                    : current.filter((value) => value !== right),
                )
              }
            />
            <div className="grid gap-0.5">
              <label htmlFor={`token-right-${right}`} className="text-sm font-medium">
                {RIGHT_LABELS[right]}
              </label>
              <p id={`token-right-${right}-hint`} className="text-xs text-muted-foreground">
                {RIGHT_HINTS[right]}
              </p>
            </div>
          </div>
        ))}
      </fieldset>
      <Field label="Expires after" htmlFor="token-expiry">
        <NativeSelect
          id="token-expiry"
          value={days}
          onChange={(event) => setDays(event.target.value)}
        >
          {['7', '30', '90', '180', '365'].map((value) => (
            <option key={value} value={value}>
              {value} days
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Reason (optional)" htmlFor="token-reason" hint="Recorded in the audit trail.">
        <Input
          id="token-reason"
          value={reason}
          maxLength={1024}
          aria-describedby="token-reason-hint"
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
      <DialogError message={error} />
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={pending || !validIssue}>
          Issue token
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Mounted with the Revoke dialog, so each opening starts with an empty reason. */
export function RevokeTokenForm({
  token,
  pending,
  error,
  onSubmit,
  onCancel,
}: {
  token?: MachineToken;
  pending: boolean;
  error: string;
  onSubmit: (reason: string) => void;
  onCancel: () => void;
}) {
  const [revokeReason, setRevokeReason] = useState('');
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (revokeReason.trim()) onSubmit(revokeReason);
      }}
      className="space-y-4"
    >
      <DialogHeader>
        <DialogTitle>Revoke {token?.name}</DialogTitle>
        <DialogDescription>This token will no longer authenticate requests.</DialogDescription>
      </DialogHeader>
      <Field label="Reason" htmlFor="revoke-reason">
        <Input
          id="revoke-reason"
          value={revokeReason}
          maxLength={1024}
          required
          onChange={(event) => setRevokeReason(event.target.value)}
        />
      </Field>
      <DialogError message={error} />
      <DialogFooter>
        <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={pending || !revokeReason.trim()}>
          Revoke token
        </Button>
      </DialogFooter>
    </form>
  );
}

/** A principal such as user:<uuid> with the ID shortened; the full value is in its title. */
function actorLabel(principal: string) {
  const split = principal.indexOf(':');
  return split < 0 ? principal : `${principal.slice(0, split)}:${shortId(principal.slice(split + 1))}`;
}

/** Shown once after issue or rotation. The secret never reaches a URL or local storage. */
function IssuedSecret({ issued, onDone }: { issued: Issued; onDone: () => void }) {
  return (
    <div
      role="region"
      aria-label="New token secret"
      className="grid gap-3 rounded-[10px] border bg-card p-5 shadow-xs"
    >
      <p className="text-sm font-medium">
        Copy the secret for <code>{issued.token.name}</code> now. It is not shown again.
      </p>
      <div className="secret-field">
        <KeyRound aria-hidden="true" />
        <code className="mr-auto min-w-0 break-all text-xs">{issued.secret}</code>
        <CopyButton value={issued.secret} label="Copy secret" />
      </div>
      <div className="flex justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}
