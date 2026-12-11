'use client';

import { modelRefToKey, type Bot } from '@kortix/sdk';
import { flattenModels, modelKeyToWire, modelProviderMode, useRuntimeProviders, useUpdateBot } from '@kortix/sdk/react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { errorToast } from '../../primitives/toast';
import { ModelSelector } from '../../session/models/model-selector';
import { BOT_SETTINGS_CARD, BotSettingsRow } from './bot-settings-section';
import { AGENT_COLORS } from '../../customize/agents/agent-overview';

/**
 * The agent colors a Bot may take: the same six the agent page's Color row
 * offers (`AGENT_COLORS`), in the same order, named for the `bots` catalog.
 */
export const BOT_COLORS = AGENT_COLORS.map((color) => ({
  ...color,
  name: color.name.replace(/^color/, '').toLowerCase(),
}));

const SWATCH = cn(
  'size-5 shrink-0 cursor-pointer rounded-sm',
  'ring-offset-background transition-[scale,box-shadow] duration-fast active:scale-[0.96]',
  'focus-visible:ring-ring/50 focus-visible:ring-2 focus-visible:outline-none disabled:cursor-default',
);
const SELECTED = 'ring-foreground ring-[1.5px] ring-offset-2';

/**
 * Color and Model, one card in the General pane. Each saves at once through
 * `useUpdateBot` (the agent's `color` and model pin in kortix.yaml): the new
 * value shows before the server answers, and a refusal puts the old one back.
 */
