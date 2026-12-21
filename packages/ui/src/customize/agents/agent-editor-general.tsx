'use client';

/**
 * The one agent editor's General row: the agent's name, description and
 * one line of fact, then its switches (Properties). Everything else has its
 * own row in the nav: Instructions, People, Channels, Files, Identity. With
 * `kortix_v2_ux` on (`simple`) Properties also holds the sandbox environment
 * (`environment`), and no group has a card around it.
 *
 *   ┌ ▣  Scout                                   [Edit] ┐
 *   │    Finds leads and drafts the first email.        │
 *   │    Team agent · In sidebar                        │
 *   └ Properties (Enabled, In sidebar, Space) · Source  ┘
 *
 * Edit turns the name,
 * description and color into fields in place; they write the editor's draft,
 * so the Save bar saves them with everything else.
 */

import type { AgentConfigBlock, BotAvatar, ProjectConfigSummary } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared';
import { PaletteIcon, PencilSimpleIcon } from '@phosphor-icons/react';
import { type KeyboardEvent, type ReactNode, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Button } from '../../primitives/button';
import { Input } from '../../primitives/input';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { PixelBotPicker } from '../../internal/components/pixel-bot';
import { EditorSectionStyleProvider } from '../sections/view/agent-editor-primitives';
import type { AgentDraft } from '../sections/view/agent-editor';
import { AgentColorField, OverviewSettings } from './agent-overview';
import { AgentFileScopeSection } from './agent-file-scope-section';
import { MyKortixGeneralInfo } from './my-kortix-general-info';

type Agent = ProjectConfigSummary['agents'][number];

