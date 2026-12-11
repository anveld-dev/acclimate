import { useRef } from 'react';
import { MailOpen, MoreHorizontal } from 'lucide-react';
import type { Invitation, InvitationCommand } from '../server/invitation-core';
import { Panel } from './panel';
import { ReceiptTime } from './receipt-time';
import { StatusBadge } from './status-badge';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';

export function WorkspaceInvitationsPanel({
  workspaceId,
  invitations,
  mailAvailable,
  invitationError,
  editsEnabled,
  pending,
  roleName,
  onInvite,
  onRevoke,
}: {
  workspaceId: string;
  invitations: Invitation[];
  mailAvailable: boolean | undefined;
  invitationError: string;
  /** False on a read-only console: the list stays, without resend and revoke. */
  editsEnabled: boolean;
  pending: boolean;
  roleName: (role: string | null) => string;
  onInvite: (command: InvitationCommand) => void;
  /** Asks to confirm revoking; focus returns to the row's action trigger. */
  onRevoke: (invitation: Invitation, trigger: HTMLElement | null) => void;
}) {
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  return (
    <>
      {invitationError && <p role="alert">{invitationError}</p>}
      <Panel
        title={
          <>
            Pending invitations
            {mailAvailable !== undefined && !invitationError && (
              <span className="settings-count">{invitations.length}</span>
            )}
          </>
        }
        description="People invited by email who have not joined yet."
        flush
      >
        {mailAvailable !== undefined && !invitationError && invitations.length === 0 && (
          <div className="settings-empty">
            <MailOpen aria-hidden="true" />
            <p>No pending invitations.</p>
          </div>
        )}
        {invitations.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Email</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Delivery</TableHead>
                {editsEnabled && (
                  <TableHead>
                    <span className="sr-only">Invitation actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {invitations.map((invitation) => (
                <TableRow key={invitation.id} className="workspace-invitation-row">
                  <TableCell className="break-all">
                    <span className="members-cell-label">Email</span>
                    {invitation.email}
                  </TableCell>
                  <TableCell>
                    <span className="members-cell-label">Role</span>
                    {roleName(invitation.role)}
                  </TableCell>
                  <TableCell>
                    <span className="members-cell-label">Delivery</span>
                    <div className="grid min-w-max justify-items-start gap-1">
                      {Date.parse(invitation.expiresAt) <= Date.now() ? (
                        <StatusBadge tone="warning">Expired</StatusBadge>
                      ) : (
                        <StatusBadge
                          tone={
                            invitation.deliveryStatus === 'sent'
                              ? 'success'
                              : invitation.deliveryStatus === 'failed'
                                ? 'danger'
                                : 'info'
                          }
                        >
                          {
                            {
                              queued: 'Queued',
                              sending: 'Sending…',
                              sent: 'Sent',
                              failed: 'Could not send',
                            }[invitation.deliveryStatus]
                          }
                        </StatusBadge>
                      )}
                      <span className="text-xs whitespace-nowrap text-muted-foreground">
                        Expires <ReceiptTime value={invitation.expiresAt} relative />
                      </span>
                    </div>
                  </TableCell>
                  {editsEnabled && (
                    <TableCell className="text-right">
                      <span className="members-cell-label">Actions</span>
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            disabled={pending}
                            ref={(node) => {
                              if (node) triggers.current.set(invitation.id, node);
                              else triggers.current.delete(invitation.id);
                            }}
                            aria-label={`Invitation actions for ${invitation.email}`}
                          >
                            <MoreHorizontal aria-hidden="true" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            disabled={
                              !mailAvailable ||
                              pending ||
                              invitation.deliveryStatus === 'sending' ||
                              // A queued invitation can be resent once it has expired.
                              (invitation.deliveryStatus === 'queued' &&
                                Date.parse(invitation.expiresAt) > Date.now())
                            }
                            onSelect={() =>
                              onInvite({ kind: 'resend', workspaceId, id: invitation.id })
                            }
                          >
                            Resend invitation
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="text-destructive"
                            disabled={pending}
                            onSelect={() =>
                              onRevoke(invitation, triggers.current.get(invitation.id) ?? null)
                            }
                          >
                            Revoke invitation
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
    </>
  );
}
