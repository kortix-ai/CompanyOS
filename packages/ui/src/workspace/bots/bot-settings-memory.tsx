'use client';

import { ApiError, type Bot } from '@kortix/sdk';
import { useAddBotMemoryNote, useWorkspaceMemoryLayer, useWorkspaceMemoryPages } from '@kortix/sdk/react';
import { useId, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { Tabs, TabsList, TabsTrigger } from '../../primitives/tabs';
import { Textarea } from '../../primitives/textarea';
import { successToast } from '../../primitives/toast';
import { MemoryView } from '../memory/memory-view';
import { BotSettingsSection } from './bot-settings-section';

/** `shared`: everyone who uses the Bot reads it, people who configure it write it. `mine`: the viewer's own. */
export type BotMemoryScope = 'shared' | 'mine';

/**
 * The memory layer key of one of a Bot's two memories, for the memory hooks
 * and `RememberPopover`; null when the API did not send keys (an older API).
 */
export function botMemoryLayerKey(bot: Pick<Bot, 'memory_layer_keys'>, scope: BotMemoryScope): string | null {
  const keys = bot.memory_layer_keys as Bot['memory_layer_keys'] | undefined;
  return (scope === 'shared' ? keys?.bot : keys?.mine) ?? null;
}

/** The API's cap on a note (`MEMORY_LIMITS.note_chars`). */
const NOTE_MAX = 1000;

type Failure = 'secret' | 'readOnly' | 'forbidden' | 'failed';
const FAILURE_BY_CODE: Record<string, Failure> = { secret_detected: 'secret', layer_read_only: 'readOnly', forbidden: 'forbidden' };

/**
 * Memory: "Shared" (what the Bot knows for everyone who uses it) or "Only
 * you" (what it keeps about the viewer). Under the switch, a box to remember
 * one sentence, then the pages, which open in place with a way back.
 */
export function BotSettingsMemory({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage.settings');
  const [scope, setScope] = useState<BotMemoryScope>('shared');
  const layerKey = botMemoryLayerKey(bot, scope);
  const scopeToggle = (
    <Tabs value={scope} onValueChange={(next) => setScope(next as BotMemoryScope)}>
      <TabsList variant="secondary" size="xs">
        <TabsTrigger value="shared">{t('memoryShared')}</TabsTrigger>
        <TabsTrigger value="mine">{t('memoryMine')}</TabsTrigger>
      </TabsList>
    </Tabs>
  );
  return (
    <BotSettingsSection title={t('memory')} action={scopeToggle}>
      <p className="text-muted-foreground text-xs text-pretty">{scope === 'shared' ? t('memorySharedHint', { name: bot.name }) : t('memoryMineHint', { name: bot.name })}</p>
      {layerKey ? <MemoryLayer key={layerKey} projectId={projectId} bot={bot} scope={scope} layerKey={layerKey} /> : null}
    </BotSettingsSection>
  );
}

function MemoryLayer({ projectId, bot, scope, layerKey }: { projectId: string; bot: Bot; scope: BotMemoryScope; layerKey: string }) {
  const t = useTranslations('botPage.settings');
  const tPage = useTranslations('botPage');
  const layer = useWorkspaceMemoryLayer(projectId, layerKey);
  const pages = useWorkspaceMemoryPages(projectId, layerKey);

  if ((layer.isError && !layer.data) || (pages.isError && !pages.data)) {
    return (
      <ErrorState
        size="sm"
        title={t('memoryLoadFailed')}
        action={
          <Button variant="outline" size="sm" onClick={() => void Promise.all([layer.refetch(), pages.refetch()])}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  if (!layer.data || !pages.data) {
    return (
      <div aria-busy className="flex justify-center py-6">
        <Loading className="size-5" />
      </div>
    );
  }
  const canWrite = layer.data.can_write && !layer.data.read_only;
  return (
    <div className="space-y-3">
      {canWrite ? <NoteComposer projectId={projectId} bot={bot} scope={scope} /> : null}
      {pages.data.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t('memoryEmpty')}</p>
      ) : (
        // The page list, and a page in place of it once opened: the panel is too narrow for both.
        <div className="flex h-96 min-h-0 overflow-hidden rounded-lg border">
          <MemoryView projectId={projectId} layerKey={layerKey} place={bot.name} />
        </div>
      )}
    </div>
  );
}

/** One sentence for the Bot's memory, in the prompt input's shape. Enter saves; Shift+Enter starts a new line. */
function NoteComposer({ projectId, bot, scope }: { projectId: string; bot: Bot; scope: BotMemoryScope }) {
  const t = useTranslations('botPage.settings');
  const hintId = useId();
  const add = useAddBotMemoryNote(projectId, bot);
  const [text, setText] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);

  const save = () => {
    const note = text.trim();
    if (!note || add.isPending) return;
    // `mutateAsync`: the first note turns the empty line into the page list, and
    // TanStack drops the call-time callbacks of a caller that re-rendered away.
    add.mutateAsync({ scope: scope === 'shared' ? 'bot' : 'mine', text: note }).then(
      () => {
        setText('');
        successToast(t('memorySaved'));
      },
      (err) => setFailure((err instanceof ApiError && err.code && FAILURE_BY_CODE[err.code]) || 'failed'),
    );
  };

  return (
    <form
      className="bg-popover has-[:focus-visible]:border-ring duration-fast rounded-lg border transition-colors"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <Textarea
        value={text}
        maxLength={NOTE_MAX}
        minHeight={64}
        maxHeight={200}
        aria-label={t('memoryNoteLabel')}
        aria-invalid={failure ? true : undefined}
        aria-describedby={failure ? hintId : undefined}
        placeholder={t('memoryNotePlaceholder', { name: bot.name })}
        className="rounded-none border-0 bg-transparent px-3 pt-3 font-normal shadow-none focus:ring-0 focus-visible:ring-0"
        onChange={(event) => {
          setText(event.target.value);
          setFailure(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            save();
          }
        }}
      />
      <div className="flex items-center justify-between gap-3 px-3 pb-2.5">
        <p id={hintId} role={failure ? 'alert' : undefined} className="text-destructive min-w-0 text-xs">
          {failure ? t(`memoryFailure.${failure}`) : null}
        </p>
        <Button type="submit" size="sm" disabled={!text.trim() || add.isPending} aria-busy={add.isPending || undefined}>
          {add.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
          {t('memoryRemember')}
        </Button>
      </div>
    </form>
  );
}
