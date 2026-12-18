'use client';

import {
  PROJECT_GLYPH_GROUPS,
  isProjectGlyphName,
  normalizePixelBotHex,
  type BotAvatar,
  type PixelBotEyeStyle,
  type PixelBotFinish,
  type PixelBotGridSize,
  type PixelBotShapeId,
  type PixelBotWorkStyle,
} from '@kortix/shared';
import {
  ArrowCounterClockwiseIcon,
  DownloadSimpleIcon,
  EyedropperIcon,
  MagnifyingGlassIcon,
  PlayIcon,
  ShuffleIcon,
  StackIcon,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { Button } from '../../../../primitives/button';
import { Input } from '../../../../primitives/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../../../primitives/popover';
import { Tabs, TabsList, TabsTrigger } from '../../../../primitives/tabs';
import { glyphPathData, loadGlyphPaths } from '../../../../primitives/glyph-face';
import { cn } from '../../../lib/utils';
import {
  PIXEL_BOT_BUILTIN_ICON_META,
  PIXEL_BOT_EYE_META,
  PIXEL_BOT_FINISH_META,
  PIXEL_BOT_GRID_SIZES,
  PIXEL_BOT_ICON_FRAME_SHELLS,
  PIXEL_BOT_LED_META,
  PIXEL_BOT_SHELLS,
  PIXEL_BOT_SWATCHES,
  PIXEL_BOT_WORK_META,
  exportPixelBotPngDataUrl,
  getPixelBotShell,
  resolvePixelBotConfig,
  type PixelBotStatus,
  type ResolvedPixelBotConfig,
} from '../core';
import { PixelBotAvatar } from './PixelBotAvatar';

type PickerTab = 'bots' | 'style' | 'icons';
type ShapePack = 'pack1' | 'pack2' | 'all';

const CHIP_BASE =
  'inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function chipClass(active: boolean): string {
  return cn(
    CHIP_BASE,
    active
      ? 'bg-active text-foreground ring-1 ring-ring'
      : 'bg-secondary text-muted-foreground hover:bg-hover hover:text-foreground',
  );
}

/**
 * Full Sculptured Pixel Bot customizer panel.
 *
 * Tabs:
 * - `Bots`: all 40 original pixel silhouettes (Pack 1, Pack 2, All 40)
 * - `Style`: 6 finishes (5× 3D sculpt + `Flat 2D`), pixel density (`20..36`),
 *   8 idle eye expressions, 4 working animations, and 6 LED glow presets
 * - `Icons`: built-in crisp pixel icons + searchable Kortix Phosphor glyph
 *   catalog rendered inside 6 swappable bot shell frames
 *
 * Shared bottom color bar: 12 curated swatches, custom `#rrggbb` input,
 * system color picker, and optional Reset.
 */
