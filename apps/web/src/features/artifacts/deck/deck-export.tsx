'use client';

/**
 * Download a deck: PowerPoint, PDF (with or without speaker notes), the current slide as PNG,
 * and HTML (the deck file, zipped with its assets when it has any). Every format reads the deck
 * as the editor holds it now. A progress toast names the work and can cancel it; a failure says
 * so with Retry. The viewer's Download menu calls `run` through the api `useDeckExport` hands it.
 */
import { dismissToast, errorToast, progressToast } from '@kortix/ui/toast';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { deckToPptxPlan, writePptx } from './deck-export-pptx';
import { ExportAborted, measureDeck, renderSlideCanvas } from './deck-measure';
import { deckAssetPaths, deckPrintHtml, safeFileName } from './deck-print';
import type { DeckStore } from './deck-store';
import { absoluteUrl } from './deck-urls';

export type DeckExportFormat = 'pptx' | 'pdf' | 'pdfNotes' | 'png' | 'html';
export const DECK_EXPORT_FORMATS: readonly DeckExportFormat[] = ['pptx', 'pdf', 'pdfNotes', 'png', 'html'];

export interface DeckExportApi {
  run(format: DeckExportFormat): void;
  /** An export is running: the menu rows wait for it. */
  busy: boolean;
  /** The HTML download is a zip (the deck uses files of its folder). */
  htmlZip: boolean;
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const aborted = (signal: AbortSignal) => {
  if (signal.aborted) throw new ExportAborted();
};

/** The deck as a .pptx file. */
export async function exportPptx(
  html: string,
  baseUrl: string,
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
): Promise<Blob> {
  const measured = await measureDeck(html, { baseUrl, signal, onProgress });
  aborted(signal);
  const { default: Pptx } = await import('pptxgenjs');
  const pres = writePptx(deckToPptxPlan(measured), Pptx);
  const blob = (await pres.write({ outputType: 'blob', compression: true })) as Blob;
  aborted(signal);
  return blob;
}

/**
 * Print the deck: a print-only document in a hidden frame (`allow-same-origin allow-modals`, no
 * scripts) opens the browser's print dialog, where Save as PDF gives one 1920 × 1080 page per slide.
 */
export async function printDeck(html: string, baseUrl: string, notes: boolean, notesTitle: (n: number) => string, signal: AbortSignal, onOpening: () => void): Promise<void> {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = 'position:fixed;left:-40000px;top:0;width:1920px;height:1080px;border:0;opacity:0;pointer-events:none';
  frame.srcdoc = deckPrintHtml(html, baseUrl, { notes, notesTitle });
  frame.dataset.kxPrint = '';
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('The print document did not load')), 30_000);
      frame.addEventListener('load', () => {
        window.clearTimeout(timer);
        resolve();
      }, { once: true });
      signal.addEventListener('abort', () => reject(new ExportAborted()), { once: true });
      document.body.appendChild(frame);
    });
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc || !win) throw new Error('No print document');
    const timeout = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
    await Promise.race([doc.fonts.ready, timeout(10_000)]);
    await Promise.race([Promise.all([...doc.images].map((i) => i.decode().catch(() => undefined))), timeout(20_000)]);
    aborted(signal);
    onOpening();
    // Blocks until the dialog closes in most browsers.
    win.print();
  } finally {
    // Some browsers print after `print()` returns: keep the document a moment.
    window.setTimeout(() => frame.remove(), 60_000);
  }
}

/** The deck file, or a zip of it and the files it uses. */
export async function exportHtml(html: string, baseUrl: string, entry: string, signal: AbortSignal): Promise<{ blob: Blob; zip: boolean }> {
  const paths = deckAssetPaths(html);
  if (!paths.length) return { blob: new Blob([html], { type: 'text/html' }), zip: false };
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  zip.file(entry || 'index.html', html);
  // Four reads at a time, through the URLs the stage uses (a file not saved yet: its local copy).
  const queue = [...paths];
  const read = async () => {
    for (let path = queue.shift(); path; path = queue.shift()) {
      const r = await fetch(absoluteUrl(path, baseUrl), { credentials: 'omit', signal });
      if (!r.ok) throw new Error(`Could not read ${path} (${r.status})`);
      zip.file(path, await r.blob());
    }
  };
  await Promise.all(Array.from({ length: 4 }, read));
  aborted(signal);
  return { blob: await zip.generateAsync({ type: 'blob' }), zip: true };
}

