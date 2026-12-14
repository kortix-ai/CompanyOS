'use client';

import { Button } from '@kortix/ui/button';
import { cn } from '@kortix/ui/lib/utils';
import Loading from '@kortix/ui/loading';
import { Modal, ModalContent, ModalFooter } from '@kortix/ui/modal';
import { useState } from 'react';

import { AppsView, IMPORT_LAYOUTS, PasteView, SplitView, type ImportLayout } from './import-views';
import { useImportFlow } from './use-import-flow';

const LAYOUT_KEY = 'kortix.import.layout';
const WIDTH: Record<ImportLayout, string> = {
  paste: 'lg:max-w-md',
  apps: 'lg:max-w-lg',
  split: 'lg:max-w-3xl',
};

/** The layout under exploration: `?import=apps|paste|split`, else the last one picked, else paste. */
function initialLayout(): ImportLayout {
  if (typeof window === 'undefined') return 'paste';
  const asked = new URLSearchParams(window.location.search).get('import');
  const stored = window.localStorage.getItem(LAYOUT_KEY);
  const pick = (value: string | null) => IMPORT_LAYOUTS.find((layout) => layout === value) ?? null;
  return pick(asked) ?? pick(stored) ?? 'paste';
}

/**
 * Import: a Google Docs, Sheets or Slides link, or a file, becomes a doc, a sheet or a deck in
 * this folder and opens in its editor. Everything converts in the browser; only the finished
 * artifact is sent to Kortix.
 */
export function ImportDialog({
  projectId,
  folderId,
  open,
  onOpenChange,
  initialFile,
}: {
  projectId: string;
  folderId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A file dropped on the library: the dialog opens with it chosen. */
  initialFile?: File | null;
}) {
  // While a step runs, a click outside or Escape does nothing: Cancel stops the import.
  const [busy, setBusy] = useState(false);
  const [layout, setLayoutState] = useState<ImportLayout>(initialLayout);
  const setLayout = (next: ImportLayout) => {
    setLayoutState(next);
    window.localStorage.setItem(LAYOUT_KEY, next);
  };
  return (
    <Modal open={open} onOpenChange={(next) => (next || !busy) && onOpenChange(next)}>
      <ModalContent className={WIDTH[layout]}>
        {/* The content mounts on each open (and each layout), so every import starts empty. */}
        <ImportForm
          key={layout}
          layout={layout}
          onLayout={setLayout}
          projectId={projectId}
          folderId={folderId}
          initialFile={initialFile ?? null}
          onBusy={setBusy}
          onClose={() => {
            setBusy(false);
            onOpenChange(false);
          }}
        />
      </ModalContent>
    </Modal>
  );
}

function ImportForm({
  layout,
  onLayout,
  ...props
}: {
  layout: ImportLayout;
  onLayout: (layout: ImportLayout) => void;
  projectId: string;
  folderId: string | null;
  initialFile: File | null;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const flow = useImportFlow(props);
  const { t, step, pending, ready } = flow;
  const action =
    step === 'download'
      ? t('downloading')
      : step === 'convert'
        ? t('converting')
        : step === 'save'
          ? t('saving')
          : t('action');
  const View = layout === 'apps' ? AppsView : layout === 'split' ? SplitView : PasteView;

  return (
    <form onSubmit={flow.submit} className="contents">
      <View flow={flow} />
      <ModalFooter>
        {process.env.NODE_ENV !== 'production' ? (
          // Exploration only: switch layouts to compare them. Removed once one is picked.
          <div className="mr-auto flex items-center gap-0.5" data-testid="import-layouts">
            {IMPORT_LAYOUTS.map((name) => (
              <button
                key={name}
                type="button"
                onClick={() => onLayout(name)}
                disabled={pending}
                className={cn(
                  'duration-fast cursor-pointer rounded-md px-2 py-1 text-xs capitalize transition-colors select-none',
                  name === layout
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {name}
              </button>
            ))}
          </div>
        ) : null}
        <Button type="button" variant="outline" onClick={flow.cancel}>
          {t('cancel')}
        </Button>
        <Button
          type="submit"
          disabled={!ready && !pending}
          aria-busy={pending || undefined}
          data-testid="import-submit"
        >
          {pending ? <Loading /> : null}
          {action}
        </Button>
      </ModalFooter>
    </form>
  );
}
