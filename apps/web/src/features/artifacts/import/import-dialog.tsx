'use client';

import { useArtifactMutations } from '@kortix/sdk/react';
import { Alert, AlertDescription, AlertTitle } from '@kortix/ui/alert';
import { Button } from '@kortix/ui/button';
import { Field, FieldLabel } from '@kortix/ui/field';
import { Hint } from '@kortix/ui/hint';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@kortix/ui/input-group';
import { KIND_GLYPH } from '@kortix/ui/kind-glyphs';
import { cn } from '@kortix/ui/lib/utils';
import Loading from '@kortix/ui/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '@kortix/ui/modal';
import { infoToast } from '@kortix/ui/toast';
import { LinkSimpleIcon, UploadSimpleIcon, XIcon } from '@phosphor-icons/react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { artifactHref } from '../artifact-meta';
import { googleDriveReader } from './google-drive';
import { ImportError, prepareImport, type ImportStep } from './import-artifact';
import {
  IMPORT_ACCEPT,
  KIND_OF_FORMAT,
  formatOfFile,
  kindOfGoogleLink,
  parseGoogleLink,
  type ImportKind,
} from './import-source';

type Failure = { code: ImportError['code'] | 'save'; detail?: string };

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
  return (
    <Modal open={open} onOpenChange={(next) => (next || !busy) && onOpenChange(next)}>
      <ModalContent className="lg:max-w-md">
        {/* The content mounts on each open, so every import starts empty. */}
        <ImportForm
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
  projectId,
  folderId,
  initialFile,
  onBusy,
  onClose,
}: {
  projectId: string;
  folderId: string | null;
  initialFile: File | null;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const t = useTranslations('artifacts.import');
  const router = useRouter();
  const { create } = useArtifactMutations(projectId);
  const linkId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [link, setLink] = useState('');
  const [file, setFile] = useState<File | null>(initialFile);
  const [dragging, setDragging] = useState(false);
  const [step, setStepState] = useState<ImportStep | null>(null);
  const [failure, setFailure] = useState<Failure | null>(() =>
    initialFile && !formatOfFile(initialFile.name, initialFile.type)
      ? { code: 'unsupported' }
      : null,
  );
  // Each import's number: a later one, Cancel or closing makes an earlier one's result go nowhere.
  const run = useRef(0);
  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );
  const setStep = (next: ImportStep | null) => {
    setStepState(next);
    onBusy(next !== null);
  };

  const parsed = parseGoogleLink(link);
  const linkKind = parsed ? kindOfGoogleLink(parsed) : null;
  const fileFormat = file ? formatOfFile(file.name, file.type) : null;
  const fileKind: ImportKind | null = fileFormat ? KIND_OF_FORMAT[fileFormat] : null;
  const linkInvalid = link.trim() !== '' && !parsed;
  const pending = step !== null;
  const ready = !pending && (file ? !!fileFormat : !!parsed);

  const choose = (next: File | null) => {
    setFailure(null);
    setFile(next);
    if (next) setLink('');
    if (next && !formatOfFile(next.name, next.type)) setFailure({ code: 'unsupported' });
  };

  const cancel = () => {
    run.current++;
    setStep(null);
    onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    const id = ++run.current;
    setFailure(null);
    try {
      const prepared = await prepareImport(
        file ? { type: 'file', file } : { type: 'google', url: link },
        {
          connector: googleDriveReader(projectId),
          onStep: (next) => run.current === id && setStep(next),
        },
      );
      if (run.current !== id) return;
      setStep('save');
      let created;
      try {
        created = await create.mutateAsync({ ...prepared.input, folder_id: folderId });
      } catch {
        if (run.current === id) setFailure({ code: 'save' });
        return;
      }
      if (run.current !== id) return;
      const left = Object.values(prepared.skipped).reduce((sum, n) => sum + n, 0);
      if (left > 0) infoToast(t('partial', { count: left }));
      setStep(null);
      onClose();
      router.push(artifactHref(projectId, created.artifact_id));
    } catch (error) {
      if (run.current !== id) return;
      setFailure(
        error instanceof ImportError
          ? { code: error.code, detail: error.detail }
          : { code: 'invalid' },
      );
    } finally {
      if (run.current === id) setStep(null);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (pending) return;
    const dropped = e.dataTransfer.files?.[0];
    if (dropped) return choose(dropped);
    const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
    if (text) {
      setFile(null);
      setLink(text.trim());
    }
  };

  const LinkGlyph = linkKind ? KIND_GLYPH[linkKind] : null;
  const FileGlyph = fileKind ? KIND_GLYPH[fileKind] : null;
  const action =
    step === 'download'
      ? t('downloading')
      : step === 'convert'
        ? t('converting')
        : step === 'save'
          ? t('saving')
          : t('action');

  return (
    <>
      <ModalHeader>
        <ModalTitle>{t('title')}</ModalTitle>
        <ModalDescription>{t('description')}</ModalDescription>
      </ModalHeader>
      <form onSubmit={submit}>
        <ModalBody>
          <Field>
            <FieldLabel htmlFor={linkId}>{t('linkLabel')}</FieldLabel>
            <InputGroup>
              <InputGroupAddon>{LinkGlyph ? <LinkGlyph /> : <LinkSimpleIcon />}</InputGroupAddon>
              <InputGroupInput
                id={linkId}
                autoFocus
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://docs.google.com/…"
                value={link}
                disabled={pending}
                aria-invalid={linkInvalid || undefined}
                onChange={(e) => {
                  setLink(e.target.value);
                  setFailure(null);
                  if (e.target.value) setFile(null);
                }}
              />
            </InputGroup>
          </Field>

          <div
            data-testid="import-drop"
            onDragOver={(e) => {
              e.preventDefault();
              if (!pending) setDragging(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={onDrop}
            className={cn(
              'duration-fast flex min-h-24 items-center justify-center gap-3 rounded-lg border border-dashed px-4 py-5 text-sm transition-colors',
              dragging ? 'border-ring bg-accent' : 'border-border',
              pending && 'opacity-50',
            )}
          >
            {file ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {FileGlyph ? (
                  <FileGlyph />
                ) : (
                  <UploadSimpleIcon className="text-muted-foreground" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate">{file.name}</span>
                <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                  {formatSize(file.size)}
                </span>
                <Hint label={t('removeFile')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('removeFile')}
                    disabled={pending}
                    onClick={() => choose(null)}
                  >
                    <XIcon />
                  </Button>
                </Hint>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-1 text-center">
                <p className="text-muted-foreground">
                  {t('dropHint')}{' '}
                  <button
                    type="button"
                    className="text-foreground cursor-pointer underline-offset-4 select-none hover:underline disabled:cursor-default"
                    disabled={pending}
                    onClick={() => fileInput.current?.click()}
                  >
                    {t('chooseFile')}
                  </button>
                </p>
                <p className="text-muted-foreground text-xs text-pretty">{t('formats')}</p>
              </div>
            )}
            <input
              ref={fileInput}
              type="file"
              accept={IMPORT_ACCEPT}
              className="hidden"
              data-testid="import-file"
              onChange={(e) => {
                choose(e.target.files?.[0] ?? null);
                e.target.value = '';
              }}
            />
          </div>

          {failure ? (
            <Alert variant="destructive" data-testid="import-error">
              <AlertTitle>{t(`error.${failure.code}.title`)}</AlertTitle>
              <AlertDescription>
                {t(`error.${failure.code}.hint`, { format: failure.detail ?? '' })}
              </AlertDescription>
            </Alert>
          ) : null}
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="outline" onClick={cancel}>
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
    </>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
