import { ListToolbar } from './list-toolbar';
import { StatusBadge } from './status-badge';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { ChevronDown, MoreHorizontal, UserRoundPlus, ShieldCheck } from 'lucide-react';
import { PageTitle } from './shared';
import { isUuid } from '../lib/identifiers';
import { shortId } from '../lib/format';
import { WorkspaceInvitationsPanel } from './workspace-invitations-panel';

import { Panel } from './panel';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { Button } from './ui/button';
import { DirectorySearch } from './ui/directory-search';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { NativeSelect } from './ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';
import {
  readWorkspaceAccess,
  readWorkspaceMembers,
  runAccessCommand,
} from '../server/access-actions';
import type { AccessCommand, AccessState, VerifiedUser } from '../server/access-core';
import { runInvitationCommand } from '../server/invitation-actions';
import type { Invitation, InvitationCommand } from '../server/invitation-core';
import { useBackgroundRefresh } from './use-background-refresh';

const ACCESS_UPDATED = 'Workspace access updated.';
const INVITATION_QUEUED = 'Invitation queued.';
const ROLES = [
  { value: 'viewer', label: 'Viewer', description: 'Read content' },
  { value: 'editor', label: 'Editor', description: 'Read and change content' },
  { value: 'admin', label: 'Administrator', description: 'Manage content and members' },
] as const;
type Role = (typeof ROLES)[number]['value'];
type RoleChangeReason = 'self' | 'administrator';

/**
 * Why a role change needs confirmation before it applies: it changes your own role, or it lowers
 * an administrator. Promotions and changes between viewer and editor apply on one click.
 */
export function roleChangeConfirmation(
  member: { id: string; role: string | null },
  role: string,
  identityId: string,
): RoleChangeReason | null {
  if (role === member.role) return null;
  if (member.id === identityId) return 'self';
  if (member.role === 'admin') return 'administrator';
  return null;
}

/** The confirmation's title and consequence for a role change that needs one. */
export function roleChangeCopy(
  reason: RoleChangeReason,
  member: { role: string | null },
  name: string,
  role: string,
) {
  const losesManagement = member.role === 'admin' && role !== 'admin';
  const target = roleName(role);
  if (reason === 'self')
    return {
      title: 'Change your own role?',
      description: losesManagement
        ? `You will become ${target} and can no longer manage members of this workspace. Another administrator must restore your access.`
        : `You will become ${target} in this workspace.`,
    };
  return {
    title: 'Change administrator role?',
    description: losesManagement
      ? `${name} will become ${target} and can no longer manage members of this workspace.`
      : `${name} will become ${target}.`,
  };
}

