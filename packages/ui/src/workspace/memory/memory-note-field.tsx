'use client';

import { ApiError } from '@kortix/sdk';
import { useAddProjectMemoryNote } from '@kortix/sdk/react';
import { SunDimIcon } from '@phosphor-icons/react';
import { useEffect, useId, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { InputGroup, InputGroupAddon, InputGroupButton } from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import { successToast } from '../../primitives/toast';

/** The API's cap on a note (`MEMORY_LIMITS.note_chars`). */
const NOTE_MAX = 1000;

type Failure = 'secret' | 'readOnly' | 'failed';
const FAILURE_BY_CODE: Record<string, Failure> = {
  secret_detected: 'secret',
  layer_read_only: 'readOnly',
};

/**
 * One line at the top of a memory, always there for a writer: type what to
 * remember, Enter saves it as a page with the person as its source, and the
 * field is ready for the next one. Shift+Enter starts a new line. It stands in
 * the same place with no page and with many, so the first note moves nothing.
 */
export function MemoryNoteField({
  projectId,
  layerKey,
  place,
  autoFocus = false,
  onDraftChange,
  className,
}: {
  projectId: string;
  layerKey: string;
  /** "#marketing", the DM's agent, or "Company". */
  place: string;
  /** A link opened the memory to add to it (`?remember=1`). */
  autoFocus?: boolean;
  /** Whether it holds words that are not saved. */
  onDraftChange?: (hasDraft: boolean) => void;
  className?: string;
}) {
  const t = useTranslations('spaces.memory');
  const failureId = useId();
  const add = useAddProjectMemoryNote(projectId, layerKey);
  const [text, setText] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  const note = text.trim();
  const hasDraft = note.length > 0;
  useEffect(() => {
    onDraftChange?.(hasDraft);
  }, [hasDraft, onDraftChange]);
  useEffect(() => () => onDraftChange?.(false), [onDraftChange]);

  const save = () => {
    if (!note || add.isPending) return;
    add.mutateAsync({ text: note }).then(
      () => {
        // Words typed while it saved stay.
        setText((now) => (now.trim() === note ? '' : now));
        successToast(t('rememberThis.saved'));
      },
      (err) => setFailure((err instanceof ApiError && err.code && FAILURE_BY_CODE[err.code]) || 'failed'),
    );
  };

  return (
    <form
      data-testid="memory-note-field"
      className={cn('flex flex-col gap-1.5', className)}
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <InputGroup className="items-end">
        <InputGroupAddon className="h-8 self-start py-0">
          <SunDimIcon aria-hidden />
        </InputGroupAddon>
        {/* One line that grows with its words, from the same height empty and filled. */}
        <textarea
          data-slot="input-group-control"
          value={text}
          maxLength={NOTE_MAX}
          rows={1}
          autoFocus={autoFocus}
          aria-label={t('remember.label', { place })}
          placeholder={t('remember.placeholder', { place })}
          aria-invalid={failure ? true : undefined}
          aria-describedby={failure ? failureId : undefined}
          className="placeholder:text-muted-foreground field-sizing-content max-h-40 min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-base leading-5 outline-none md:text-sm"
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
        <InputGroupAddon align="inline-end" className="h-8 py-0">
          {/* Its place is held while the field is empty, so the first letter moves nothing. */}
          <InputGroupButton
            type="submit"
            variant="default"
            className={cn('transition-opacity', !hasDraft && 'invisible opacity-0')}
            disabled={!hasDraft || add.isPending}
            aria-busy={add.isPending || undefined}
          >
            {add.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
            {t('remember.send')}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      {failure ? (
        <p id={failureId} role="alert" className="text-destructive text-xs">
          {t(`remember.status.${failure}`)}
        </p>
      ) : null}
    </form>
  );
}
