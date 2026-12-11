'use client';

/**
 * The one agent editor's General row: the agent at a glance, and the
 * switches a person flips most.
 *
 *   ┌ ▣  Scout                                   [Edit] ┐
 *   │    Finds leads and drafts the first email.        │
 *   │    Team agent · In sidebar                        │
 *   ├ Identity: one-click built-ins (Vault, Drive …)   ┤
 *   ├ Where it answers: Kortix chat, then each channel  ┤
 *   ├ Instructions: the first lines, opens the row      ┤
 *   ├ What it can use: Connections · Files · Identity · In Kortix ┤
 *   └ Properties (Enabled, In sidebar, Space) · Source  ┘
 *
 * Every fact comes from a read the editor already holds: the draft, the Bot
 * read, the channel reads and the use counts. Edit turns the name,
 * description and color into fields in place; they write the editor's draft,
 * so the Save bar saves them with everything else.
 */

import { isPrimaryAgent, type AgentConfigBlock, type ProjectConfigSummary } from '@kortix/sdk';
import { type KeyboardEvent, type ReactNode, useState } from 'react';

import { useTranslations } from '../../i18n';
import { plainTextFromMarkdown } from '../../markdown/inline-code-text';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { Skeleton } from '../../primitives/skeleton';
import { BotMarkTile } from '../../workspace/bots/bot-status';
import { EditorSection, EditorSectionStyleProvider } from '../sections/view/agent-editor-primitives';
import type { AgentDraft } from '../sections/view/agent-editor';
import type { AgentEditorFocus, AgentEditorRow } from './agent-tabs';
import type { ChannelRow } from './agent-channels';
import { AgentColorField, OverviewSettings } from './agent-overview';
import { stripFrontmatter } from './agent-editor-parts';

type Agent = ProjectConfigSummary['agents'][number];

/** `BOT_LIMITS` / `AGENT_TITLE_MAX_LENGTH` in `@kortix/api-contract`. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

/** The agent's name as the editor shows it: the draft's `title`, else the served title, else the slug's display name. */
export function draftTitle(block: AgentConfigBlock): string | undefined {
  const title = (block as { title?: unknown }).title;
  return typeof title === 'string' ? title : undefined;
}

/** One "What it can use" tile: a row of the editor and its value in a word or two. */
export interface UsesTile {
  row: AgentEditorRow;
  label: string;
  value: string;
}

export function AgentGeneral({
  projectId,
  agent,
  config,
  block,
  name,
  editor,
  canEditIdentity,
  canEditSettings,
  builtin,
  meta,
  prompt,
  channels,
  tiles,
  identity,
  showSpace,
  sourcePath,
  go,
}: {
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  /** The draft (an editor) or the served block (a reader). */
  block: AgentConfigBlock;
  /** The agent's display name, from the draft. */
  name: string;
  editor: AgentDraft;
  /** Name, description and color write the draft (config and Bot saves alike). */
  canEditIdentity: boolean;
  /** Enabled, In sidebar and Space write the draft: only the kortix.yaml save carries them. */
  canEditSettings: boolean;
  builtin: boolean;
  /** The one muted line under the description. */
  meta: string;
  /** The instructions; null while they load. */
  prompt: string | null;
  /** The channels that answer as this agent; null while they load or when the row is not offered. */
  channels: { rows: ChannelRow[]; loading: boolean } | null;
  tiles: UsesTile[];
  /** The Identity grid (a Bot's built-ins), under the hero; null without one. */
  identity: ReactNode;
  showSpace: boolean;
  sourcePath: string;
  /** Opens another row of the editor. */
  go: (row: AgentEditorRow, focus?: AgentEditorFocus) => void;
}) {
  const t = useTranslations('agentSettings.general');
  const description = editor.oc.description ?? block.behavior?.description ?? agent.description ?? '';
  const color = editor.oc.color ?? undefined;
  const primary = isPrimaryAgent(block.behavior ?? {});
  const body = prompt === null ? null : plainTextFromMarkdown(stripFrontmatter(prompt)).trim();

  return (
    <EditorSectionStyleProvider value="panel">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
        <IdentityHero
          slug={agent.name}
          name={name}
          nameValue={draftTitle(block) ?? name}
          description={description}
          color={color}
          builtin={builtin}
          meta={meta}
          editable={canEditIdentity}
          onName={(next) => editor.set('title' as keyof AgentConfigBlock, next as never)}
          onDescription={(next) => editor.setOc('description', next || undefined)}
          onColor={(next) => editor.setOc('color', next)}
        />

        {builtin ? (
          <p className="text-muted-foreground text-sm text-pretty">{t('builtinNote', { name })}</p>
        ) : null}

        {identity}

        {channels ? (
          <EditorSection title={t('whereTitle')}>
            <JumpRow label={t('kortixChat')} detail={primary ? t('kortixChatSidebar') : t('kortixChatComposer')} />
            {channels.loading ? (
              <div className="px-4 py-3">
                <Skeleton className="h-4 w-40 rounded-sm" />
              </div>
            ) : channels.rows.length === 0 ? (
              <JumpRow label={t('noChannels')} muted onSelect={() => go('channels')} />
            ) : (
              channels.rows.map((row) => (
                <JumpRow key={row.id} label={row.name} detail={row.detail} mono onSelect={() => go('channels')} />
              ))
            )}
          </EditorSection>
        ) : null}

        {builtin ? null : (
          <EditorSection title={t('instructionsTitle')}>
            <button
              type="button"
              onClick={() => go('instructions')}
              className="hover:bg-hover focus-visible:ring-ring/50 duration-fast block w-full px-4 py-3 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            >
              {body === null ? (
                <Skeleton className="h-4 w-2/3 rounded-sm" />
              ) : body ? (
                <span className="text-muted-foreground line-clamp-3 text-sm text-pretty whitespace-pre-line">{body}</span>
              ) : (
                <span className="text-muted-foreground text-sm">{t('noInstructions')}</span>
              )}
            </button>
          </EditorSection>
        )}

        {tiles.length > 0 ? (
          <EditorSection title={t('usesTitle')} bare>
            <div className={cn('grid gap-2', tiles.length >= 4 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3')}>
              {tiles.map((tile) => (
                <button
                  key={tile.row}
                  type="button"
                  onClick={() => go(tile.row)}
                  className="bg-popover border-border/60 hover:bg-hover focus-visible:ring-ring/50 duration-fast flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none"
                >
                  <span className="text-muted-foreground text-xs">{tile.label}</span>
                  <span className="text-foreground truncate text-sm font-medium tabular-nums">{tile.value}</span>
                </button>
              ))}
            </div>
          </EditorSection>
        ) : null}

        {builtin ? null : (
          <OverviewSettings
            agent={agent}
            config={config}
            block={block}
            editor={canEditSettings ? editor : undefined}
            showSpace={showSpace}
            sourcePath={sourcePath}
            projectId={projectId}
            identityElsewhere
          />
        )}
      </div>
    </EditorSectionStyleProvider>
  );
}

/** A row of "Where it answers": a name and its detail; with `onSelect` it opens the row that holds it. */
function JumpRow({
  label,
  detail,
  mono = false,
  muted = false,
  onSelect,
}: {
  label: string;
  detail?: string | null;
  mono?: boolean;
  muted?: boolean;
  onSelect?: () => void;
}) {
  const content: ReactNode = (
    <>
      <span className={cn('min-w-0 flex-1 truncate text-sm', muted ? 'text-muted-foreground' : 'text-foreground')}>{label}</span>
      {detail ? <span className={cn('text-muted-foreground shrink-0 text-xs', mono && 'font-mono')}>{detail}</span> : null}
    </>
  );
  const className = 'flex min-h-11 w-full min-w-0 items-center gap-3 px-4 py-2.5 text-left';
  if (!onSelect) return <div className={className}>{content}</div>;
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        className,
        'hover:bg-hover focus-visible:ring-ring/50 duration-fast transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
      )}
    >
      {content}
    </button>
  );
}