export function PixelBotCustomizer({
  slug,
  color,
  avatar,
  onChange,
  onReset,
  className,
}: {
  slug: string;
  color?: string | null;
  avatar?: BotAvatar | null;
  /** Emits the updated `BotAvatar` (and synced `color` when changed). */
  onChange: (next: BotAvatar) => void;
  /** Optional reset handler to restore the deterministic slug default. */
  onReset?: () => void;
  className?: string;
}) {
  const resolved: ResolvedPixelBotConfig = useMemo(
    () => resolvePixelBotConfig(slug, color, avatar),
    [slug, color, avatar],
  );
  const currentShell = useMemo(() => getPixelBotShell(resolved.shape), [resolved.shape]);

  const [tab, setTab] = useState<PickerTab>(resolved.displayMode === 'icon' ? 'icons' : 'bots');
  const [pack, setPack] = useState<ShapePack>(currentShell.pack === 2 ? 'pack2' : 'pack1');
  const [previewStatus, setPreviewStatus] = useState<PixelBotStatus>('idle');
  const [exploded, setExploded] = useState(false);
  const [iconQuery, setIconQuery] = useState('');
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [phosphorPaths, setPhosphorPaths] = useState<Readonly<Record<string, string>> | null>(null);

  // Lazy-load the ~760 Phosphor SVG paths only when the user opens the Icons tab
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
    const next: BotAvatar = {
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
    };
    onChange(next);
  };

  const visibleShapes = useMemo(() => {
    if (pack === 'all') return PIXEL_BOT_SHELLS;
    const targetPack = pack === 'pack1' ? 1 : 2;
    return PIXEL_BOT_SHELLS.filter((s) => s.pack === targetPack);
  }, [pack]);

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
          if (results.length >= 160) return results;
        }
      }
    }
    return results;
  }, [phosphorPaths, normalizedQuery]);

  const handleRandomize = () => {
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
    const randomShell = pick(PIXEL_BOT_SHELLS);
    const randomFinish = pick(PIXEL_BOT_FINISH_META).id;
    const randomEye = pick(PIXEL_BOT_EYE_META).id;
    const randomWork = pick(PIXEL_BOT_WORK_META).id;
    const randomLed = pick(PIXEL_BOT_LED_META).id;
    const randomColor = pick(PIXEL_BOT_SWATCHES.slice(0, 10));
    setPack(randomShell.pack === 2 ? 'pack2' : 'pack1');
    patch({
      shape: randomShell.id,
      color: randomColor,
      finish: randomFinish,
      eye_style: randomEye,
      work_style: randomWork,
      led_color: randomLed,
      display_mode: tab === 'icons' ? 'icon' : 'eyes',
    });
  };

  const handleExportPng = () => {
    const iconPath256 =
      resolved.displayMode === 'icon' && isProjectGlyphName(resolved.iconName)
        ? glyphPathData(resolved.iconName) ?? phosphorPaths?.[resolved.iconName] ?? null
        : null;
    const dataUrl = exportPixelBotPngDataUrl(resolved, {
      size: 256,
      status: previewStatus,
      iconPath256,
    });
    if (!dataUrl || typeof document === 'undefined') return;
    const link = document.createElement('a');
    link.href = dataUrl;
    link.download = `${slug || 'agent'}-${resolved.shape}-${resolved.finish}.png`;
    link.click();
  };

  const commitHex = (raw: string) => {
    const hex = normalizePixelBotHex(raw.startsWith('#') ? raw : `#${raw}`);
    if (hex) patch({ color: hex });
    setHexDraft(null);
  };

  const finishMeta = PIXEL_BOT_FINISH_META.find((m) => m.id === resolved.finish) ?? PIXEL_BOT_FINISH_META[0]!;

  return (
    <div className={cn('flex w-full flex-col gap-3', className)} data-testid="pixel-bot-customizer">
      {/* ── Live Interactive Preview Strip ── */}
      <div className="bg-secondary flex items-center gap-3 rounded-lg p-2.5">
        <div className="bg-popover flex size-[76px] shrink-0 items-center justify-center rounded-lg">
          <PixelBotAvatar
            slug={slug}
            color={resolved.color}
            avatar={avatar}
            status={previewStatus}
            size={64}
            interactive
            explodeSpread={exploded ? 0.65 : 0}
            orbitX={exploded ? 14 : 0}
            orbitY={exploded ? -24 : 0}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="min-w-0">
            <p className="text-foreground truncate text-sm font-medium">{currentShell.name}</p>
            <p className="text-muted-foreground truncate text-xs">
              {finishMeta.label} · {resolved.gridSize}×{resolved.gridSize}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant={previewStatus === 'working' ? 'secondary' : 'ghost'}
              aria-pressed={previewStatus === 'working'}
              onClick={() => setPreviewStatus((s) => (s === 'working' ? 'idle' : 'working'))}
            >
              <PlayIcon className="size-3.5" />
              {previewStatus === 'working' ? 'Working' : 'Idle'}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={exploded ? 'secondary' : 'ghost'}
              aria-pressed={exploded}
              aria-label="Inspect 3D layers"
              onClick={() => setExploded((v) => !v)}
            >
              <StackIcon className="size-3.5" />
              3D
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Randomize avatar"
              onClick={handleRandomize}
            >
              <ShuffleIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Export PNG"
              onClick={handleExportPng}
            >
              <DownloadSimpleIcon className="size-3.5" />
            </Button>
          </div>
        </div>
      </div>

      {/* ── Single Tab Bar: Bots | Style | Icons ── */}
      <Tabs value={tab} onValueChange={(v) => setTab(v as PickerTab)}>
        <TabsList type="secondary" size="sm" className="w-full">
          <TabsTrigger value="bots" className="flex-1">
            Bots
          </TabsTrigger>
          <TabsTrigger value="style" className="flex-1">
            Style
          </TabsTrigger>
          <TabsTrigger value="icons" className="flex-1">
            Icons
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {/* ── TAB 1: 40 PIXEL BOT SHAPES ── */}
      {tab === 'bots' ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1" role="group" aria-label="Shape pack">
              {(
                [
                  ['pack1', 'Pack 1'],
                  ['pack2', 'Pack 2'],
                  ['all', 'All 40'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={pack === id}
                  onClick={() => setPack(id)}
                  className={chipClass(pack === id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="text-muted-foreground text-xs tabular-nums">{visibleShapes.length} shapes</span>
          </div>

          <div
            className="grid max-h-[212px] grid-cols-5 gap-1.5 overflow-y-auto p-0.5"
            role="radiogroup"
            aria-label="Bot silhouette"
          >
            {visibleShapes.map((sh) => {
              const selected = resolved.shape === sh.id;
              return (
                <button
                  key={sh.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={sh.name}
                  title={`${sh.num} · ${sh.name} — ${sh.detail}`}
                  onClick={() => patch({ shape: sh.id })}
                  className={cn(
                    'flex cursor-pointer flex-col items-center justify-center rounded-lg p-1.5 transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected ? 'bg-active ring-1 ring-ring' : 'bg-secondary hover:bg-hover',
                  )}
                >
                  <PixelBotAvatar
                    slug={slug}
                    color={resolved.color}
                    avatar={{
                      ...avatar,
                      shape: sh.id,
                      color: resolved.color,
                      finish: resolved.finish,
                      grid_size: 24,
                      led_color: resolved.ledColor,
                      display_mode: resolved.displayMode,
                      eye_style: resolved.eyeStyle,
                      icon_name: resolved.iconName,
                    }}
                    size={42}
                    animated={false}
                  />
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* ── TAB 2: 2D / 3D FINISH, PIXELS, EYES, WORKING, LED ── */}
      {tab === 'style' ? (
        <div className="flex max-h-[246px] flex-col gap-3 overflow-y-auto pr-0.5">
          {/* 2D / 3D Pixel Sculpt Finish */}
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs font-medium">Sculpt finish (2D &amp; 3D)</span>
            <div className="flex flex-wrap gap-1">
              {PIXEL_BOT_FINISH_META.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={resolved.finish === item.id}
                  title={item.note}
                  onClick={() => patch({ finish: item.id as PixelBotFinish })}
                  className={chipClass(resolved.finish === item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {/* Pixel Grid Density */}
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs font-medium">Pixel grid</span>
            <div className="flex flex-wrap gap-1">
              {PIXEL_BOT_GRID_SIZES.map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-pressed={resolved.gridSize === n}
                  onClick={() => patch({ grid_size: n as PixelBotGridSize })}
                  className={cn(chipClass(resolved.gridSize === n), 'tabular-nums')}
                >
                  {n}×{n}
                </button>
              ))}
            </div>
          </div>

          {/* Idle Eye Expression */}
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs font-medium">Eyes</span>
            <div className="flex flex-wrap gap-1">
              {PIXEL_BOT_EYE_META.map((eye) => {
                const active = resolved.displayMode === 'eyes' && resolved.eyeStyle === eye.id;
                return (
                  <button
                    key={eye.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setPreviewStatus('idle');
                      patch({ display_mode: 'eyes', eye_style: eye.id as PixelBotEyeStyle });
                    }}
                    className={chipClass(active)}
                  >
                    {eye.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Working Animation */}
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs font-medium">Working animation</span>
            <div className="flex flex-wrap gap-1">
              {PIXEL_BOT_WORK_META.map((work) => (
                <button
                  key={work.id}
                  type="button"
                  aria-pressed={resolved.workStyle === work.id}
                  onClick={() => {
                    setPreviewStatus('working');
                    patch({ work_style: work.id as PixelBotWorkStyle });
                  }}
                  className={chipClass(resolved.workStyle === work.id)}
                >
                  {work.label}
                </button>
              ))}
            </div>
          </div>

          {/* LED Glow Color */}
          <div className="flex flex-col gap-1.5">
            <span className="text-muted-foreground text-xs font-medium">LED glow</span>
            <div className="flex flex-wrap gap-1">
              {PIXEL_BOT_LED_META.map((led) => {
                const active = resolved.ledColor.toLowerCase() === led.id;
                return (
                  <button
                    key={led.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => patch({ led_color: led.id })}
                    className={chipClass(active)}
                  >
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-xs"
                      style={{ backgroundColor: led.id === 'match' ? resolved.color : led.hex }}
                    />
                    {led.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* ── TAB 3: CUSTOMIZABLE ICONS INSIDE PIXEL BOT FRAMES ── */}
      {tab === 'icons' ? (
        <div className="flex flex-col gap-2">
          {/* Frame Shell Strip */}
          <div className="flex items-center gap-1" role="group" aria-label="Icon frame shape">
            {PIXEL_BOT_ICON_FRAME_SHELLS.map((frame) => {
              const active = resolved.shape === frame.id;
              return (
                <button
                  key={frame.id}
                  type="button"
                  aria-pressed={active}
                  title={frame.name}
                  onClick={() => patch({ shape: frame.id as PixelBotShapeId, display_mode: 'icon' })}
                  className={cn(
                    'flex flex-1 cursor-pointer items-center justify-center rounded-md p-1 transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active ? 'bg-active ring-1 ring-ring' : 'bg-secondary hover:bg-hover',
                  )}
                >
                  <PixelBotAvatar
                    slug={slug}
                    color={resolved.color}
                    avatar={{
                      ...avatar,
                      shape: frame.id,
                      color: resolved.color,
                      finish: resolved.finish,
                      grid_size: 20,
                      led_color: resolved.ledColor,
                      display_mode: 'icon',
                      icon_name: resolved.iconName,
                    }}
                    size={28}
                    animated={false}
                  />
                </button>
              );
            })}
          </div>

          {/* Search Input */}
          <div className="relative flex items-center">
            <MagnifyingGlassIcon className="text-muted-foreground pointer-events-none absolute left-2.5 size-3.5" />
            <Input
              value={iconQuery}
              onChange={(e) => setIconQuery(e.target.value)}
              placeholder="Search icons (code, rocket, shield…)"
              aria-label="Search icons"
              className="pl-8"
            />
          </div>

          {/* Built-in Crisp Pixel Icons + Kortix Phosphor Catalog */}
          <div className="flex max-h-[160px] flex-col gap-2 overflow-y-auto p-0.5">
            {filteredBuiltinIcons.length > 0 ? (
              <div className="grid grid-cols-6 gap-1">
                {filteredBuiltinIcons.map((ic) => {
                  const active = resolved.displayMode === 'icon' && resolved.iconName === ic.id;
                  return (
                    <button
                      key={ic.id}
                      type="button"
                      aria-pressed={active}
                      aria-label={ic.label}
                      title={ic.label}
                      onClick={() => {
                        setPreviewStatus('idle');
                        patch({ display_mode: 'icon', icon_name: ic.id });
                      }}
                      className={cn(
                        'flex h-9 cursor-pointer items-center justify-center rounded-md transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        active
                          ? 'bg-active text-foreground ring-1 ring-ring'
                          : 'bg-secondary text-muted-foreground hover:bg-hover hover:text-foreground',
                      )}
                    >
                      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="square" strokeLinejoin="miter">
                        <path d={ic.path} />
                      </svg>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {filteredPhosphorNames.length > 0 ? (
              <div className="grid grid-cols-6 gap-1">
                {filteredPhosphorNames.map((name) => {
                  const active = resolved.displayMode === 'icon' && resolved.iconName === name;
                  const pathD = phosphorPaths?.[name];
                  if (!pathD) return null;
                  return (
                    <button
                      key={name}
                      type="button"
                      aria-pressed={active}
                      aria-label={name}
                      title={name}
                      onClick={() => {
                        setPreviewStatus('idle');
                        patch({ display_mode: 'icon', icon_name: name });
                      }}
                      className={cn(
                        'flex h-9 cursor-pointer items-center justify-center rounded-md transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        active
                          ? 'bg-active text-foreground ring-1 ring-ring'
                          : 'bg-secondary text-muted-foreground hover:bg-hover hover:text-foreground',
                      )}
                    >
                      <svg viewBox="0 0 256 256" className="size-4" fill="currentColor">
                        <path d={pathD} />
                      </svg>
                    </button>
                  );
                })}
              </div>
            ) : !phosphorPaths ? (
              <p className="text-muted-foreground py-2 text-center text-xs">Loading icon catalog…</p>
            ) : filteredBuiltinIcons.length === 0 ? (
              <p className="text-muted-foreground py-2 text-center text-xs">No matching icons</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ── Shared Shell Color Bar + Hex + Reset ── */}
      <div className="flex flex-col gap-2 pt-1">
        <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Shell color">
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
                  'size-5 shrink-0 cursor-pointer rounded-sm transition-transform duration-fast hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active && 'ring-2 ring-ring ring-offset-2 ring-offset-popover',
                )}
              />
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="bg-secondary flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2">
            <span className="text-muted-foreground font-mono text-xs">#</span>
            <input
              aria-label="Custom hex color"
              value={hexDraft ?? resolved.color.slice(1).toUpperCase()}
              maxLength={7}
              spellCheck={false}
              className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent font-mono text-xs outline-none"
              onChange={(e) => setHexDraft(e.target.value)}
              onBlur={(e) => commitHex(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitHex(e.currentTarget.value);
                else if (e.key === 'Escape') setHexDraft(null);
              }}
            />
            <label
              aria-label="Pick custom color"
              className="text-muted-foreground hover:text-foreground relative flex size-4 cursor-pointer items-center justify-center transition-colors duration-fast"
            >
              <EyedropperIcon className="size-3.5" />
              <input
                type="color"
                value={resolved.color}
                onChange={(e) => patch({ color: e.target.value.toLowerCase() })}
                className="absolute inset-0 cursor-pointer opacity-0"
              />
            </label>
          </div>
          {onReset ? (
            <Button type="button" size="xs" variant="ghost" onClick={onReset}>
              <ArrowCounterClockwiseIcon className="size-3.5" />
              Reset
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Instant Popover wrapper around `PixelBotCustomizer`.
 * Trigger renders the provided element (typically the editable `BotMarkTile` or a Customize button).
 */
export function PixelBotPicker({
  slug,
  color,
  avatar,
  onChange,
  onReset,
  children,
  align = 'start',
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
      <PopoverContent align={align} side={side} className="w-[368px] p-3">
        <PixelBotCustomizer
          slug={slug}
          color={color}
          avatar={avatar}
          onChange={onChange}
          onReset={onReset}
        />
      </PopoverContent>
    </Popover>
  );
}
