'use client';

import { Alert, AlertDescription, AlertTitle } from '@kortix/ui/alert';
import { Button } from '@kortix/ui/button';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@kortix/ui/input-group';
import { KIND_GLYPH } from '@kortix/ui/kind-glyphs';
import { cn } from '@kortix/ui/lib/utils';
import Loading from '@kortix/ui/loading';
import { ModalBody, ModalDescription, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  LinkSimpleIcon,
  UploadSimpleIcon,
  XIcon,
} from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion, type Transition } from 'motion/react';
import { useId, useState, type ReactNode } from 'react';

import { GOOGLE_MARK } from './google-marks';
import type { ImportStep } from './import-artifact';
import { IMPORT_ACCEPT, type ImportKind } from './import-source';
import type { ImportFlow } from './use-import-flow';

/**
 * Three layouts of the import dialog, under exploration. Each reads the same `ImportFlow`, so
 * they differ only in how the choice is shown and how it moves.
 *
 * - `apps`: Google app cards first; picking one carries its mark into the link step.
 * - `paste`: one smart field over a fan of paper cards that reacts to a drag and to the link.
 * - `split`: a drop stage beside the Google sources, for a wide window.
 */
export type ImportLayout = 'apps' | 'paste' | 'split';
export const IMPORT_LAYOUTS: ImportLayout[] = ['paste', 'apps', 'split'];

const GOOGLE_KINDS: ImportKind[] = ['doc', 'sheet', 'slides'];
const EASE_OUT = [0.23, 1, 0.32, 1] as const;
const SNAP: Transition = { type: 'spring', duration: 0.45, bounce: 0.15 };
const FADE: Transition = { duration: 0.2, ease: EASE_OUT };
const PLACEHOLDER: Record<ImportKind, string> = {
  doc: 'https://docs.google.com/document/…',
  sheet: 'https://docs.google.com/spreadsheets/…',
  slides: 'https://docs.google.com/presentation/…',
};

// ── Shared parts ────────────────────────────────────────────────────────────

/** The hidden file input every layout opens with `flow.openPicker`. */
function FileInput({ flow }: { flow: ImportFlow }) {
  return (
    <input
      ref={flow.fileInput}
      type="file"
      accept={IMPORT_ACCEPT}
      className="hidden"
      data-testid="import-file"
      onChange={(e) => {
        flow.choose(e.target.files?.[0] ?? null);
        e.target.value = '';
      }}
    />
  );
}

