'use client';

/**
 * ProjectManifestIssuesAlert — the sidebar footer row that tells a person who
 * may write the project that `kortix.yaml` has issues, and offers one fix.
 *
 * The server validates the manifest (`manifest_health` on the project detail).
 * A running project never stops on it: it applies the valid rest, and an agent
 * or trigger with an error is off. So the row is a calm `warning` with errors
 * and `neutral` with warnings only, never a failure colour.
 *
 * With `kortix_v2_ux` it is an icon button (orange, red with errors) at the far
 * end of the footer's icons, and its content opens in a popover.
 *
 * Expanded, it lists each issue (`file:line:col`, severity, key, message) and
 * offers "Fix with My Kortix": a new session, seeded with `manifestFixPrompt`,
 * that fixes the file, runs `kortix validate` and opens a change request it
 * does not merge. In a project that does not run My Kortix (no `builtin_agents.my_kortix: true`)
 * the session runs the project's default agent.
 *
 * Renders only for `state === 'issues'` and `project.write`. `ok`, `missing`
 * (built-in agents only) and the unread states show nothing here.
 */

import { type ProjectManifestHealth } from '@kortix/sdk';
import { useFeatureFlag, useProjectConfig } from '@kortix/sdk/react';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { FileCodeIcon, WarningIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../../i18n';
import { useConfigureThread } from '../../../customize/use-configure-thread';
import { attentionHealth, useProjectManifestHealth } from '../../../internal/lib/manifest-health';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectPageCans } from '../../../internal/lib/use-project-can';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { Popover, PopoverContent, PopoverTrigger } from '../../../primitives/popover';
import { SidebarMenuItem } from '../../../primitives/sidebar';
import { cn } from '../../../internal/lib/utils';
import { ManifestIssueList, manifestFixPrompt } from '../../../customize/sections/view/manifest-issue-list';
import { SidebarAlert, SidebarAlertActions, SidebarAlertBody, SidebarAlertText } from './sidebar-alert';

// The fix prompt and the issue list are shared with the Git tab
// (`customize/sections/view/manifest-issues-row.tsx`).
export { attentionHealth, ManifestIssueList, manifestFixPrompt };

/** Presentational shell: no data fetching, so every state renders under
 *  renderToStaticMarkup. The reads and the permission gate live in the wrapper. */
export function ProjectManifestIssuesAlertView({
  health,
  myKortix,
  pending,
  onFix,
  popover = false,
  defaultOpen = false,
}: {
  health: ProjectManifestHealth | undefined;
  /** False when the project turned My Kortix off: the action names no agent. */
  myKortix: boolean;
  pending: boolean;
  onFix: () => void;
  /** `kortix_v2_ux`: an icon button that opens the issues in a popover, in place of the row that expands. */
  popover?: boolean;
  /** Seed the disclosure open, for tests; the sidebar starts collapsed. */
  defaultOpen?: boolean;
}) {
  const t = useTranslations('sidebar.manifestIssues');
  const [isOpen, setIsOpen] = useState(defaultOpen);
  health = attentionHealth(health);
  if (health?.state !== 'issues') return null;
  const file = health.path ?? 'kortix.yaml';
  const syntaxError = health.issues.some((issue) => issue.path === '<yaml>');

  const label = t(health.warnings === 0 ? 'titleErrors' : health.errors === 0 ? 'titleWarnings' : 'title', { file, errors: health.errors, warnings: health.warnings });

  if (popover) {
    return (
        <Popover open={isOpen} onOpenChange={setIsOpen}>
          <Hint label={label} side="top">
            <PopoverTrigger asChild>
              {/* The ghost button resets hover to its neutral fill, so each state names its tone. */}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={label}
                className={cn(
                  'shrink-0',
                  health.errors > 0
                    ? 'text-kortix-red hover:text-kortix-red bg-kortix-red/15 hover:bg-kortix-red/25 data-[state=open]:bg-kortix-red/25'
                    : 'text-kortix-orange hover:text-kortix-orange bg-kortix-orange/15 hover:bg-kortix-orange/25 data-[state=open]:bg-kortix-orange/25',
                )}
              >
                <WarningIcon />
              </Button>
            </PopoverTrigger>
          </Hint>
          <PopoverContent side="top" align="end" aria-label={label} className="w-80">
            <p className="mb-1 text-sm font-medium">{label}</p>
            {syntaxError ? null : <p className="text-sm text-pretty">{health.errors > 0 ? t('errorsOff') : t('warningsOnly')}</p>}
            <ManifestIssueList health={health} />
            <Button
              className="mt-4 w-full"
              disabled={pending}
              onClick={() => {
                setIsOpen(false);
                onFix();
              }}
            >
              {pending ? <Loading className="size-3.5 shrink-0" /> : null}
              <span className="truncate">{myKortix ? t('fix') : t('fixInSession')}</span>
            </Button>
          </PopoverContent>
        </Popover>
    );
  }

  return (
    <SidebarAlert
      tone={health.errors > 0 ? 'warning' : 'neutral'}
      icon={<FileCodeIcon className="size-4 shrink-0" />}
      label={label}
      open={isOpen}
      onOpenChange={setIsOpen}
    >
      <SidebarAlertBody>
        {/* A syntax error's own message says what runs until it is fixed (the last version that parses, or only My Kortix). */}
        {syntaxError ? null : <SidebarAlertText>{health.errors > 0 ? t('errorsOff') : t('warningsOnly')}</SidebarAlertText>}
        <ManifestIssueList health={health} />
      </SidebarAlertBody>
      <SidebarAlertActions>
        <Button className="w-full" disabled={pending} onClick={onFix}>
          {pending ? <Loading className="size-3.5 shrink-0" /> : null}
          <span className="truncate">{myKortix ? t('fix') : t('fixInSession')}</span>
        </Button>
      </SidebarAlertActions>
    </SidebarAlert>
  );
}

/**
 * `place`: where the sidebar draws it. `row`: among the footer's rows, in the
 * layout without the flag. `icons`: beside the gear and Help, with it. `end`: the
 * icon at the end of the rows, in a panel whose gear and Help are elsewhere (the rail).
 */
export function ProjectManifestIssuesAlert({ projectId, place = 'row' }: { projectId: string; place?: 'row' | 'icons' | 'end' }) {
  const health = useProjectManifestHealth(projectId);
  const myKortix = useProjectConfig(projectId)?.builtin_agents?.my_kortix === true;
  const canWrite = useProjectPageCans(projectId)[PROJECT_ACTIONS.PROJECT_WRITE]?.allowed === true;
  const configure = useConfigureThread(projectId, { resetOnNavigate: true });
  const popover = useFeatureFlag(projectId, 'kortix_v2_ux').enabled;
  if (!canWrite || !health) return null;
  if (place !== 'end' && popover !== (place === 'icons')) return null;

  const view = (
      <ProjectManifestIssuesAlertView
        health={health}
        myKortix={myKortix}
        popover={popover}
        pending={configure.pending}
        onFix={() =>
          configure.compose({
            text: manifestFixPrompt(health),
            agent: myKortix ? MY_KORTIX_AGENT_NAME : null,
            model: null,
            variant: null,
          })
        }
      />
  );
  return (
    <>
      {place === 'end' && popover && attentionHealth(health)?.state === 'issues' ? <SidebarMenuItem className="flex justify-end">{view}</SidebarMenuItem> : view}
      {configure.composer}
    </>
  );
}
