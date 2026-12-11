'use client';

/**
 * Edit an artboard's HTML in place, as Claude's Design canvas does: click an
 * element in the live page to select it, double-click its words to retype
 * them, and change its look in the panel on the right (Design), walk the page
 * (Layers), edit the whole file (Code) or turn the page's levers (Tweaks:
 * its `:root` variables). Every change is made to the file's source
 * (`html-source.ts`) and saved as the artboard's file; the page shows it at
 * once, without a reload for style and text.
 */

import { CodeEditor } from '@kortix/ui/files';
import { Button } from '@kortix/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowUUpLeftIcon,
  ArrowUUpRightIcon,
  CaretDownIcon,
  CaretRightIcon,
  CopyIcon,
  PlusIcon,
  SelectionPlusIcon,
  TrashIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useTranslations } from '@/i18n/use-translations';

import { bridgeScript, type BridgeIn, type BridgeOut } from './bridge';
import {
  byTid,
  duplicate,
  editable,
  elements,
  insert,
  INSERTS,
  kindOf,
  labelOf,
  move,
  parseSource,
  remove,
  renderForEditing,
  rootVariables,
  serializeSource,
  setAttr,
  setRootVariable,
  setStyle,
  setText,
  styleOf,
  tidOf,
  wrap,
  type HtmlSource,
  type InsertKind,
} from './html-source';

const SAVE_MS = 700;
const HISTORY = 100;
type Tab = 'design' | 'layers' | 'code' | 'tweaks';
type Info = Extract<BridgeIn, { type: 'info' }>;