/** `BOT_LIMITS` / `AGENT_TITLE_MAX_LENGTH` in `@kortix/api-contract`. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

/** The agent's name as the editor shows it: the draft's `title`, else the served title, else the slug's display name. */
export function draftTitle(block: AgentConfigBlock): string | undefined {
  const title = (block as { title?: unknown }).title;
  return typeof title === 'string' ? title : undefined;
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
  onDelete,
  meta,
  showSpace,
  sourcePath,
  simple = false,
  environment,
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
  /** Ask for the agent to be deleted (a kortix.yaml writer, never a built-in agent). */
  onDelete?: () => void;
  /** The one muted line under the description. */
  meta: string;
  showSpace: boolean;
  sourcePath: string;
  /** The editor with `kortix_v2_ux` on: no card around a group. */
  simple?: boolean;
  /** The environment rows (`EnvironmentRows`), in Properties. Only a kortix.yaml writer gets them. */
  environment?: ReactNode;
}) {
  const t = useTranslations('agentSettings.general');
  const tSimple = useTranslations('sessionSimple');
  const tMyKortix = useTranslations('botPage.myKortix');
  // My Kortix's page says what My Kortix is, in plain words, as its one description.
  const explainMyKortix = builtin && isMyKortixAgentName(agent.name);
  const showMyKortixInfo = explainMyKortix && simple;
  const description = editor.oc.description ?? block.behavior?.description ?? agent.description ?? '';
  const color = editor.oc.color ?? undefined;
  const avatar = editor.oc.avatar ?? undefined;

  const handleAvatarChange = (next: BotAvatar) => {
    editor.setOc('avatar', next);
    if (next.color) editor.setOc('color', next.color);
  };

  const handleAvatarReset = () => {
    editor.setOc('avatar', undefined);
    editor.setOc('color', undefined);
  };

  const handleColorChange = (nextColor: string | undefined) => {
    editor.setOc('color', nextColor);
    if (avatar) {
      const updated: BotAvatar = { ...avatar };
      if (nextColor) updated.color = nextColor;
      else delete updated.color;
      editor.setOc('avatar', updated);
    }
  };

  return (
    <EditorSectionStyleProvider value={simple ? 'flush' : 'panel'}>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-10">
        <IdentityHero
          slug={agent.name}
          name={name}
          nameValue={draftTitle(block) ?? name}
          description={showMyKortixInfo ? tMyKortix('subtitle') : explainMyKortix ? tSimple('myKortixExplained') : description}
          color={color}
          avatar={avatar}
          builtin={builtin}
          meta={meta}
          editable={canEditIdentity}
          onName={(next) => editor.set('title' as keyof AgentConfigBlock, next as never)}
          onDescription={(next) => editor.setOc('description', next || undefined)}
          onColor={handleColorChange}
          onAvatar={handleAvatarChange}
          onResetAvatar={handleAvatarReset}
        />

        {showMyKortixInfo ? (
          <MyKortixGeneralInfo projectId={projectId} />
        ) : explainMyKortix ? null : builtin ? (
          <p className="text-muted-foreground text-sm text-pretty">{t('builtinNote', { name })}</p>
        ) : (
          // A link to the old Workspace row (`?tab=workspace`) scrolls to the environment row.
          <OverviewSettings
            agent={agent}
            config={config}
            block={block}
            editor={canEditSettings ? editor : undefined}
            showSpace={showSpace}
            sourcePath={sourcePath}
            projectId={projectId}
            identityElsewhere
            environment={environment}
            onDelete={onDelete}
          />
        )}
        <AgentFileScopeSection projectId={projectId} agentName={agent.name} agentLabel={name} />
      </div>
    </EditorSectionStyleProvider>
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
  avatar,
  builtin,
  meta,
  editable,
  onName,
  onDescription,
  onColor,
  onAvatar,
  onResetAvatar,
}: {
  slug: string;
  /** The name to show: trimmed, never blank. */
  name: string;
  /** The name field's value: the draft as typed, so a space or an empty field stays. */
  nameValue: string;
  description: string;
  color: string | undefined;
  avatar?: BotAvatar | undefined;
  builtin: boolean;
  meta: string;
  editable: boolean;
  onName: (next: string) => void;
  onDescription: (next: string) => void;
  onColor: (next: string | undefined) => void;
  onAvatar?: (next: BotAvatar) => void;
  onResetAvatar?: () => void;
}) {
  const t = useTranslations('agentSettings.general');
  const [editing, setEditing] = useState(false);
  const mark = (
    <BotMarkTile
      bot={{ bot_id: slug, color: color ?? null, avatar: avatar ?? null, builtin }}
      size={42}
      tile={64}
      interactive={!builtin && !editing}
    />
  );

  if (editing) {
    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault();
        setEditing(false);
      }
    };
    const avatarControl =
      !builtin && onAvatar ? (
        <PixelBotPicker slug={slug} color={color} avatar={avatar} onChange={onAvatar} onReset={onResetAvatar}>
          <button
            type="button"
            aria-label="Customize bot avatar"
            className="hover:bg-hover focus-visible:ring-ring relative inline-flex cursor-pointer items-center justify-center rounded-xl transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2"
          >
            {mark}
          </button>
        </PixelBotPicker>
      ) : (
        mark
      );
    return (
      <div className="flex items-start gap-4" data-testid="agent-identity-edit">
        {avatarControl}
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
          <div className="flex flex-wrap items-start justify-between gap-3">
            <AgentColorField value={color} onChange={onColor} />
            {!builtin && onAvatar ? (
              <PixelBotPicker slug={slug} color={color} avatar={avatar} onChange={onAvatar} onReset={onResetAvatar}>
                <Button type="button" variant="outline" size="sm">
                  <PaletteIcon className="size-4" />
                  Customize avatar
                </Button>
              </PixelBotPicker>
            ) : null}
          </div>
        </div>
        <Button variant="secondary" onClick={() => setEditing(false)}>
          {t('done')}
        </Button>
      </div>
    );
  }

  const heroMark = (
    <BotMarkTile
      bot={{ bot_id: slug, color: color ?? null, avatar: avatar ?? null, builtin }}
      size={42}
      tile={112}
      interactive={!builtin}
    />
  );
  const canPickAvatar = editable && !builtin && Boolean(onAvatar);

  return (
    <div
      className="bg-secondary relative flex flex-col items-center gap-5 rounded-2xl px-6 pt-10 pb-8"
      data-testid="agent-identity"
    >
      {(['left-4 top-4', 'right-4 top-4', 'left-4 bottom-4', 'right-4 bottom-4'] as const).map((spot) => (
        <span key={spot} aria-hidden className={cn('bg-background absolute size-2.5 rounded-full', spot)} />
      ))}
      {canPickAvatar && onAvatar ? (
        <PixelBotPicker
          slug={slug}
          color={color}
          avatar={avatar}
          onChange={onAvatar}
          onReset={onResetAvatar}
          align="center"
        >
          <button
            type="button"
            aria-label={'Change avatar'}
            title={'Change avatar'}
            className="focus-visible:ring-ring cursor-pointer rounded-2xl transition-transform duration-fast ease-out hover:scale-[1.03] focus-visible:outline-none focus-visible:ring-2 active:scale-[0.98]"
          >
            {heroMark}
          </button>
        </PixelBotPicker>
      ) : (
        heroMark
      )}
      <div className="flex max-w-full flex-col items-center gap-2">
        {editable ? (
          <button
            type="button"
            onClick={() => setEditing(true)}
            aria-label={t('edit')}
            className="group/name hover:bg-hover focus-visible:ring-ring flex max-w-full cursor-pointer items-center gap-2 rounded-xl bg-background/60 px-4 py-1.5 transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2"
          >
            <h2 className="text-foreground truncate text-2xl font-medium">{name}</h2>
            <PencilSimpleIcon className="text-muted-foreground group-hover/name:text-foreground size-4 shrink-0 transition-colors duration-fast" />
          </button>
        ) : (
          <h2 className="text-foreground truncate px-4 py-1.5 text-2xl font-medium">{name}</h2>
        )}
        {description ? (
          <p className="text-muted-foreground max-w-md text-center text-sm text-pretty">{description}</p>
        ) : null}
        {meta ? <p className="text-muted-foreground text-xs tabular-nums">{meta}</p> : null}
      </div>
    </div>
  );
}