/**
 * The export api for the viewer's Download menu. `null` until the deck has loaded. One export
 * runs at a time.
 */
export function useDeckExport(
  store: DeckStore | null,
  artifact: { artifact_id: string; title: string; entry: string; version: { view_url: string } },
  onExport?: (api: DeckExportApi | null) => void,
): void {
  const t = useTranslations('artifacts.deck.export');
  const [busy, setBusy] = useState(false);
  const running = useRef<AbortController | null>(null);
  const latest = useRef({ t, artifact });
  useEffect(() => {
    latest.current = { t, artifact };
  });
  const [htmlZip, setHtmlZip] = useState(false);
  useEffect(() => {
    if (!store) return;
    const update = () => setHtmlZip(deckAssetPaths(store.getState().deck.doc).length > 0);
    update();
    return store.subscribe((s, prev) => {
      if (s.html !== prev.html) update();
    });
  }, [store]);

  // Leaving the deck stops an export.
  useEffect(() => () => running.current?.abort(), []);

  const api = useMemo<DeckExportApi | null>(() => {
    if (!store) return null;
    const run = (format: DeckExportFormat): void => {
      if (running.current) return;
      const { t, artifact } = latest.current;
      const ctrl = new AbortController();
      running.current = ctrl;
      setBusy(true);
      const toastId = `deck-export-${artifact.artifact_id}`;
      const name = safeFileName(artifact.title);
      const cancel = { label: t('cancel'), onClick: () => ctrl.abort() };
      const show = (text: string) => {
        if (!ctrl.signal.aborted) progressToast(text, { id: toastId, actions: [cancel] });
      };
      const what = t(`what.${format}`);
      show(t('preparing', { what }));
      const s = store.getState();
      const deckHtml = s.html;
      const base = artifact.version.view_url;
      const work = async () => {
        switch (format) {
          case 'pptx': {
            const blob = await exportPptx(deckHtml, base, ctrl.signal, (done, total) =>
              show(t('progress', { what, done, total })),
            );
            saveBlob(blob, `${name}.pptx`);
            return;
          }
          case 'pdf':
          case 'pdfNotes':
            await printDeck(deckHtml, base, format === 'pdfNotes', (n) => t('notesPage', { n }), ctrl.signal, () =>
              dismissToast(toastId),
            );
            return;
          case 'png': {
            const slides = s.slides;
            const id = s.currentSlideId ?? slides[0]?.id;
            if (!id) throw new Error('No slide');
            const index = slides.findIndex((x) => x.id === id);
            const canvas = await renderSlideCanvas(deckHtml, base, id, 2, ctrl.signal);
            const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
            if (!blob) throw new Error('No image');
            aborted(ctrl.signal);
            saveBlob(blob, `${name} - ${t('slideFile', { n: index + 1 })}.png`);
            return;
          }
          case 'html': {
            const out = await exportHtml(deckHtml, base, artifact.entry, ctrl.signal);
            saveBlob(out.blob, `${name}.${out.zip ? 'zip' : 'html'}`);
            return;
          }
        }
      };
      void work()
        .then(() => dismissToast(toastId))
        .catch((err: unknown) => {
          dismissToast(toastId);
          if (ctrl.signal.aborted || (err as Error)?.name === 'AbortError') return;
          errorToast(t('failed', { what, title: artifact.title }), {
            duration: 10_000,
            actions: [{ label: t('retry'), onClick: () => run(format) }],
          });
        })
        .finally(() => {
          if (running.current === ctrl) running.current = null;
          setBusy(false);
        });
    };
    return { run, busy, htmlZip };
  }, [store, busy, htmlZip]);

  const onExportRef = useRef(onExport);
  useEffect(() => {
    onExportRef.current = onExport;
  });
  useEffect(() => {
    onExportRef.current?.(api);
  }, [api]);
  useEffect(() => () => onExportRef.current?.(null), []);
}
