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
  pending,
  roleName,
  onInvite,
}: {
  workspaceId: string;
  invitations: Invitation[];
  mailAvailable: boolean | undefined;
  invitationError: string;
  pending: boolean;
  roleName: (role: string | null) => string;
  onInvite: (command: InvitationCommand) => void;
}) {
  return (
    <>
      {invitationError && <p role="alert">{invitationError}</p>}
      <Panel
        className="members-invitations"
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
                <TableHead>
                  <span className="sr-only">Invitation actions</span>
                </TableHead>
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
                  <TableCell className="text-right">
                    <span className="members-cell-label">Actions</span>
                    <DropdownMenu modal={false}>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={pending}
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
                            ['queued', 'sending'].includes(invitation.deliveryStatus)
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
                            onInvite({ kind: 'revoke', workspaceId, id: invitation.id })
                          }
                        >
                          Revoke invitation
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
    </>
  );
}