/** Length properties: a bare number typed into them means px. */
const LENGTHS = new Set(['width', 'height', 'min-height', 'max-width', 'gap', 'font-size', 'letter-spacing', 'border-radius', 'border-width',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left']);
const SHADOWS: Record<string, string> = {
  none: '',
  sm: '0 1px 2px rgba(0, 0, 0, 0.08)',
  md: '0 4px 12px -2px rgba(0, 0, 0, 0.12)',
  lg: '0 16px 40px -12px rgba(0, 0, 0, 0.25)',
};

export function BoardDesigner({
  file,
  host,
  fileUrl,
  writeFiles,
  onExit,
}: {
  file: string;
  /** The element inside the board's frame where the editable page goes. */
  host: HTMLElement | null;
  fileUrl: (file: string) => string;
  writeFiles: (files: Record<string, string>) => Promise<void>;
  onExit: () => void;
}) {
  const t = useTranslations('artifacts.canvas.design');
  const channel = useMemo(() => `kx-${Math.random().toString(36).slice(2)}`, []);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const src = useRef<HtmlSource | null>(null);
  const [srcdoc, setSrcdoc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [rev, setRev] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [tab, setTab] = useState<Tab>('design');
  const [status, setStatus] = useState<'saved' | 'saving' | 'unsaved' | 'error'>('saved');
  const past = useRef<string[]>([]);
  const future = useRef<string[]>([]);
  const lastPush = useRef<{ key: string; at: number } | null>(null);
  const pendingSelect = useRef<number | null>(null);
  const codeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const base = useMemo(() => new URL('.', fileUrl(file)).href, [file, fileUrl]);
  const bridge = useMemo(() => bridgeScript(channel), [channel]);

  const post = useCallback((message: BridgeOut) => {
    frame.current?.contentWindow?.postMessage({ ...message, kx: channel }, '*');
  }, [channel]);

  const draw = useCallback((select: number | null) => {
    if (!src.current) return;
    pendingSelect.current = select;
    setSrcdoc(renderForEditing(src.current, base, bridge));
  }, [base, bridge]);

  // ── Load the file ───────────────────────────────────────────────────────
  useEffect(() => {
    let live = true;
    void fetch(fileUrl(file), { cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((html) => {
        if (!live) return;
        src.current = parseSource(html);
        draw(null);
        setRev((n) => n + 1);
      })
      .catch(() => live && setLoadError(true));
    return () => {
      live = false;
    };
    // Load once per board opened: later versions are this editor's own saves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  // ── Save ────────────────────────────────────────────────────────────────
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveNow = useCallback(async () => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (!src.current) return;
    setStatus('saving');
    try {
      await writeFiles({ [file]: serializeSource(src.current) });
      setStatus((s) => (s === 'saving' ? 'saved' : s));
    } catch {
      setStatus('error');
    }
  }, [file, writeFiles]);
  const saveSoon = useCallback(() => {
    setStatus('unsaved');
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void saveNow(), SAVE_MS);
  }, [saveNow]);
  useEffect(() => () => {
    if (saveTimer.current) void saveNow();
  }, [saveNow]);

  /**
   * One edit: remember the source for undo (edits to the same field within a
   * second are one step), change it, show it (live for style and text, a fresh
   * draw for structure), save soon.
   */
  const edit = useCallback((key: string, change: (s: HtmlSource) => number | null, show: { live?: BridgeOut; redraw?: boolean } = {}) => {
    const s = src.current;
    if (!s) return;
    const before = serializeSource(s);
    let next: number | null;
    try {
      next = change(s);
    } catch {
      return;
    }
    const now = Date.now();
    if (!(lastPush.current && lastPush.current.key === key && now - lastPush.current.at < 1000)) {
      past.current.push(before);
      if (past.current.length > HISTORY) past.current.shift();
    }
    lastPush.current = { key, at: now };
    future.current = [];
    if (show.redraw) draw(next);
    else if (show.live) post(show.live);
    setSelected(next);
    setRev((n) => n + 1);
    saveSoon();
  }, [draw, post, saveSoon]);

  const restore = useCallback((html: string) => {
    src.current = parseSource(html);
    draw(selected !== null && byTid(src.current.doc, selected) ? selected : null);
    setRev((n) => n + 1);
    saveSoon();
  }, [draw, saveSoon, selected]);
  const undo = useCallback(() => {
    const prev = past.current.pop();
    if (prev === undefined || !src.current) return;
    future.current.push(serializeSource(src.current));
    lastPush.current = null;
    restore(prev);
  }, [restore]);
  const redo = useCallback(() => {
    const next = future.current.pop();
    if (next === undefined || !src.current) return;
    past.current.push(serializeSource(src.current));
    lastPush.current = null;
    restore(next);
  }, [restore]);

  const select = useCallback((tid: number | null) => {
    setSelected(tid);
    post({ type: 'select', tid });
  }, [post]);

  const parentOf = (tid: number | null): number | null => {
    const el = tid === null || !src.current ? null : byTid(src.current.doc, tid)?.parentElement;
    return el && src.current && editable(el) ? tidOf(src.current.doc, el) : null;
  };

  const act = useCallback((what: 'delete' | 'duplicate' | 'up' | 'down') => {
    if (selected === null) return;
    if (what === 'delete') edit('delete', (s) => remove(s, selected), { redraw: true });
    if (what === 'duplicate') edit('duplicate', (s) => duplicate(s, selected), { redraw: true });
    if (what === 'up') edit('move', (s) => move(s, selected, -1), { redraw: true });
    if (what === 'down') edit('move', (s) => move(s, selected, 1), { redraw: true });
  }, [edit, selected]);

  // ── Messages from the page ──────────────────────────────────────────────
  const keyRef = useRef<(key: string, mod: boolean, shift: boolean) => void>(() => {});
  keyRef.current = (key, mod, shift) => {
    if (mod && (key === 'z' || key === 'Z')) return shift ? redo() : undo();
    if (mod && key === 'y') return redo();
    if (mod && key === 'd') return act('duplicate');
    if (mod && key === 's') return void saveNow();
    if (key === 'Delete' || key === 'Backspace') return act('delete');
    if (key === 'Escape') {
      if (selected === null) return onExit();
      return select(parentOf(selected));
    }
  };
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const m = e.data as (BridgeIn & { kx?: string }) | null;
      if (!m || m.kx !== channel || e.source !== frame.current?.contentWindow) return;
      switch (m.type) {
        case 'ready':
          if (pendingSelect.current !== null) post({ type: 'select', tid: pendingSelect.current });
          return;
        case 'select':
          setSelected(m.tid);
          if (m.tid === null) setInfo(null);
          return;
        case 'info':
          setInfo(m);
          return;
        case 'text':
          edit(`text:${m.tid}`, (s) => setText(s, m.tid, m.html));
          return;
        case 'key':
          keyRef.current(m.key, m.mod, m.shift);
          return;
        default:
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [channel, edit, post]);

  // Keys while the panel has focus (not a field): the same as in the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.closest('.cm-editor'))) return;
      const mod = e.metaKey || e.ctrlKey;
      if (['Escape', 'Delete', 'Backspace'].includes(e.key) || (mod && ['z', 'Z', 'y', 'd', 's'].includes(e.key))) {
        e.preventDefault();
        e.stopPropagation();
        keyRef.current(e.key, mod, e.shiftKey);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // ── The panel's view of the selected element ────────────────────────────
  void rev;
  const doc = src.current?.doc ?? null;
  const el = doc && selected !== null ? byTid(doc, selected) : null;
  const inline = el ? styleOf(el) : {};
  const computed = info && info.tid === selected ? info.computed : {};
  const value = (prop: string) => inline[prop] ?? '';
  const shown = (prop: string) => computed[prop] ?? '';
  const setProp = (prop: string, raw: string) => {
    if (selected === null) return;
    const v = raw.trim() && LENGTHS.has(prop) && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? `${raw.trim()}px` : raw.trim();
    edit(`style:${selected}:${prop}`, (s) => setStyle(s, selected, prop, v), { live: { type: 'style', tid: selected, prop, value: v } });
  };
  const setAttribute = (name: string, v: string) => {
    if (selected === null) return;
    edit(`attr:${selected}:${name}`, (s) => setAttr(s, selected, name, v || null), { redraw: true });
  };
  const trail: Array<{ tid: number; tag: string }> = [];
  for (let at: Element | null = el; at && doc && editable(at); at = at.parentElement) trail.unshift({ tid: tidOf(doc, at), tag: at.tagName.toLowerCase() });

  const portal = host && srcdoc !== null
    ? createPortal(
        <iframe
          ref={frame}
          title={t('frameTitle', { file })}
          srcDoc={srcdoc}
          data-kx-design={file}
          sandbox="allow-scripts allow-forms allow-modals allow-popups"
          className="absolute inset-0 size-full border-0 bg-white"
          style={{ borderRadius: 'inherit' }}
        />,
        host,
      )
    : null;

  return (
    <>
      {portal}
      <aside
        className="cv-ui bg-popover text-popover-foreground absolute top-3 right-3 bottom-20 z-30 flex w-[288px] flex-col overflow-hidden rounded-xl border text-xs shadow-[0_6px_24px_-8px_rgba(0,0,0,.25)]"
        aria-label={t('panel')}
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        <header className="flex items-center gap-1 border-b px-2 py-1.5">
          <span className="min-w-0 flex-1 truncate px-1 text-[13px] font-medium" title={file}>{file.replace(/\.html$/, '')}</span>
          <span className="text-muted-foreground px-1" aria-live="polite">{t(`status.${status}`)}</span>
          <Hint label={t('undo')} side="bottom"><Button size="icon-xs" variant="ghost" aria-label={t('undo')} onClick={undo}><ArrowUUpLeftIcon aria-hidden /></Button></Hint>
          <Hint label={t('redo')} side="bottom"><Button size="icon-xs" variant="ghost" aria-label={t('redo')} onClick={redo}><ArrowUUpRightIcon aria-hidden /></Button></Hint>
          <Hint label={t('done')} side="bottom"><Button size="icon-xs" variant="ghost" aria-label={t('done')} onClick={() => { void saveNow(); onExit(); }}><XIcon aria-hidden /></Button></Hint>
        </header>
        <div role="tablist" aria-label={t('panel')} className="flex gap-0.5 border-b p-1">
          {(['design', 'layers', 'code', 'tweaks'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className="aria-selected:bg-accent aria-selected:text-foreground text-muted-foreground hover:text-foreground flex-1 rounded-md px-2 py-1 text-xs font-medium"
            >
              {t(`tabs.${id}`)}
            </button>
          ))}
        </div>
        {loadError ? (
          <p className="text-muted-foreground p-4">{t('loadFailed')}</p>
        ) : tab === 'code' ? (
          <div className="min-h-0 flex-1">
            {src.current ? (
              <CodeEditor
                key={`code-${rev > 0 ? 'ready' : 'loading'}`}
                content={serializeSource(src.current)}
                fileName={file}
                language="html"
                showHeader={false}
                showLineNumbers
                fontSize="text-xs"
                className="h-full"
                onChange={(next: string) => {
                  if (codeTimer.current) clearTimeout(codeTimer.current);
                  codeTimer.current = setTimeout(() => {
                    if (!src.current || next === serializeSource(src.current)) return;
                    past.current.push(serializeSource(src.current));
                    future.current = [];
                    src.current = parseSource(next);
                    draw(null);
                    setSelected(null);
                    saveSoon();
                  }, 600);
                }}
              />
            ) : null}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            {tab === 'design' ? (
              <DesignTab
                t={t}
                el={el}
                trail={trail}
                onSelect={select}
                value={value}
                shown={shown}
                setProp={setProp}
                setAttribute={setAttribute}
                onEditText={() => selected !== null && post({ type: 'editText', tid: selected })}
                onAct={act}
                onWrap={(as) => selected !== null && edit('wrap', (s) => wrap(s, selected, as), { redraw: true })}
                onInsert={(kind) => edit('insert', (s) => insert(s, selected, kind), { redraw: true })}
              />
            ) : tab === 'layers' ? (
              <LayersTab doc={doc} selected={selected} onSelect={select} />
            ) : (
              <TweaksTab
                t={t}
                vars={src.current ? rootVariables(src.current) : []}
                onChange={(name, v) => edit(`var:${name}`, (s) => { setRootVariable(s, name, v); return selected; }, { live: { type: 'rootVar', name, value: v } })}
              />
            )}
          </div>
        )}
      </aside>
    </>
  );
}

type T = (key: string, values?: Record<string, string | number>) => string;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-b px-3 py-2.5 last:border-b-0">
      <h3 className="text-muted-foreground mb-2 text-[11px] font-medium">{title}</h3>
      <div className="grid grid-cols-2 gap-x-2 gap-y-1.5">{children}</div>
    </section>
  );
}

/** One property: commits on Enter or when it loses focus; shows the computed value greyed when the element sets none. */
function Field({ label, prop, value, shown, onCommit, wide, color }: { label: string; prop: string; value: string; shown?: string; onCommit: (prop: string, v: string) => void; wide?: boolean; color?: boolean }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => { if (draft !== value) onCommit(prop, draft); };
  return (
    <label className={`flex min-w-0 items-center gap-1.5 ${wide ? 'col-span-2' : ''}`}>
      <span className="text-muted-foreground w-[52px] shrink-0 truncate" title={label}>{label}</span>
      {color ? (
        <input
          type="color"
          aria-label={`${label} picker`}
          value={toHex(draft || shown || '#000000')}
          onChange={(e) => { setDraft(e.target.value); onCommit(prop, e.target.value); }}
          className="size-5 shrink-0 cursor-pointer rounded border-0 bg-transparent p-0"
        />
      ) : null}
      <input
        aria-label={label}
        data-prop={prop}
        value={draft}
        placeholder={shown ? compact(shown) : ''}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); commit(); (e.target as HTMLInputElement).blur(); }
          if (e.key === 'Escape') { setDraft(value); (e.target as HTMLInputElement).blur(); }
        }}
        className="border-input placeholder:text-muted-foreground/70 focus-visible:ring-ring h-7 min-w-0 flex-1 rounded-md border bg-transparent px-1.5 text-xs outline-none focus-visible:ring-1"
      />
    </label>
  );
}