/**
 * The agent's face: its mark at 64px, its name, its description and one
 * line of fact. Edit opens the name, the description and the color as fields
 * in the same place; Done (or Escape in a field) closes them. The fields write
 * the draft at once, so nothing here saves on its own.
 */
export function IdentityHero({
  slug,
  name,
  nameValue,
  description,
  color,
  builtin,
  meta,
  editable,
  onName,
  onDescription,
  onColor,
}: {
  slug: string;
  /** The name to show: trimmed, never blank. */
  name: string;
  /** The name field's value: the draft as typed, so a space or an empty field stays. */
  nameValue: string;
  description: string;
  color: string | undefined;
  builtin: boolean;
  meta: string;
  editable: boolean;
  onName: (next: string) => void;
  onDescription: (next: string) => void;
  onColor: (next: string | undefined) => void;
}) {
  const t = useTranslations('agentSettings.general');
  const [editing, setEditing] = useState(false);
  const mark = <BotMarkTile bot={{ bot_id: slug, color: color ?? null, builtin }} size={42} tile={64} />;

  if (editing) {
    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        setEditing(false);
      }
    };
    return (
      <div className="flex items-start gap-4" data-testid="agent-identity-edit">
        {mark}
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <Input
            autoFocus
            autoComplete="off"
            aria-label={t('name')}
            placeholder={t('namePlaceholder')}
            value={nameValue}
            maxLength={NAME_MAX}
            className="font-medium"
            onChange={(event) => onName(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <Input
            autoComplete="off"
            aria-label={t('description')}
            placeholder={t('descriptionPlaceholder')}
            value={description}
            maxLength={DESCRIPTION_MAX}
            onChange={(event) => onDescription(event.target.value.replace(/\n/g, ' '))}
            onKeyDown={onKeyDown}
          />
          <AgentColorField value={color} onChange={onColor} />
        </div>
        <Button variant="secondary" onClick={() => setEditing(false)}>
          {t('done')}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-4" data-testid="agent-identity">
      {mark}
      <div className="flex min-w-0 flex-1 flex-col gap-1 pt-1.5">
        <h2 className="text-foreground truncate text-xl font-medium">{name}</h2>
        <p className={cn('text-sm text-pretty', description ? 'text-foreground' : 'text-muted-foreground')}>
          {description || (editable ? t('addDescription') : t('noDescription'))}
        </p>
        {meta ? <p className="text-muted-foreground text-xs tabular-nums">{meta}</p> : null}
      </div>
      {editable ? (
        <Button variant="secondary" onClick={() => setEditing(true)}>
          {t('edit')}
        </Button>
      ) : null}
    </div>
  );
}
