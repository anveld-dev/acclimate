import { useId, type RefObject } from 'react';
import {
  Building2,
  ChevronsUpDown,
  Cpu,
  Files,
  KeyRound,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  Radio,
  Users,
} from 'lucide-react';
import type { AccessProject } from '../server/access-core';
import type { NavigationState } from '../server/navigation-core';
import { workspaceHref } from '../navigation';
import { AccountMenu } from './account-menu';
import { AcclimateMark } from './acclimate-mark';
import { ConsoleLink } from './console-link';
import { Button } from './ui/button';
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

export function workspaceRoleLabel(role: string) {
  if (role === 'admin') return 'Administrator';
  if (role === 'editor') return 'Editor';
  if (role === 'viewer') return 'Viewer';
  return role || 'Unknown role';
}

export function WorkspaceNavigation({
  nav,
  onNavigate,
  layout = 'sidebar',
  expanded = false,
}: {
  nav: NavigationState | undefined;
  onNavigate?: (href: string) => void;
  layout?: 'sidebar' | 'rail';
  expanded?: boolean;
}) {
  const settingsHeading = useId();
  if (!nav?.workspaceId) return null;
  const admin = nav.role === 'admin';
  const groups = [
    {
      key: 'work',
      heading: undefined,
      links: [
        { view: 'bundles' as const, label: 'Bundles', icon: Files },
        { view: 'delivery' as const, label: 'Delivery', icon: Radio },
        ...(admin ? [{ view: 'connections' as const, label: 'Connections', icon: Plug }] : []),
      ],
    },
    ...(admin
      ? [
          {
            key: 'settings',
            heading: 'Settings',
            links: [
              { view: 'members' as const, label: 'Members', icon: Users },
              { view: 'model-provider' as const, label: 'Model provider', icon: Cpu },
              { view: 'tokens' as const, label: 'Machine tokens', icon: KeyRound },
            ],
          },
        ]
      : []),
  ];
  return (
    <nav
      aria-label="Main navigation"
      className={layout === 'rail' ? 'workspace-rail-navigation' : 'space-y-1'}
    >
      {groups.map((group) => (
        <div
          key={group.key}
          className={layout === 'rail' ? 'workspace-nav-group' : 'workspace-nav-group space-y-1'}
          role={group.heading ? 'group' : undefined}
          aria-labelledby={group.heading ? settingsHeading : undefined}
        >
          {group.heading && (
            <>
              <span className="workspace-nav-divider" aria-hidden="true" />
              <p id={settingsHeading} className="workspace-nav-heading">
                {group.heading}
              </p>
            </>
          )}
          {group.links.map(({ view, label, icon: Icon }) => {
            const current =
              nav.location?.view === view || (view === 'bundles' && Boolean(nav.bundleId));
            const link = (
              <ConsoleLink
                href={workspaceHref(nav.workspaceId!, view)}
                onClick={() => onNavigate?.(workspaceHref(nav.workspaceId!, view))}
                className={`navigation-link${layout === 'rail' ? ' workspace-rail-control' : ''}${current ? ' is-current' : ''}`}
                aria-label={label}
                aria-current={current ? 'page' : undefined}
              >
                <Icon className="size-[18px]" aria-hidden="true" />
                <span className={layout === 'rail' ? 'sr-only workspace-rail-label' : undefined}>
                  {label}
                </span>
              </ConsoleLink>
            );
            return layout === 'rail' ? (
              <Tooltip key={view}>
                <TooltipTrigger asChild data-slot="button">
                  <Button asChild variant="ghost" size="icon">
                    {link}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right" sideOffset={10} hidden={expanded}>
                  {label}
                </TooltipContent>
              </Tooltip>
            ) : (
              <span key={view} className="block">
                {link}
              </span>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

export function WorkspaceNavigationRail({
  nav,
  hydrated,
  railExpanded,
  projects,
  canCreate,
  workspaceMenuOpen,
  returnTo,
  desktopHeaderRef,
  workspaceMenuRef,
  menuRef,
  mainRef,
  openingWorkspaceDialog,
  hasDuplicateName,
  onWorkspaceMenuOpenChange,
  onSelectWorkspace,
  onCreateWorkspace,
  onToggleRail,
}: {
  nav: NavigationState | undefined;
  hydrated: boolean;
  railExpanded: boolean;
  projects: AccessProject[];
  canCreate: boolean;
  workspaceMenuOpen: boolean;
  returnTo: string;
  desktopHeaderRef: RefObject<HTMLElement | null>;
  workspaceMenuRef: RefObject<HTMLButtonElement | null>;
  menuRef: RefObject<HTMLButtonElement | null>;
  mainRef: RefObject<HTMLElement | null>;
  openingWorkspaceDialog: RefObject<boolean>;
  hasDuplicateName: (project: AccessProject) => boolean;
  onWorkspaceMenuOpenChange: (open: boolean) => void;
  onSelectWorkspace: (id: string) => void;
  onCreateWorkspace: () => void;
  onToggleRail: () => void;
}) {
  return (
    <header
      id="desktop-workspace-rail"
      data-rail-expanded={hydrated ? railExpanded : undefined}
      ref={desktopHeaderRef}
      className="workspace-desktop-header workspace-desktop-rail"
      aria-label="Application"
    >
      <div className="workspace-brand workspace-rail-brand" role="img" aria-label="Acclimate">
        <AcclimateMark className="size-5 shrink-0" />
        <span className="sr-only workspace-rail-label">Acclimate</span>
      </div>
      {(projects.length > 0 || canCreate) && (
        <DropdownMenu
          modal={false}
          open={workspaceMenuOpen}
          onOpenChange={onWorkspaceMenuOpenChange}
        >
          <Tooltip>
            <TooltipTrigger asChild data-slot="button">
              <DropdownMenuTrigger asChild data-slot="button">
                <Button
                  ref={workspaceMenuRef}
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="workspace-rail-control workspace-rail-workspaces"
                  disabled={!hydrated}
                  title={nav?.workspaceName}
                  aria-label={nav?.workspaceName ? `Workspaces ${nav.workspaceName}` : 'Workspaces'}
                >
                  <Building2 aria-hidden="true" className="size-[18px]" />
                  <span className="sr-only workspace-rail-label">
                    <small>Workspaces</small>{' '}
                    <strong>{nav?.workspaceName ?? 'Choose workspace'}</strong>
                  </span>
                  <ChevronsUpDown className="workspace-scope-indicator" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            {!railExpanded && (
              <TooltipContent
                side="right"
                sideOffset={10}
                hidden={workspaceMenuOpen}
                className="workspace-rail-tooltip"
              >
                <span className="font-medium">Workspaces</span>
                <span className="opacity-75">{nav?.workspaceName ?? 'Choose a workspace'}</span>
              </TooltipContent>
            )}
          </Tooltip>
          <DropdownMenuContent
            side="right"
            align="start"
            sideOffset={12}
            className="workspace-rail-workspace-menu"
            onCloseAutoFocus={(event) => {
              if (openingWorkspaceDialog.current) {
                event.preventDefault();
                openingWorkspaceDialog.current = false;
              } else if (!workspaceMenuRef.current?.getClientRects().length) {
                event.preventDefault();
                const menu = menuRef.current;
                if (menu?.getClientRects().length) menu.focus({ preventScroll: true });
                else mainRef.current?.focus({ preventScroll: true });
              }
            }}
          >
            <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={nav?.workspaceId ?? ''}
              aria-label="Workspaces"
              className="workspace-rail-workspace-list"
              onValueChange={onSelectWorkspace}
            >
              {projects.map((project) => (
                <DropdownMenuRadioItem
                  key={project.id}
                  value={project.id}
                  data-workspace-id={project.id}
                  className="workspace-rail-workspace-option"
                >
                  <span>
                    <span>{project.name}</span>
                    <span className="workspace-rail-workspace-role">
                      {workspaceRoleLabel(project.role)}
                    </span>
                    {hasDuplicateName(project) && (
                      <span className="workspace-rail-workspace-id">{project.id}</span>
                    )}
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {canCreate && (
              <>
                {projects.length > 0 && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  onSelect={() => {
                    openingWorkspaceDialog.current = true;
                    onCreateWorkspace();
                  }}
                >
                  <Plus aria-hidden="true" />
                  New workspace
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <WorkspaceNavigation nav={nav} layout="rail" expanded={railExpanded} />
      <div className="workspace-rail-bottom">
        <Tooltip>
          <TooltipTrigger asChild data-slot="button">
            <Button
              variant="ghost"
              size="icon"
              className="workspace-rail-control"
              aria-label={railExpanded ? 'Collapse navigation' : 'Expand navigation'}
              aria-controls="desktop-workspace-rail"
              aria-expanded={railExpanded}
              disabled={!hydrated}
              onClick={onToggleRail}
            >
              {railExpanded ? (
                <PanelLeftClose aria-hidden="true" />
              ) : (
                <PanelLeftOpen aria-hidden="true" />
              )}
              <span className="sr-only workspace-rail-label">
                {railExpanded ? 'Collapse' : 'Expand'}
              </span>
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right" hidden={railExpanded}>
            Expand navigation
          </TooltipContent>
        </Tooltip>
        {nav && (
          <AccountMenu
            access={nav.access}
            returnTo={returnTo}
            compact
            iconOnly
            suppressTooltip={railExpanded || workspaceMenuOpen}
          />
        )}
      </div>
    </header>
  );
}