function Failure({ flow }: { flow: ImportFlow }) {
  const { failure, t } = flow;
  return (
    <AnimatePresence initial={false}>
      {failure ? (
        <motion.div
          key={failure.code}
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={FADE}
        >
          <Alert variant="destructive" data-testid="import-error">
            <AlertTitle>{t(`error.${failure.code}.title`)}</AlertTitle>
            <AlertDescription>
              {t(`error.${failure.code}.hint`, { format: failure.detail ?? '' })}
            </AlertDescription>
          </Alert>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

function LinkField({
  flow,
  placeholder,
  size,
  trailing,
}: {
  flow: ImportFlow;
  placeholder: string;
  size?: 'md';
  trailing?: ReactNode;
}) {
  const id = useId();
  const Mark = flow.linkKind ? GOOGLE_MARK[flow.linkKind] : null;
  return (
    <InputGroup className={size === 'md' ? 'h-11 rounded-xl' : undefined}>
      <InputGroupAddon>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={flow.linkKind ?? 'link'}
            className="flex"
            initial={{ opacity: 0, scale: 0.8, filter: 'blur(2px)' }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 0.8, filter: 'blur(2px)' }}
            transition={FADE}
          >
            {Mark ? <Mark /> : <LinkSimpleIcon className="size-4" />}
          </motion.span>
        </AnimatePresence>
      </InputGroupAddon>
      <InputGroupInput
        id={id}
        aria-label={flow.t('linkLabel')}
        autoFocus
        type="url"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={flow.link}
        disabled={flow.pending}
        aria-invalid={flow.linkInvalid || undefined}
        data-testid="import-link"
        onChange={(e) => flow.setLink(e.target.value)}
      />
      {trailing}
    </InputGroup>
  );
}

/** A sheet of paper with a Google mark, or a file's extension. */
function Paper({ kind, ext, large }: { kind?: ImportKind; ext?: string; large?: boolean }) {
  const Mark = kind ? GOOGLE_MARK[kind] : null;
  return (
    <span
      className={cn(
        'bg-background flex flex-col items-center justify-center gap-1 rounded-lg border shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_20px_-8px_rgb(0_0_0/0.18)]',
        large ? 'h-[84px] w-16' : 'h-[68px] w-[52px]',
      )}
    >
      {Mark ? (
        <Mark width={large ? 26 : 21} height={large ? 34 : 28} />
      ) : (
        <span className="text-muted-foreground font-mono text-[10px] font-medium tracking-wide uppercase">
          {ext}
        </span>
      )}
    </span>
  );
}

const FAN: Record<ImportKind, { x: number; y: number; rotate: number }> = {
  doc: { x: -46, y: 6, rotate: -11 },
  sheet: { x: 0, y: -4, rotate: 0 },
  slides: { x: 46, y: 6, rotate: 11 },
};

/**
 * Three papers that answer what the person does: they spread to catch a dragged file, the
 * pasted link's app steps forward while the others step back, and a chosen file replaces them.
 */
function PaperFan({
  focus,
  spread,
  ext,
  busy,
  large,
}: {
  focus: ImportKind | null;
  spread: boolean;
  ext: string | null;
  busy: boolean;
  large?: boolean;
}) {
  const still = useReducedMotion();
  const k = spread ? 1.45 : 1;
  return (
    <div className="relative flex h-28 w-full items-center justify-center" aria-hidden>
      {GOOGLE_KINDS.map((kind) => {
        const base = FAN[kind];
        const hidden = !!ext || (focus !== null && focus !== kind);
        const front = !ext && focus === kind;
        return (
          <motion.span
            key={kind}
            className="absolute"
            style={{ zIndex: front ? 3 : kind === 'sheet' ? 2 : 1 }}
            initial={false}
            animate={
              still
                ? { opacity: hidden ? 0 : 1 }
                : {
                    x: front ? 0 : base.x * k,
                    y: front ? (busy ? [-2, -6, -2] : -2) : base.y - (spread ? 8 : 0),
                    rotate: front ? 0 : base.rotate * k,
                    scale: front ? 1.12 : hidden ? 0.88 : 1,
                    opacity: hidden ? 0 : 1,
                    filter: hidden ? 'blur(4px)' : 'blur(0px)',
                  }
            }
            transition={
              front && busy && !still
                ? { ...SNAP, y: { duration: 1.4, repeat: Infinity, ease: 'easeInOut' } }
                : SNAP
            }
          >
            <Paper kind={kind} large={large} />
          </motion.span>
        );
      })}
      <AnimatePresence>
        {ext ? (
          <motion.span
            key={ext}
            className="absolute z-10"
            initial={still ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.92, rotate: -4 }}
            animate={
              still
                ? { opacity: 1 }
                : busy
                  ? { opacity: 1, scale: 1.08, rotate: 0, y: [0, -4, 0] }
                  : { opacity: 1, y: 0, scale: 1.08, rotate: 0 }
            }
            exit={{ opacity: 0, scale: 0.92, filter: 'blur(4px)' }}
            transition={
              busy && !still ? { y: { duration: 1.4, repeat: Infinity, ease: 'easeInOut' } } : SNAP
            }
          >
            <Paper ext={ext} large={large} />
          </motion.span>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/** The import's steps as a short list: done ones carry a drawn check, the running one a spinner. */
function Pipeline({ flow }: { flow: ImportFlow }) {
  const { step, t, file } = flow;
  const order: ImportStep[] = ['download', 'convert', 'save'];
  const at = step ? order.indexOf(step) : -1;
  return (
    <motion.ol
      className="flex flex-col gap-2 text-sm"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={FADE}
      aria-live="polite"
    >
      {order.map((name, i) => {
        const state = i < at ? 'done' : i === at ? 'active' : 'todo';
        const label =
          name === 'download' ? t(file ? 'steps.read' : 'steps.download') : t(`steps.${name}`);
        return (
          <li key={name} className="flex items-center gap-2.5">
            <span className="flex size-4 items-center justify-center">
              {state === 'active' ? (
                <Loading />
              ) : state === 'done' ? (
                <svg viewBox="0 0 16 16" className="text-foreground size-4" aria-hidden>
                  <circle cx="8" cy="8" r="7" fill="currentColor" />
                  <motion.path
                    d="M4.8 8.3 7 10.4l4.2-4.6"
                    fill="none"
                    stroke="var(--background)"
                    strokeWidth={1.6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    initial={{ pathLength: 0 }}
                    animate={{ pathLength: 1 }}
                    transition={{ duration: 0.25, ease: EASE_OUT }}
                  />
                </svg>
              ) : (
                <span className="border-border size-3 rounded-full border" />
              )}
            </span>
            <span
              className={cn(
                'duration-fast transition-colors',
                state === 'active' ? 'text-foreground' : 'text-muted-foreground',
                state === 'todo' && 'opacity-60',
              )}
            >
              {label}
            </span>
          </li>
        );
      })}
    </motion.ol>
  );
}

/** "Google Slides → Editable deck": where the import comes from and what it opens as. */
function Becomes({ flow }: { flow: ImportFlow }) {
  const { result, linkKind, file, fileKind, t } = flow;
  if (!result) return null;
  const Mark = !file && linkKind ? GOOGLE_MARK[linkKind] : null;
  const Glyph = result !== 'file' ? KIND_GLYPH[result] : fileKind ? KIND_GLYPH[fileKind] : null;
  return (
    <motion.div
      key={`${file ? 'file' : linkKind}-${result}`}
      className="text-muted-foreground flex items-center justify-center gap-2 text-xs"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0 }}
      transition={FADE}
    >
      <span className="text-foreground flex min-w-0 items-center gap-1.5">
        {Mark ? <Mark width={10} height={13} /> : null}
        <span className="truncate">{file ? file.name : t(`apps.${linkKind}`)}</span>
      </span>
      <ArrowRightIcon className="size-3 shrink-0" aria-hidden />
      <span className="flex shrink-0 items-center gap-1.5">
        {Glyph ? <Glyph className="size-3.5" /> : null}
        {t(`becomes.${result}`)}
      </span>
    </motion.div>
  );
}

function DropVeil({ flow }: { flow: ImportFlow }) {
  return (
    <AnimatePresence>
      {flow.dragging ? (
        <motion.div
          className="border-ring bg-background/90 pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl border-2 border-dashed text-sm font-medium"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
        >
          {flow.t('dropTitle')}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

function extOf(file: File | null): string | null {
  return file ? (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] ?? 'file').slice(0, 5) : null;
}

// ── B · Paste ───────────────────────────────────────────────────────────────

export function PasteView({ flow }: { flow: ImportFlow }) {
  const { t } = flow;
  return (
    <>
      <ModalHeader className="sr-only">
        <ModalTitle>{t('title')}</ModalTitle>
        <ModalDescription>{t('description')}</ModalDescription>
      </ModalHeader>
      <ModalBody className="relative gap-5 pt-6" {...flow.dropTarget} data-testid="import-drop">
        <div className="flex flex-col items-center gap-3 text-center">
          <PaperFan
            focus={flow.file ? null : flow.linkKind}
            spread={flow.dragging}
            ext={extOf(flow.file)}
            busy={flow.pending}
            large
          />
          <div className="flex flex-col gap-1">
            <p className="text-lg font-medium text-balance">{t('pasteTitle')}</p>
            <p className="text-muted-foreground text-sm text-balance">{t('pasteHint')}</p>
          </div>
        </div>

        {flow.file ? (
          <div className="flex items-center gap-2 rounded-xl border px-3 py-2.5 text-sm">
            <span className="min-w-0 flex-1 truncate">{flow.file.name}</span>
            <span className="text-muted-foreground text-xs tabular-nums">
              {formatSize(flow.file.size)}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('removeFile')}
              disabled={flow.pending}
              onClick={() => flow.choose(null)}
            >
              <XIcon />
            </Button>
          </div>
        ) : (
          <LinkField
            flow={flow}
            size="md"
            placeholder={t('pastePlaceholder')}
            trailing={
              <InputGroupAddon align="inline-end">
                <InputGroupButton disabled={flow.pending} onClick={flow.openPicker}>
                  <UploadSimpleIcon />
                  {t('browse')}
                </InputGroupButton>
              </InputGroupAddon>
            }
          />
        )}

        <div className="min-h-5">
          <AnimatePresence mode="wait" initial={false}>
            {flow.pending ? (
              <motion.div key="steps" className="flex justify-center" exit={{ opacity: 0 }}>
                <Pipeline flow={flow} />
              </motion.div>
            ) : (
              <Becomes flow={flow} />
            )}
          </AnimatePresence>
        </div>
        <Failure flow={flow} />
        <FileInput flow={flow} />
        <DropVeil flow={flow} />
      </ModalBody>
    </>
  );
}

// ── A · Apps ────────────────────────────────────────────────────────────────

export function AppsView({ flow }: { flow: ImportFlow }) {
  const { t } = flow;
  const [app, setApp] = useState<ImportKind | null>(null);
  const shown = flow.linkKind ?? app;
  const mode = flow.file ? 'file' : shown ? 'link' : 'pick';
  const back = () => {
    setApp(null);
    flow.setLink('');
    flow.choose(null);
  };
  const slide = {
    initial: { opacity: 0, x: 12, filter: 'blur(2px)' },
    animate: { opacity: 1, x: 0, filter: 'blur(0px)' },
    exit: { opacity: 0, x: -12, filter: 'blur(2px)' },
    transition: FADE,
  };
  return (
    <>
      <ModalHeader>
        <ModalTitle>{t('title')}</ModalTitle>
        <ModalDescription>{t('description')}</ModalDescription>
      </ModalHeader>
      <ModalBody className="relative" {...flow.dropTarget} data-testid="import-drop">
        <AnimatePresence mode="popLayout" initial={false}>
          {mode === 'pick' ? (
            <motion.div key="pick" className="grid grid-cols-2 gap-2" {...slide}>
              {GOOGLE_KINDS.map((kind) => {
                const Mark = GOOGLE_MARK[kind];
                return (
                  <AppCard key={kind} onClick={() => setApp(kind)} testId={`import-app-${kind}`}>
                    <motion.span layoutId={`import-mark-${kind}`} className="flex">
                      <Mark width={22} height={29} />
                    </motion.span>
                    <span className="mt-4 text-sm font-medium">{t(`apps.${kind}`)}</span>
                    <span className="text-muted-foreground text-xs">{t(`becomes.${kind}`)}</span>
                  </AppCard>
                );
              })}
              <AppCard onClick={flow.openPicker} testId="import-app-file">
                <span className="bg-muted flex h-[29px] w-[29px] items-center justify-center rounded-lg">
                  <UploadSimpleIcon aria-hidden />
                </span>
                <span className="mt-4 text-sm font-medium">{t('computer')}</span>
                <span className="text-muted-foreground text-xs">{t('formatsShort')}</span>
              </AppCard>
            </motion.div>
          ) : (
            <motion.div key={mode} className="flex flex-col gap-4" {...slide}>
              <button
                type="button"
                onClick={back}
                disabled={flow.pending}
                className="text-muted-foreground hover:text-foreground duration-fast flex w-fit cursor-pointer items-center gap-1 text-xs transition-colors select-none disabled:cursor-default"
              >
                <ArrowLeftIcon className="size-3" aria-hidden />
                {t('back')}
              </button>
              {mode === 'link' && shown ? (
                <>
                  <div className="flex items-center gap-3">
                    <motion.span layoutId={`import-mark-${shown}`} className="flex">
                      {(() => {
                        const Mark = GOOGLE_MARK[shown];
                        return <Mark width={22} height={29} />;
                      })()}
                    </motion.span>
                    <div className="flex flex-col">
                      <span className="text-sm font-medium">{t(`apps.${shown}`)}</span>
                      <span className="text-muted-foreground text-xs">{t(`becomes.${shown}`)}</span>
                    </div>
                  </div>
                  <LinkField flow={flow} placeholder={PLACEHOLDER[shown]} />
                </>
              ) : flow.file ? (
                <div className="flex items-center gap-3">
                  <Paper ext={extOf(flow.file) ?? ''} />
                  <div className="flex min-w-0 flex-col">
                    <span className="truncate text-sm font-medium">{flow.file.name}</span>
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {formatSize(flow.file.size)}
                      {flow.result ? ` · ${t(`becomes.${flow.result}`)}` : null}
                    </span>
                  </div>
                </div>
              ) : null}
              {flow.pending ? <Pipeline flow={flow} /> : null}
            </motion.div>
          )}
        </AnimatePresence>
        <Failure flow={flow} />
        <FileInput flow={flow} />
        <DropVeil flow={flow} />
      </ModalBody>
    </>
  );
}

function AppCard({
  children,
  onClick,
  testId,
}: {
  children: ReactNode;
  onClick: () => void;
  testId: string;
}) {
  const still = useReducedMotion();
  return (
    <motion.button
      type="button"
      data-testid={testId}
      onClick={onClick}
      whileHover={still ? undefined : { y: -2 }}
      whileTap={still ? undefined : { scale: 0.98 }}
      transition={{ duration: 0.15, ease: EASE_OUT }}
      className="bg-background hover:border-foreground/20 flex cursor-pointer flex-col items-start rounded-xl border p-4 text-left transition-[border-color,box-shadow] duration-200 select-none hover:shadow-[0_8px_24px_-12px_rgb(0_0_0/0.25)]"
    >
      {children}
    </motion.button>
  );
}

// ── C · Split ───────────────────────────────────────────────────────────────

export function SplitView({ flow }: { flow: ImportFlow }) {
  const { t } = flow;
  return (
    <>
      <ModalHeader>
        <ModalTitle>{t('title')}</ModalTitle>
        <ModalDescription>{t('description')}</ModalDescription>
      </ModalHeader>
      <ModalBody className="grid gap-5 md:grid-cols-[1.1fr_1fr]">
        <div
          {...flow.dropTarget}
          data-testid="import-drop"
          className={cn(
            'relative flex min-h-64 flex-col items-center justify-center gap-4 rounded-2xl border-2 border-dashed p-5 text-center transition-colors duration-200',
            flow.dragging ? 'border-ring bg-accent' : 'border-border bg-muted/30',
          )}
        >
          <PaperFan
            focus={null}
            spread={flow.dragging}
            ext={extOf(flow.file)}
            busy={flow.pending}
          />
          {flow.file ? (
            <div className="flex w-full min-w-0 flex-col items-center gap-1">
              <span className="w-full truncate text-sm font-medium">{flow.file.name}</span>
              <span className="text-muted-foreground text-xs tabular-nums">
                {formatSize(flow.file.size)}
                {flow.result ? ` · ${t(`becomes.${flow.result}`)}` : null}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={flow.pending}
                onClick={() => flow.choose(null)}
              >
                <XIcon />
                {t('removeFile')}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <span className="text-sm font-medium">{t('dropStage')}</span>
              <Button type="button" variant="outline" size="xs" onClick={flow.openPicker}>
                <UploadSimpleIcon />
                {t('browse')}
              </Button>
              <span className="text-muted-foreground text-xs text-pretty">{t('formatsShort')}</span>
            </div>
          )}
          <FileInput flow={flow} />
        </div>

        <div className="flex flex-col gap-3">
          <span className="text-muted-foreground text-xs font-medium">{t('fromGoogle')}</span>
          <ul className="flex flex-col gap-1">
            {GOOGLE_KINDS.map((kind) => {
              const Mark = GOOGLE_MARK[kind];
              const on = flow.linkKind === kind;
              const dim = flow.linkKind !== null && !on;
              return (
                <li
                  key={kind}
                  className={cn(
                    'flex items-center gap-3 rounded-lg px-2.5 py-2 transition-[background-color,opacity] duration-200',
                    on && 'bg-accent',
                    dim && 'opacity-40',
                  )}
                >
                  <Mark width={15} height={20} />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-sm">{t(`apps.${kind}`)}</span>
                    <span className="text-muted-foreground text-xs">{t(`becomes.${kind}`)}</span>
                  </span>
                </li>
              );
            })}
          </ul>
          <LinkField flow={flow} placeholder="https://docs.google.com/…" />
          {flow.pending ? <Pipeline flow={flow} /> : null}
          <Failure flow={flow} />
        </div>
      </ModalBody>
    </>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