function Choice({ label, prop, value, shown, options, onCommit, wide }: { label: string; prop: string; value: string; shown?: string; options: Array<[string, string]>; onCommit: (prop: string, v: string) => void; wide?: boolean }) {
  return (
    <label className={`flex min-w-0 items-center gap-1.5 ${wide ? 'col-span-2' : ''}`}>
      <span className="text-muted-foreground w-[52px] shrink-0 truncate">{label}</span>
      <select
        aria-label={label}
        data-prop={prop}
        value={value}
        onChange={(e) => onCommit(prop, e.target.value)}
        className="border-input h-7 min-w-0 flex-1 rounded-md border bg-transparent px-1 text-xs"
      >
        <option value="">{shown ? `${compact(shown)}` : '—'}</option>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

function DesignTab({ t, el, trail, onSelect, value, shown, setProp, setAttribute, onEditText, onAct, onWrap, onInsert }: {
  t: T;
  el: Element | null;
  trail: Array<{ tid: number; tag: string }>;
  onSelect: (tid: number | null) => void;
  value: (p: string) => string;
  shown: (p: string) => string;
  setProp: (p: string, v: string) => void;
  setAttribute: (name: string, v: string) => void;
  onEditText: () => void;
  onAct: (what: 'delete' | 'duplicate' | 'up' | 'down') => void;
  onWrap: (as: 'row' | 'column' | 'grid') => void;
  onInsert: (kind: InsertKind) => void;
}) {
  const insertMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="outline" className="gap-1"><PlusIcon aria-hidden />{t('insert')}<CaretDownIcon aria-hidden /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-40">
        {(Object.keys(INSERTS) as InsertKind[]).map((kind) => (
          <DropdownMenuItem key={kind} onSelect={() => onInsert(kind)}>{t(`inserts.${kind}`)}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  if (!el) {
    return (
      <div className="space-y-3 p-3">
        <p className="text-muted-foreground leading-relaxed">{t('nothingSelected')}</p>
        {insertMenu}
      </div>
    );
  }
  const kind = kindOf(el);
  const tag = el.tagName.toLowerCase();
  const display = value('display') || shown('display');
  const p = (prop: string) => ({ prop, value: value(prop), shown: shown(prop), onCommit: setProp });
  return (
    <div>
      <div className="flex flex-wrap items-center gap-0.5 border-b px-3 py-2" aria-label={t('path')}>
        {trail.map((step, i) => (
          <span key={step.tid} className="flex items-center gap-0.5">
            {i ? <CaretRightIcon aria-hidden className="text-muted-foreground size-3" /> : null}
            <button type="button" onClick={() => onSelect(step.tid)} className={`rounded px-1 py-0.5 font-mono text-[11px] hover:bg-accent ${i === trail.length - 1 ? 'text-foreground font-semibold' : 'text-muted-foreground'}`}>{step.tag}</button>
          </span>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1 border-b px-3 py-2">
        {kind === 'text' ? <Button size="xs" variant="outline" onClick={onEditText}>{t('editText')}</Button> : null}
        {insertMenu}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="xs" variant="outline" className="gap-1"><SelectionPlusIcon aria-hidden />{t('wrap')}<CaretDownIcon aria-hidden /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-40">
            <DropdownMenuItem onSelect={() => onWrap('row')}>{t('wrapRow')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onWrap('column')}>{t('wrapColumn')}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onWrap('grid')}>{t('wrapGrid')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex-1" />
        <Hint label={t('moveUp')} side="top"><Button size="icon-xs" variant="ghost" aria-label={t('moveUp')} onClick={() => onAct('up')}><ArrowUpIcon aria-hidden /></Button></Hint>
        <Hint label={t('moveDown')} side="top"><Button size="icon-xs" variant="ghost" aria-label={t('moveDown')} onClick={() => onAct('down')}><ArrowDownIcon aria-hidden /></Button></Hint>
        <Hint label={t('duplicate')} side="top"><Button size="icon-xs" variant="ghost" aria-label={t('duplicate')} onClick={() => onAct('duplicate')}><CopyIcon aria-hidden /></Button></Hint>
        <Hint label={t('delete')} side="top"><Button size="icon-xs" variant="ghost" aria-label={t('delete')} onClick={() => onAct('delete')}><TrashIcon aria-hidden /></Button></Hint>
      </div>

      <Section title={t('layout')}>
        <Choice label={t('display')} {...p('display')} wide options={[['block', 'Block'], ['flex', 'Flex'], ['grid', 'Grid'], ['inline-block', 'Inline block'], ['inline', 'Inline'], ['none', t('hidden')]]} />
        {display === 'flex' || display === 'inline-flex' ? (
          <>
            <Choice label={t('direction')} {...p('flex-direction')} options={[['row', t('row')], ['column', t('column')]]} />
            <Choice label={t('wrapLabel')} {...p('flex-wrap')} options={[['nowrap', t('noWrap')], ['wrap', t('wrapOn')]]} />
            <Choice label={t('justify')} {...p('justify-content')} options={[['flex-start', t('start')], ['center', t('center')], ['flex-end', t('end')], ['space-between', t('between')]]} />
            <Choice label={t('align')} {...p('align-items')} options={[['flex-start', t('start')], ['center', t('center')], ['flex-end', t('end')], ['stretch', t('stretch')], ['baseline', t('baseline')]]} />
            <Field label={t('gap')} {...p('gap')} />
          </>
        ) : null}
        {display === 'grid' ? (
          <>
            <Field
              label={t('columns')}
              prop="grid-template-columns"
              value={/^repeat\((\d+),/.exec(value('grid-template-columns'))?.[1] ?? value('grid-template-columns')}
              shown={String(shown('grid-template-columns').split(' ').filter(Boolean).length || '')}
              onCommit={(prop, v) => setProp(prop, /^\d+$/.test(v.trim()) ? `repeat(${v.trim()}, minmax(0, 1fr))` : v)}
            />
            <Field label={t('gap')} {...p('gap')} />
          </>
        ) : null}
        <Field label={t('width')} {...p('width')} />
        <Field label={t('height')} {...p('height')} />
      </Section>

      <Section title={t('spacing')}>
        <Field label={t('padding')} {...p('padding')} shown={[shown('padding-top'), shown('padding-right'), shown('padding-bottom'), shown('padding-left')].join(' ')} wide />
        <Field label={t('margin')} {...p('margin')} shown={[shown('margin-top'), shown('margin-right'), shown('margin-bottom'), shown('margin-left')].join(' ')} wide />
      </Section>

      {kind === 'text' || kind === 'shape' ? (
        <Section title={t('text')}>
          <Field label={t('size')} {...p('font-size')} />
          <Choice label={t('weight')} {...p('font-weight')} options={[['300', '300 Light'], ['400', '400 Regular'], ['500', '500 Medium'], ['600', '600 Semibold'], ['700', '700 Bold'], ['800', '800 Extra bold']]} />
          <Field label={t('lineHeight')} {...p('line-height')} />
          <Field label={t('tracking')} {...p('letter-spacing')} />
          <Field label={t('color')} {...p('color')} color wide />
          <Choice label={t('textAlign')} {...p('text-align')} options={[['left', t('left')], ['center', t('center')], ['right', t('right')], ['justify', t('justified')]]} />
          <Field label={t('font')} {...p('font-family')} />
        </Section>
      ) : null}

      <Section title={t('fill')}>
        <Field label={t('background')} prop="background" value={value('background') || value('background-color')} shown={shown('background-color')} onCommit={setProp} color wide />
        <Field label={t('opacity')} {...p('opacity')} />
        <Choice
          label={t('shadow')}
          prop="box-shadow"
          value={Object.entries(SHADOWS).find(([, v]) => v && v === value('box-shadow'))?.[0] ?? ''}
          shown={shown('box-shadow') === 'none' ? t('none') : shown('box-shadow') ? t('custom') : ''}
          options={[['none', t('none')], ['sm', t('shadowSm')], ['md', t('shadowMd')], ['lg', t('shadowLg')]]}
          onCommit={(prop, v) => setProp(prop, v === 'none' ? 'none' : SHADOWS[v] ?? '')}
        />
      </Section>

      <Section title={t('border')}>
        <Field label={t('radius')} {...p('border-radius')} />
        <Field label={t('borderWidth')} prop="border-width" value={value('border-width')} shown={shown('border-top-width')} onCommit={setProp} />
        <Choice label={t('borderStyle')} prop="border-style" value={value('border-style')} shown={shown('border-top-style')} onCommit={setProp} options={[['none', t('none')], ['solid', t('solid')], ['dashed', t('dashed')], ['dotted', t('dotted')]]} />
        <Field label={t('borderColor')} prop="border-color" value={value('border-color')} shown={shown('border-top-color')} onCommit={setProp} color />
      </Section>

      {tag === 'img' ? (
        <Section title={t('image')}>
          <Field label={t('source')} prop="src" value={el.getAttribute('src') ?? ''} onCommit={(_p, v) => setAttribute('src', v)} wide />
          <Field label={t('alt')} prop="alt" value={el.getAttribute('alt') ?? ''} onCommit={(_p, v) => setAttribute('alt', v)} wide />
          <Choice label={t('fit')} {...p('object-fit')} options={[['cover', 'Cover'], ['contain', 'Contain'], ['fill', 'Fill']]} />
        </Section>
      ) : null}
      {tag === 'a' ? (
        <Section title={t('link')}>
          <Field label={t('href')} prop="href" value={el.getAttribute('href') ?? ''} onCommit={(_p, v) => setAttribute('href', v)} wide />
        </Section>
      ) : null}
    </div>
  );
}

function LayersTab({ doc, selected, onSelect }: { doc: Document | null; selected: number | null; onSelect: (tid: number) => void }) {
  if (!doc?.body) return null;
  const rows = elements(doc).filter(editable).slice(0, 600).map((el) => {
    let depth = 0;
    for (let at = el.parentElement; at && at !== doc.body; at = at.parentElement) depth++;
    return { tid: tidOf(doc, el), depth, tag: el.tagName.toLowerCase(), label: labelOf(el) };
  });
  return (
    <ul className="py-1" role="tree">
      {rows.map((row) => (
        <li key={row.tid} role="treeitem" aria-selected={row.tid === selected}>
          <button
            type="button"
            onClick={() => onSelect(row.tid)}
            className={`flex w-full items-center gap-1.5 py-1 pr-2 text-left hover:bg-accent ${row.tid === selected ? 'bg-accent text-foreground' : 'text-muted-foreground'}`}
            style={{ paddingLeft: 10 + row.depth * 12 }}
          >
            <span className="font-mono text-[11px]">{row.tag}</span>
            {row.label !== `<${row.tag}>` ? <span className="min-w-0 truncate">{row.label}</span> : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

function TweaksTab({ t, vars, onChange }: { t: T; vars: Array<{ name: string; value: string }>; onChange: (name: string, v: string) => void }) {
  if (!vars.length) return <p className="text-muted-foreground p-3 leading-relaxed">{t('noTweaks')}</p>;
  return (
    <div className="grid grid-cols-1 gap-1.5 p-3">
      {vars.map((v) => (
        <Field key={v.name} label={v.name.replace(/^--/, '')} prop={v.name} value={v.value} onCommit={onChange} color={isColor(v.value)} wide />
      ))}
    </div>
  );
}

const isColor = (v: string) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v.trim()) || /^rgba?\(/i.test(v.trim());

/** A colour as #rrggbb for the colour input; anything else shows black. */
function toHex(v: string): string {
  const s = v.trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s;
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  const m = /^rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(s);
  return m ? `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('')}` : '#000000';
}

/** A computed value short enough for a placeholder: `16px` not `16.0001px`, the first of four equal sides. */
function compact(v: string): string {
  const parts = v.split(' ').map((p) => p.replace(/^(-?\d+\.\d{2})\d+px$/, '$1px'));
  return parts.every((p) => p === parts[0]) ? parts[0]! : parts.join(' ');
}