export function WorkspaceMembers({
  workspaceId,
  initial,
}: {
  workspaceId: string;
  initial: AccessState;
}) {
  const router = useRouter();
  const [access, setAccess] = useState(initial);
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [adding, setAdding] = useState(false);
  const [email, setEmail] = useState('');
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [mailAvailable, setMailAvailable] = useState<boolean>();
  const [invitationError, setInvitationError] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const identityTrigger = useRef<HTMLButtonElement>(null);
  const [identityMember, setIdentityMember] = useState<VerifiedUser>();
  const [removing, setRemoving] = useState<VerifiedUser>();
  const [roleChange, setRoleChange] = useState<{
    member: VerifiedUser;
    role: Role;
    reason: RoleChangeReason;
  }>();
  const [revokingInvitation, setRevokingInvitation] = useState<Invitation>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const addTrigger = useRef<HTMLButtonElement>(null);
  const actionTriggers = useRef(new Map<string, HTMLButtonElement>());
  const removalTrigger = useRef<HTMLButtonElement | null>(null);
  const roleTriggers = useRef(new Map<string, HTMLButtonElement>());
  const roleChangeTrigger = useRef<HTMLButtonElement | null>(null);
  const invitationRevokeTrigger = useRef<HTMLElement | null>(null);
  const generation = useRef(0);
  const readEpoch = useRef(0);
  const loadedPages = useRef(1);
  const currentProject = useRef(workspaceId);
  const feedbackScope = useRef({
    workspaceId,
    identityId: initial.ok ? initial.identity.userId : undefined,
  });
  currentProject.current = workspaceId;

  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  useEffect(() => {
    const identityId = initial.ok ? initial.identity.userId : undefined;
    const sameIdentity =
      feedbackScope.current.workspaceId === workspaceId &&
      feedbackScope.current.identityId === identityId;
    // Polls may refresh rows without interrupting an action or clearing feedback.
    if (
      sameIdentity &&
      initial.ok &&
      initial.projects.some((p) => p.id === workspaceId && p.role === 'admin')
    ) {
      if (loadedPages.current === 1) setAccess(initial);
      return;
    }
    if (!sameIdentity) {
      setQuery('');
      setRoleFilter('all');
    }
    feedbackScope.current = { workspaceId, identityId };
    generation.current += 1;
    loadedPages.current = 1;
    setAccess(initial);
    setAdding(false);
    setRemoving(undefined);
    setRoleChange(undefined);
    setRevokingInvitation(undefined);
    setPending(false);
    setEmail('');
    setRole('viewer');
    setMessage('');
  }, [workspaceId, initial]);

  async function run(command: AccessCommand) {
    if (pending) return;
    const scope = workspaceId;
    const version = generation.current;
    readEpoch.current += 1;
    setPending(true);
    setMessage('');
    try {
      const result = await runAccessCommand({ data: command });
      if (scope !== currentProject.current || version !== generation.current) return;
      if (!result.ok) {
        setMessage(result.message);
        return;
      }
      setMessage(ACCESS_UPDATED);
      const next = await readMemberWindow(scope);
      if (scope !== currentProject.current || version !== generation.current) return;
      const roleEditLeavesFilter =
        command.kind === 'setMembership' && roleFilter !== 'all' && command.role !== roleFilter;
      setAccess(next);
      await router.invalidate();
      if (roleEditLeavesFilter && document.activeElement === document.body)
        document.getElementById('member-search')?.focus();
      setAdding(false);
      setRemoving(undefined);
      setRoleChange(undefined);
    } catch {
      if (scope === currentProject.current && version === generation.current)
        setMessage('Could not confirm the change. Check the member list before trying again.');
    } finally {
      if (scope === currentProject.current && version === generation.current) setPending(false);
    }
  }

  async function loadMore() {
    if (pending || !access.ok || !access.nextMemberCursor) return;
    const scope = workspaceId;
    const version = generation.current;
    readEpoch.current += 1;
    setPending(true);
    try {
      const page = await readWorkspaceMembers({
        data: { workspaceId: scope, cursor: access.nextMemberCursor },
      });
      if (scope !== currentProject.current || version !== generation.current) return;
      if (!page.ok) {
        setMessage(page.message);
        return;
      }
      loadedPages.current += 1;
      setAccess((old) =>
        old.ok
          ? {
              ...old,
              members: [
                ...(old.members ?? []),
                ...page.items.filter(
                  (item) => !old.members?.some((member) => member.id === item.id),
                ),
              ],
              nextMemberCursor: page.nextCursor,
            }
          : old,
      );
    } catch {
      if (scope === currentProject.current && version === generation.current)
        setMessage('Could not load more members. Try again.');
    } finally {
      if (scope === currentProject.current && version === generation.current) setPending(false);
    }
  }

  async function copyUserId(member: VerifiedUser) {
    try {
      await navigator.clipboard.writeText(member.id);
      setMessage('User ID copied.');
    } catch {
      setMessage(`Copy this user ID: ${member.id}`);
    }
  }

  const allowed =
    access.ok && access.projects.some((p) => p.id === workspaceId && p.role === 'admin');
  // A read-only console refuses every membership and invitation change, so it lists without them.
  const editable = allowed && access.editsEnabled;

  async function readMemberWindow(scope: string): Promise<AccessState> {
    const pages = loadedPages.current;
    const next = await readWorkspaceAccess({ data: { workspaceId: scope } });
    if (!next.ok) return next;
    const members = [...(next.members ?? [])];
    let cursor = next.nextMemberCursor;
    for (let page = 1; page < pages && cursor; page++) {
      const more = await readWorkspaceMembers({ data: { workspaceId: scope, cursor } });
      if (!more.ok) return { ...more, identity: null, projects: [] };
      members.push(
        ...more.items.filter((item) => !members.some((member) => member.id === item.id)),
      );
      cursor = more.nextCursor;
    }
    return { ...next, members, nextMemberCursor: cursor };
  }

  useBackgroundRefresh(
    async () => {
      const scope = workspaceId;
      const version = generation.current;
      const epoch = readEpoch.current;
      const current = () =>
        scope === currentProject.current &&
        version === generation.current &&
        epoch === readEpoch.current;
      const [memberOutcome, inviteOutcome] = await Promise.allSettled([
        readMemberWindow(scope),
        runInvitationCommand({ data: { kind: 'list', workspaceId: scope } }),
      ]);
      if (!current()) return;
      let accessLost = false;
      if (memberOutcome.status === 'fulfilled') {
        const next = memberOutcome.value;
        if (!next.ok) {
          // Outages retain rows. Denied access clears them independently of invitations.
          if (next.denied) {
            accessLost = true;
            setAccess(next);
            setInvitations([]);
            setMailAvailable(undefined);
            setInvitationError('');
            await router.invalidate();
          }
        } else if (next.identity.userId !== feedbackScope.current.identityId) {
          accessLost = true;
          await router.invalidate();
        } else {
          setAccess(next);
          if (!next.projects.some((project) => project.id === scope && project.role === 'admin')) {
            accessLost = true;
            setInvitations([]);
            setMailAvailable(undefined);
            setInvitationError('');
            await router.invalidate();
          }
        }
      }
      if (accessLost || !current()) return;
      if (inviteOutcome.status === 'fulfilled') {
        const invites = inviteOutcome.value;
        if (invites.ok) {
          setInvitations(invites.items ?? []);
          setMailAvailable(invites.available === true);
          setInvitationError('');
          setMessage((value) => (value === INVITATION_QUEUED ? '' : value));
        } else {
          setInvitationError(
            'Could not refresh invitations. Showing the last known list; retrying automatically.',
          );
        }
      } else {
        setInvitationError(
          'Could not refresh invitations. Showing the last known list; retrying automatically.',
        );
      }
    },
    {
      enabled: Boolean(allowed) && !pending,
      interval: 5_000,
      allowButtonFocus: true,
      allowScroll: true,
    },
  );

  useEffect(() => {
    let active = true;
    if (!allowed) {
      setMailAvailable(undefined);
      setInvitations([]);
    }
    setInvitationError('');
    if (allowed)
      void runInvitationCommand({ data: { kind: 'list', workspaceId } })
        .then((value) => {
          if (!active) return;
          if (value.ok) {
            setInvitations(value.items ?? []);
            setMailAvailable(value.available === true);
          } else setInvitationError(value.message);
        })
        .catch(() => {
          if (active) setInvitationError('Could not load invitations. Retrying automatically.');
        });
    return () => {
      active = false;
    };
  }, [workspaceId, allowed, initial]);

  async function invite(command: InvitationCommand) {
    if (pending || !editable) return;
    const version = generation.current;
    readEpoch.current += 1;
    const scope = workspaceId;
    setPending(true);
    setMessage('');
    try {
      const value = await runInvitationCommand({ data: command });
      if (version !== generation.current || scope !== currentProject.current) return;
      if (!value.ok) {
        setMessage(value.message);
        return;
      }
      setAdding(false);
      setRevokingInvitation(undefined);
      setMessage(
        command.kind === 'revoke'
          ? 'Invitation revoked.'
          : command.kind === 'create' &&
              value.invitation &&
              (Date.parse(value.invitation.expiresAt) <= Date.now() ||
                ['sent', 'failed'].includes(value.invitation.deliveryStatus))
            ? 'An invitation already exists. You can resend it below.'
            : INVITATION_QUEUED,
      );
      const list = await runInvitationCommand({ data: { kind: 'list', workspaceId: scope } });
      if (version !== generation.current || scope !== currentProject.current) return;
      if (list.ok) setInvitations(list.items ?? []);
      await router.invalidate();
    } catch {
      if (version === generation.current)
        setMessage('Could not confirm the invitation. Check the list before trying again.');
    } finally {
      if (version === generation.current) setPending(false);
    }
  }
  function membershipCommand(member: VerifiedUser, role: Role): AccessCommand {
    return {
      kind: 'setMembership',
      workspaceId,
      userId: member.id,
      role,
      confirmedIdentity: { issuer: member.issuer, subject: member.subject },
    };
  }
  const members = (access.ok && access.members) || [];
  const workspaceName = access.ok
    ? (access.projects.find((project) => project.id === workspaceId)?.name ?? workspaceId)
    : workspaceId;
  const search = query.trim().toLowerCase();
  const matchingMembers = members.filter(
    (member) =>
      (roleFilter === 'all' || member.role === roleFilter) &&
      (!search ||
        [memberName(member), member.id, member.subject, member.issuer].some((value) =>
          value.toLowerCase().includes(search),
        )),
  );
  const seenNames = new Set<string>();
  const duplicateNames = new Set<string>();
  for (const member of members) {
    const name = memberName(member);
    if (seenNames.has(name)) duplicateNames.add(name);
    seenNames.add(name);
  }
  return (
    <div className="workspace-members settings-page">
      <PageTitle
        title="Members"
        description="Choose who can view, edit, and manage this workspace."
        actions={
          allowed &&
          (editable ? (
            <div className="member-invite-action">
              <Button
                ref={addTrigger}
                aria-describedby={mailAvailable === false ? 'member-invite-unavailable' : undefined}
                className="transition-colors"
                disabled={pending || !mailAvailable}
                onClick={() => {
                  setEmail('');
                  setRole('viewer');
                  setMessage('');
                  setAdding(true);
                }}
              >
                <UserRoundPlus aria-hidden="true" /> Invite member
              </Button>
              {mailAvailable === false && (
                <p id="member-invite-unavailable" className="text-sm text-muted-foreground">
                  Email invitations are unavailable until SMTP is configured.
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Member changes are disabled for this console.
            </p>
          ))
        }
      />
      {!allowed ? (
        <p role="alert" className="rounded-lg border p-4">
          {!access.ok
            ? access.message
            : 'Workspace membership management requires a workspace administrator.'}
        </p>
      ) : (
        <Panel
          className="workspace-members-panel"
          title={
            <>
              Current members
              {access.ok && <span className="settings-count">{members.length}</span>}
            </>
          }
          description="People with access to this workspace and their roles."
          actions={
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="sm">
                  <ShieldCheck aria-hidden="true" /> Role permissions
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="members-role-guide">
                <dl>
                  {ROLES.map((option) => (
                    <div key={option.value}>
                      <dt>{option.label}</dt>
                      <dd>{option.description}</dd>
                    </div>
                  ))}
                </dl>
              </PopoverContent>
            </Popover>
          }
          flush
        >
          <ListToolbar
            count={`${
              search || roleFilter !== 'all'
                ? `${matchingMembers.length} of ${members.length}`
                : members.length
            } ${members.length === 1 ? 'member' : 'members'}${access.ok && access.nextMemberCursor ? ' loaded' : ''}`}
          >
            <DirectorySearch
              id="member-search"
              label="Search members"
              placeholder={
                access.ok && access.nextMemberCursor ? 'Search loaded members…' : 'Name or ID'
              }
              value={query}
              onValueChange={setQuery}
            />
            <NativeSelect
              aria-label="Filter by role"
              value={roleFilter}
              onChange={(event) => setRoleFilter(event.target.value)}
            >
              <option value="all">All roles</option>
              {ROLES.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </NativeSelect>
          </ListToolbar>
          <Table className="directory-table">
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead>Role</TableHead>
                <TableHead className="text-right">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {access.ok &&
                matchingMembers.map((member) => (
                  <TableRow key={member.id} className="workspace-member-row">
                    <TableCell className="workspace-member-identity">
                      <div className="member-account-line">
                        <span className="member-monogram" aria-hidden="true">
                          {memberName(member)
                            .trim()
                            .split(/\s+/u)
                            .slice(0, 2)
                            .map((part) => Array.from(part)[0])
                            .join('')
                            .toUpperCase()}
                        </span>
                        <div className="min-w-0">
                          <div className="member-identity-heading flex flex-wrap items-center gap-2">
                            <span className="font-medium break-words">{memberName(member)}</span>
                            {member.id === access.identity.userId && (
                              <span className="member-own-badge">You</span>
                            )}
                          </div>
                          <div className="member-identity-meta">
                            {duplicateNames.has(memberName(member)) && (
                              <div className="member-id">User ID: {member.id}</div>
                            )}
                          </div>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className="members-cell-label">Role</span>
                      {editable ? (
                        <DropdownMenu modal={false}>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-disabled={pending}
                              aria-busy={pending}
                              onPointerDown={(event) => {
                                if (pending) event.preventDefault();
                              }}
                              onKeyDown={(event) => {
                                if (
                                  pending &&
                                  ['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)
                                )
                                  event.preventDefault();
                              }}
                              className="member-role-trigger"
                              ref={(node) => {
                                if (node) roleTriggers.current.set(member.id, node);
                                else roleTriggers.current.delete(member.id);
                              }}
                              aria-label={`Role for ${memberName(member)}, user ID ${member.id}: ${roleName(member.role)}`}
                            >
                              <StatusBadge>{roleName(member.role)}</StatusBadge>
                              <ChevronDown
                                aria-hidden="true"
                                className="size-3.5 text-muted-foreground"
                              />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start" className="member-role-menu">
                            <DropdownMenuLabel>{memberName(member)}</DropdownMenuLabel>
                            <DropdownMenuSeparator />
                            <DropdownMenuRadioGroup
                              value={member.role ?? ''}
                              onValueChange={(value) => {
                                if (value === member.role) return;
                                const reason = roleChangeConfirmation(
                                  member,
                                  value,
                                  access.identity.userId,
                                );
                                if (!reason) {
                                  void run(membershipCommand(member, value as Role));
                                  return;
                                }
                                setMessage('');
                                roleChangeTrigger.current =
                                  roleTriggers.current.get(member.id) ?? null;
                                setRoleChange({ member, role: value as Role, reason });
                              }}
                            >
                              {ROLES.map((option) => (
                                <DropdownMenuRadioItem
                                  key={option.value}
                                  value={option.value}
                                  disabled={pending}
                                >
                                  <span>
                                    <span className="block font-medium">{option.label}</span>
                                    <span className="block text-muted-foreground">
                                      {option.description}
                                    </span>
                                  </span>
                                </DropdownMenuRadioItem>
                              ))}
                            </DropdownMenuRadioGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : (
                        <StatusBadge>{roleName(member.role)}</StatusBadge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <span className="members-cell-label">Actions</span>
                      <DropdownMenu modal={false}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="member-actions-trigger"
                                ref={(node) => {
                                  if (node) actionTriggers.current.set(member.id, node);
                                  else actionTriggers.current.delete(member.id);
                                }}
                                disabled={pending}
                                aria-label={`Actions for ${memberName(member)}, user ID ${member.id}`}
                              >
                                <MoreHorizontal aria-hidden="true" />
                              </Button>
                            </DropdownMenuTrigger>
                          </TooltipTrigger>
                          <TooltipContent>Member actions</TooltipContent>
                        </Tooltip>
                        <DropdownMenuContent align="end">
                          <MemberActionItems
                            name={memberName(member)}
                            editable={editable}
                            onIdentity={() => {
                              identityTrigger.current =
                                actionTriggers.current.get(member.id) ?? null;
                              setIdentityMember(member);
                            }}
                            onCopy={() => void copyUserId(member)}
                            onRemove={() => {
                              setMessage('');
                              removalTrigger.current =
                                actionTriggers.current.get(member.id) ?? null;
                              setRemoving(member);
                            }}
                          />
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                ))}
            </TableBody>
          </Table>
          {!matchingMembers.length && (
            <div className="members-filter-empty">
              <p>{members.length ? 'No members match these filters.' : 'No members to show.'}</p>
              {(search || roleFilter !== 'all') && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setQuery('');
                    setRoleFilter('all');
                    document.getElementById('member-search')?.focus();
                  }}
                >
                  Clear filters
                </Button>
              )}
            </div>
          )}
          {access.ok && access.nextMemberCursor && (
            <div className="border-t p-3">
              <Button variant="outline" disabled={pending} onClick={() => void loadMore()}>
                Load more members
              </Button>
            </div>
          )}
        </Panel>
      )}
      <Dialog
        open={Boolean(identityMember)}
        onOpenChange={(open) => !open && setIdentityMember(undefined)}
      >
        <DialogContent returnFocusRef={identityTrigger}>
          <DialogHeader>
            <DialogTitle>Identity details</DialogTitle>
            {identityMember && <DialogDescription>{memberName(identityMember)}</DialogDescription>}
          </DialogHeader>
          {identityMember && (
            <dl className="member-details grid gap-2 break-all">
              <div>
                <dt>User ID</dt>
                <dd>
                  <code>{identityMember.id}</code>
                </dd>
              </div>
              <div>
                <dt>Issuer</dt>
                <dd>{identityMember.issuer}</dd>
              </div>
              <div>
                <dt>Subject</dt>
                <dd>{identityMember.subject}</dd>
              </div>
            </dl>
          )}
        </DialogContent>
      </Dialog>
      {allowed && (
        <WorkspaceInvitationsPanel
          workspaceId={workspaceId}
          invitations={invitations}
          mailAvailable={mailAvailable}
          invitationError={invitationError}
          editsEnabled={editable}
          pending={pending}
          roleName={roleName}
          onInvite={(command) => void invite(command)}
          onRevoke={(invitation, trigger) => {
            setMessage('');
            invitationRevokeTrigger.current = trigger;
            setRevokingInvitation(invitation);
          }}
        />
      )}
      {message && !adding && !removing && !roleChange && !revokingInvitation && (
        <p role="status" className="member-feedback">
          {message}
        </p>
      )}
      <Dialog
        open={adding && editable}
        onOpenChange={(open) => {
          if (!pending) setAdding(open);
        }}
      >
        <DialogContent returnFocusRef={addTrigger}>
          <DialogHeader>
            <DialogTitle>Invite member</DialogTitle>
            <DialogDescription>
              Invite someone to <strong>{workspaceName}</strong>. They’ll get a link to join using
              their verified email.
            </DialogDescription>
          </DialogHeader>
          <form
            id="invite-member-form"
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (email.trim())
                void invite({ kind: 'create', workspaceId, email: email.trim(), role });
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="invitation-email">Email</Label>
              <Input
                id="invitation-email"
                type="email"
                required
                maxLength={254}
                autoComplete="email"
                placeholder="name@example.com"
                value={email}
                disabled={pending}
                onChange={(event) => {
                  setEmail(event.target.value);
                  setMessage('');
                }}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="membership-role">Workspace role</Label>
              <NativeSelect
                id="membership-role"
                aria-describedby="invitation-role-description"
                value={role}
                disabled={pending}
                onChange={(event) => setRole(event.target.value as Role)}
              >
                {ROLES.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </NativeSelect>
              <p
                id="invitation-role-description"
                className="member-role-description text-sm text-muted-foreground"
              >
                <ShieldCheck aria-hidden="true" />
                {ROLES.find((option) => option.value === role)?.description}
              </p>
            </div>
          </form>
          <DialogFooter>
            <Button variant="outline" disabled={pending} onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button form="invite-member-form" type="submit" disabled={pending || !email.trim()}>
              {pending ? 'Sending…' : 'Send invite'}
            </Button>
          </DialogFooter>
          {message && (
            <p role="alert" className="text-sm text-destructive">
              {message}
            </p>
          )}
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={Boolean(removing && editable)}
        onOpenChange={(open) => {
          if (!pending && !open) setRemoving(undefined);
        }}
      >
        <AlertDialogContent returnFocusRef={removalTrigger}>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove workspace access?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing && memberName(removing)} will lose access to this workspace. Their account
              stays active.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {removing && (
            <div className="member-details removal-identity">
              <div>Name: {memberName(removing)}</div>
              <div>User ID: {removing.id}</div>
              <div>Issuer: {removing.issuer}</div>
              <div>Subject: {removing.subject}</div>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Keep member</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={pending || !removing}
              onClick={(event) => {
                event.preventDefault();
                if (removing)
                  void run({
                    kind: 'removeMembership',
                    workspaceId,
                    userId: removing.id,
                    confirmedIdentity: { issuer: removing.issuer, subject: removing.subject },
                  });
              }}
            >
              {pending ? 'Removing…' : 'Remove member'}
            </AlertDialogAction>
          </AlertDialogFooter>
          {message && (
            <p role="alert" className="text-sm text-destructive">
              {message}
            </p>
          )}
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(roleChange && editable)}
        onOpenChange={(open) => {
          if (!pending && !open) setRoleChange(undefined);
        }}
      >
        <AlertDialogContent returnFocusRef={roleChangeTrigger}>
          {roleChange && (
            <RoleChangeConfirmation
              change={roleChange}
              name={memberName(roleChange.member)}
              pending={pending}
              message={message}
              onConfirm={() => void run(membershipCommand(roleChange.member, roleChange.role))}
            />
          )}
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={Boolean(revokingInvitation && editable)}
        onOpenChange={(open) => {
          if (!pending && !open) setRevokingInvitation(undefined);
        }}
      >
        <AlertDialogContent returnFocusRef={invitationRevokeTrigger}>
          {revokingInvitation && (
            <InvitationRevokeConfirmation
              invitation={revokingInvitation}
              roleName={roleName(revokingInvitation.role)}
              pending={pending}
              message={message}
              onConfirm={() =>
                void invite({ kind: 'revoke', workspaceId, id: revokingInvitation.id })
              }
            />
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** A member's action menu: identity reads always, and removal only when the console allows edits. */
export function MemberActionItems({
  name,
  editable,
  onIdentity,
  onCopy,
  onRemove,
}: {
  name: string;
  editable: boolean;
  onIdentity: () => void;
  onCopy: () => void;
  onRemove: () => void;
}) {
  return (
    <>
      <DropdownMenuLabel className="break-words">{name}</DropdownMenuLabel>
      <DropdownMenuItem onSelect={onIdentity}>Identity details</DropdownMenuItem>
      <DropdownMenuItem onSelect={onCopy}>Copy user ID</DropdownMenuItem>
      {editable && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-destructive" onSelect={onRemove}>
            Remove access
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

/** The body of the confirmation shown before a role change that needs one. */
export function RoleChangeConfirmation({
  change,
  name,
  pending,
  message,
  onConfirm,
}: {
  change: { member: VerifiedUser; role: string; reason: RoleChangeReason };
  name: string;
  pending: boolean;
  message: string;
  onConfirm: () => void;
}) {
  const copy = roleChangeCopy(change.reason, change.member, name, change.role);
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>{copy.title}</AlertDialogTitle>
        <AlertDialogDescription>{copy.description}</AlertDialogDescription>
      </AlertDialogHeader>
      <div className="member-details removal-identity">
        <div>Name: {name}</div>
        <div>User ID: {change.member.id}</div>
        <div>Current role: {roleName(change.member.role)}</div>
        <div>New role: {roleName(change.role)}</div>
      </div>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={pending}>Keep current role</AlertDialogCancel>
        <AlertDialogAction
          variant="destructive"
          disabled={pending}
          onClick={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          {pending ? 'Changing role…' : 'Change role'}
        </AlertDialogAction>
      </AlertDialogFooter>
      {message && (
        <p role="alert" className="text-sm text-destructive">
          {message}
        </p>
      )}
    </>
  );
}

/** The body of the confirmation shown before an invitation is revoked. */
export function InvitationRevokeConfirmation({
  invitation,
  roleName,
  pending,
  message,
  onConfirm,
}: {
  invitation: Invitation;
  roleName: string;
  pending: boolean;
  message: string;
  onConfirm: () => void;
}) {
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>Revoke invitation?</AlertDialogTitle>
        <AlertDialogDescription>
          The {roleName} invitation for {invitation.email} will stop working. You can invite them
          again later.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={pending}>Keep invitation</AlertDialogCancel>
        <AlertDialogAction
          variant="destructive"
          disabled={pending}
          onClick={(event) => {
            event.preventDefault();
            onConfirm();
          }}
        >
          {pending ? 'Revoking…' : 'Revoke invitation'}
        </AlertDialogAction>
      </AlertDialogFooter>
      {message && (
        <p role="alert" className="text-sm text-destructive">
          {message}
        </p>
      )}
    </>
  );
}

function roleName(role: string | null) {
  return ROLES.find((option) => option.value === role)?.label ?? 'Unknown role';
}
function memberName(member: VerifiedUser) {
  return (
    member.displayName ||
    (isUuid(member.subject) ? `Account ${shortId(member.subject)}` : member.subject)
  );
}