export function BotGeneralRows({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('bots.modal');
  const update = useUpdateBot(projectId);
  const saveModel = (model: string | null) => update.mutate({ botId: bot.bot_id, input: { model } }, { onError: () => errorToast(t('saveFailed')) });
  // A color save settles through its own promise: a save-on-close runs after unmount, where `mutate` callbacks never fire.
  const saveColor = (color: string | null, settled: () => void) => {
    update
      .mutateAsync({ botId: bot.bot_id, input: { color } })
      .catch(() => errorToast(t('saveFailed')))
      .finally(settled);
  };

  return (
    <div className={BOT_SETTINGS_CARD}>
      <BotSettingsRow label={t('color')} description={t('colorHint')}>
        <BotColorSwatches value={bot.color ?? null} onChange={saveColor} />
      </BotSettingsRow>
      <BotModelRow model={bot.model ?? null} onChange={saveModel} />
    </div>
  );
}

/**
 * The next radio of a group for an arrow key (wrapping, RTL-aware), or null
 * for any other key: Left/Up go back, Right/Down go on, Home and End jump.
 */
export function radioStep(key: string, index: number, count: number, rtl = false): number | null {
  if (count === 0) return null;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const back = key === 'ArrowUp' || key === (rtl ? 'ArrowRight' : 'ArrowLeft');
  const on = key === 'ArrowDown' || key === (rtl ? 'ArrowLeft' : 'ArrowRight');
  if (!back && !on) return null;
  return (index + (on ? 1 : -1) + count) % count;
}

/** How long the color swatches wait after the last arrow key before they save. */
export const COLOR_SAVE_DELAY_MS = 500;

/**
 * One save for a run of picks. `later` waits `delay` after the last pick,
 * `now` saves at once, `flush` saves a waiting pick at once (or nothing).
 * Each save writes kortix.yaml, so arrowing across six swatches must write
 * once, not six times. Timers are injectable for tests.
 */
export function createPickSaver<T>(
  save: (value: T) => void,
  delay = COLOR_SAVE_DELAY_MS,
  timers: { set: (run: () => void, ms: number) => unknown; clear: (handle: unknown) => void } = {
    set: (run, ms) => setTimeout(run, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
) {
  let timer: unknown;
  let pending: { value: T } | null = null;
  const flush = () => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    if (!pending) return;
    const { value } = pending;
    pending = null;
    save(value);
  };
  return {
    later(value: T) {
      pending = { value };
      if (timer !== undefined) timers.clear(timer);
      timer = timers.set(flush, delay);
    },
    now(value: T) {
      pending = { value };
      flush();
    },
    flush,
  };
}

/**
 * None, then the six accents, as one radio group: one tab stop (the checked
 * swatch), and the arrow keys move to the next swatch and check it, as a
 * radio group does. The checked swatch is local first: arrow keys save once,
 * `COLOR_SAVE_DELAY_MS` after the last one; a click, Space or Enter saves at
 * once; closing the pane saves a waiting pick. A custom hex is the checked
 * radio until another one is picked.
 */
function BotColorSwatches({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (next: string | null, settled: () => void) => void;
}) {
  const t = useTranslations('bots.modal');
  const saved = value?.toLowerCase() ?? null;
  // The pick not yet saved, or saved and not yet answered: it shows as checked over the saved value.
  const [local, setLocal] = useState<{ value: string | null } | null>(null);
  const current = local ? local.value : saved;
  const latest = useRef({ saved, onChange });
  useEffect(() => {
    latest.current = { saved, onChange };
  });
  const saver = useRef<ReturnType<typeof createPickSaver<string | null>> | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const next = createPickSaver<string | null>((value) => {
      // A later pick may be waiting by now: only this pick's own answer clears it. After unmount there is no pick to clear.
      const settled = () => {
        if (mounted.current) setLocal((shown) => (shown && shown.value === value ? null : shown));
      };
      if (value === latest.current.saved) settled();
      else latest.current.onChange(value, settled);
    });
    saver.current = next;
    // Closing the pane saves a waiting pick.
    return () => {
      next.flush();
      mounted.current = false;
    };
  }, []);
  const named = BOT_COLORS.some((color) => color.hex === saved);
  const options: { value: string | null; label: string; className: string }[] = [
    { value: null, label: t('colorNone'), className: 'bg-muted-foreground' },
    ...BOT_COLORS.map((color) => ({ value: color.hex, label: t(`colors.${color.name}`), className: color.token })),
  ];
  const pick = (next: string | null, wait: boolean) => {
    setLocal({ value: next });
    if (wait) saver.current?.later(next);
    else saver.current?.now(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
    const index = radios.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const next = radioStep(event.key, index, radios.length, rtl);
    if (next === null) return;
    event.preventDefault();
    const radio = radios[next];
    if (!radio) return;
    radio.focus();
    // Past the options: the custom-hex swatch, which is the saved value.
    pick(next < options.length ? (options[next]?.value ?? null) : saved, true);
  };
  return (
    <div role="radiogroup" aria-label={t('color')} className="flex items-center gap-1.5" onKeyDown={onKeyDown}>
      {options.map((option) => {
        const checked = option.value === current;
        return (
          <button
            key={option.value ?? 'none'}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={option.label}
            tabIndex={checked ? 0 : -1}
            onClick={() => pick(option.value, false)}
            className={cn(SWATCH, option.className, checked && SELECTED)}
          />
        );
      })}
      {/* A hex set elsewhere (the agent page's picker) shows as its own checked swatch, so the row never hides it. */}
      {saved && !named ? (
        <button
          type="button"
          role="radio"
          aria-checked={current === saved}
          aria-label={t('colorCustom')}
          tabIndex={current === saved ? 0 : -1}
          onClick={() => pick(saved, false)}
          style={{ backgroundColor: saved }}
          className={cn(SWATCH, current === saved ? 'cursor-default' : undefined, current === saved && SELECTED)}
        />
      ) : null}
    </div>
  );
}

/**
 * The model the Bot runs on: the agent's model pin, or the workspace default.
 * The picker is the agent page's (`ModelSelector`); "Use default" clears the pin.
 */
function BotModelRow({ model, onChange }: { model: string | null; onChange: (next: string | null) => void }) {
  const t = useTranslations('bots.modal');
  const { data: providers } = useRuntimeProviders();
  const models = useMemo(() => flattenModels(providers, { providerMode: modelProviderMode(providers) }), [providers]);
  const pinned = model ? modelRefToKey(model) : null;
  return (
    <BotSettingsRow
      label={t('model')}
      description={
        pinned ? (
          <>
            {t('modelPinned')} ·{' '}
            <button
              type="button"
              onClick={() => onChange(null)}
              className="text-foreground decoration-border hover:decoration-foreground focus-visible:ring-ring duration-fast rounded-sm underline underline-offset-4 transition-colors outline-none focus-visible:ring-2"
            >
              {t('modelUseDefault')}
            </button>
          </>
        ) : (
          t('modelDefaultHint')
        )
      }
    >
      <ModelSelector
        models={models}
        providers={providers}
        selectedModel={pinned}
        unsetLabel={t('modelDefault')}
        triggerVariant="secondary"
        onSelect={(next) => {
          const wire = next ? modelKeyToWire(next) : null;
          if (wire !== model) onChange(wire);
        }}
      />
    </BotSettingsRow>
  );
}
