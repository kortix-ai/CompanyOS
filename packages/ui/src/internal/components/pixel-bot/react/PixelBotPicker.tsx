'use client';

import { PROJECT_GLYPH_GROUPS, type BotAvatar, type PixelBotShapeId } from '@kortix/shared';
import { MagnifyingGlassIcon, ShuffleIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { Button } from '../../../../primitives/button';
import { Input } from '../../../../primitives/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../../../primitives/popover';
import { Tabs, TabsList, TabsTrigger } from '../../../../primitives/tabs';
import { loadGlyphPaths } from '../../../../primitives/glyph-face';
import { cn } from '../../../lib/utils';
import {
  PIXEL_BOT_BUILTIN_ICON_META,
  PIXEL_BOT_ICON_FRAME_SHELLS,
  PIXEL_BOT_SHELLS,
  PIXEL_BOT_SWATCHES,
  resolvePixelBotConfig,
  type ResolvedPixelBotConfig,
} from '../core';
import { PixelBotAvatar } from './PixelBotAvatar';

type PickerTab = 'bots' | 'icons';

const TILE_CLASS =
  'flex cursor-pointer items-center justify-center rounded-lg transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/**
 * The avatar picker: two tabs and one color row.
 *
 * - `Bots`: all 40 pixel shells, each drawn in the current color.
 * - `Icons`: a searchable icon grid shown on one of 6 frame shells.
 * - The color row under both tabs, with a custom color well at its end.
 *
 * Shuffle picks a random shell and color. Every pick writes `onChange` at once.
 */
export function PixelBotCustomizer({
  slug,
  color,
  avatar,
  onChange,
  onClose,
  className,
}: {
  slug: string;
  color?: string | null;
  avatar?: BotAvatar | null;
  /** Emits the updated `BotAvatar` (its `color` included). */
  onChange: (next: BotAvatar) => void;
  /** Kept for callers; the picker has no reset control. */
  onReset?: () => void;
  /** Shows a close button in the header. */
  onClose?: () => void;
  className?: string;
}) {
  const resolved: ResolvedPixelBotConfig = useMemo(
    () => resolvePixelBotConfig(slug, color, avatar),
    [slug, color, avatar],
  );

  const [tab, setTab] = useState<PickerTab>(resolved.displayMode === 'icon' ? 'icons' : 'bots');
  const [iconQuery, setIconQuery] = useState('');
  const [phosphorPaths, setPhosphorPaths] = useState<Readonly<Record<string, string>> | null>(null);

  // Load the Phosphor paths only when the Icons tab opens.
  useEffect(() => {
    if (tab !== 'icons' || phosphorPaths) return;
    let alive = true;
    void loadGlyphPaths().then((loaded) => {
      if (alive) setPhosphorPaths(loaded);
    });
    return () => {
      alive = false;
    };
  }, [tab, phosphorPaths]);

  const patch = (updates: Partial<BotAvatar>) => {
    onChange({
      kind: 'pixel-bot',
      shape: resolved.shape,
      color: resolved.color,
      finish: resolved.finish,
      grid_size: resolved.gridSize,
      led_color: resolved.ledColor,
      display_mode: resolved.displayMode,
      eye_style: resolved.eyeStyle,
      work_style: resolved.workStyle,
      icon_name: resolved.iconName,
      ...avatar,
      ...updates,
    });
  };

  const normalizedQuery = iconQuery.trim().toLowerCase();

  const filteredBuiltinIcons = useMemo(() => {
    if (!normalizedQuery) return PIXEL_BOT_BUILTIN_ICON_META;
    return PIXEL_BOT_BUILTIN_ICON_META.filter(
      (ic) => ic.id.includes(normalizedQuery) || ic.label.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const filteredPhosphorNames = useMemo(() => {
    if (!phosphorPaths) return [];
    const results: string[] = [];
    for (const group of PROJECT_GLYPH_GROUPS) {
      if (group.label === 'Kortix' || group.label === 'Brand') continue;
      const groupMatch = normalizedQuery.length > 0 && group.label.toLowerCase().includes(normalizedQuery);
      for (const name of group.names) {
        if (!Object.hasOwn(phosphorPaths, name)) continue;
        if (!normalizedQuery || groupMatch || name.toLowerCase().includes(normalizedQuery)) {
          results.push(name);
          if (results.length >= 200) return results;
        }
      }
    }
    return results;
  }, [phosphorPaths, normalizedQuery]);

  const handleShuffle = () => {
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
    const color = pick(PIXEL_BOT_SWATCHES.slice(0, 10));
    if (tab === 'icons') {
      patch({ shape: pick(PIXEL_BOT_ICON_FRAME_SHELLS).id, color, display_mode: 'icon' });
    } else {
      patch({ shape: pick(PIXEL_BOT_SHELLS).id, color, display_mode: 'eyes' });
    }
  };

  const shellAvatar = (shape: PixelBotShapeId, mode: 'eyes' | 'icon'): BotAvatar => ({
    ...avatar,
    kind: 'pixel-bot',
    shape,
    color: resolved.color,
    finish: resolved.finish,
    grid_size: 24,
    led_color: resolved.ledColor,
    display_mode: mode,
    eye_style: resolved.eyeStyle,
    icon_name: resolved.iconName,
  });

  const pickIcon = (name: string) => {
    const keepFrame = PIXEL_BOT_ICON_FRAME_SHELLS.some((frame) => frame.id === resolved.shape);
    patch({
      display_mode: 'icon',
      icon_name: name,
      ...(keepFrame ? {} : { shape: PIXEL_BOT_ICON_FRAME_SHELLS[0]!.id }),
    });
  };

  const iconButton = (key: string, label: string, glyph: ReactNode) => {
    const active = resolved.displayMode === 'icon' && resolved.iconName === key;
    return (
      <button
        key={key}
        type="button"
        aria-pressed={active}
        aria-label={label}
        title={label}
        onClick={() => pickIcon(key)}
        className={cn(
          TILE_CLASS,
          'size-8',
          active ? 'bg-active text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
        )}
      >
        {glyph}
      </button>
    );
  };

  const customColor = !PIXEL_BOT_SWATCHES.some((hex) => hex.toLowerCase() === resolved.color.toLowerCase());

  return (
    <div className={cn('flex w-full flex-col', className)} data-testid="pixel-bot-customizer">
      <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-2">
        <Tabs value={tab} onValueChange={(v) => setTab(v as PickerTab)}>
          <TabsList type="secondary" size="sm">
            <TabsTrigger value="bots">Bots</TabsTrigger>
            <TabsTrigger value="icons">Icons</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-0.5">
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Shuffle" title="Shuffle" onClick={handleShuffle}>
            <ShuffleIcon className="size-4" />
          </Button>
          {onClose ? (
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Close" title="Close" onClick={onClose}>
              <XIcon className="size-4" />
            </Button>
          ) : null}
        </div>
      </div>

      {tab === 'bots' ? (
        <div
          className="grid max-h-[232px] grid-cols-6 gap-1 overflow-y-auto px-3 pb-2"
          role="radiogroup"
          aria-label="Bot shape"
        >
          {PIXEL_BOT_SHELLS.map((sh) => {
            const selected = resolved.displayMode !== 'icon' && resolved.shape === sh.id;
            return (
              <button
                key={sh.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={sh.name}
                title={sh.name}
                onClick={() => patch({ shape: sh.id, display_mode: 'eyes' })}
                className={cn(TILE_CLASS, 'aspect-square', selected ? 'bg-active' : 'hover:bg-hover')}
              >
                <PixelBotAvatar slug={slug} color={resolved.color} avatar={shellAvatar(sh.id, 'eyes')} size={40} animated={false} />
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col gap-2 px-3 pb-2">
          <div className="relative flex items-center">
            <MagnifyingGlassIcon className="text-muted-foreground pointer-events-none absolute left-2.5 size-3.5" />
            <Input
              value={iconQuery}
              onChange={(e) => setIconQuery(e.target.value)}
              placeholder="Search icons"
              aria-label="Search icons"
              className="pl-8"
            />
          </div>
          <div className="grid h-[168px] grid-cols-9 content-start gap-0.5 overflow-y-auto">
            {filteredBuiltinIcons.map((ic) =>
              iconButton(
                ic.id,
                ic.label,
                <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="square" strokeLinejoin="miter">
                  <path d={ic.path} />
                </svg>,
              ),
            )}
            {filteredPhosphorNames.map((name) => {
              const pathD = phosphorPaths?.[name];
              if (!pathD) return null;
              return iconButton(
                name,
                name,
                <svg viewBox="0 0 256 256" className="size-4" fill="currentColor">
                  <path d={pathD} />
                </svg>,
              );
            })}
            {!phosphorPaths ? (
              <p className="text-muted-foreground col-span-full py-2 text-center text-xs">Loading icons…</p>
            ) : filteredBuiltinIcons.length === 0 && filteredPhosphorNames.length === 0 ? (
              <p className="text-muted-foreground col-span-full py-2 text-center text-xs">No matching icons</p>
            ) : null}
          </div>
          <div className="flex items-center justify-between gap-1" role="radiogroup" aria-label="Icon frame">
            {PIXEL_BOT_ICON_FRAME_SHELLS.map((frame) => {
              const active = resolved.displayMode === 'icon' && resolved.shape === frame.id;
              return (
                <button
                  key={frame.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={frame.name}
                  title={frame.name}
                  onClick={() => patch({ shape: frame.id as PixelBotShapeId, display_mode: 'icon' })}
                  className={cn(TILE_CLASS, 'size-10', active ? 'bg-active' : 'hover:bg-hover')}
                >
                  <PixelBotAvatar slug={slug} color={resolved.color} avatar={shellAvatar(frame.id, 'icon')} size={30} animated={false} />
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="border-border flex items-center justify-between gap-1 border-t px-3 py-2.5" role="radiogroup" aria-label="Color">
        {PIXEL_BOT_SWATCHES.map((hex) => {
          const active = resolved.color.toLowerCase() === hex.toLowerCase();
          return (
            <button
              key={hex}
              type="button"
              role="radio"
              aria-checked={active}
              aria-label={hex}
              onClick={() => patch({ color: hex })}
              style={{ backgroundColor: hex }}
              className={cn(
                'size-5 shrink-0 cursor-pointer rounded-full transition-transform duration-fast ease-out hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                active && 'ring-foreground ring-offset-popover ring-2 ring-offset-2',
              )}
            />
          );
        })}
        <label
          aria-label="Custom color"
          title="Custom color"
          className={cn(
            'relative size-5 shrink-0 cursor-pointer rounded-full transition-transform duration-fast ease-out hover:scale-110',
            customColor && 'ring-foreground ring-offset-popover ring-2 ring-offset-2',
          )}
          style={{
            background: customColor
              ? resolved.color
              : 'conic-gradient(#ef4444, #f59e0b, #84cc16, #14b8a6, #3b82f6, #a855f7, #ef4444)',
          }}
        >
          <input
            type="color"
            value={resolved.color}
            onChange={(e) => patch({ color: e.target.value.toLowerCase() })}
            className="absolute inset-0 cursor-pointer opacity-0"
          />
        </label>
      </div>
    </div>
  );
}

/** A popover around `PixelBotCustomizer`, opened by its child (the avatar). */
export function PixelBotPicker({
  slug,
  color,
  avatar,
  onChange,
  onReset,
  children,
  align = 'center',
  side = 'bottom',
}: {
  slug: string;
  color?: string | null;
  avatar?: BotAvatar | null;
  onChange: (next: BotAvatar) => void;
  onReset?: () => void;
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'right' | 'bottom' | 'left';
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align={align} side={side} className="w-[316px] overflow-hidden p-0">
        <PixelBotCustomizer
          slug={slug}
          color={color}
          avatar={avatar}
          onChange={onChange}
          onReset={onReset}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
