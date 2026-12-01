'use client';

import type { Bot, BotVisibility } from '@kortix/sdk';
import { useCreateBot } from '@kortix/sdk/react';
import { MagnifyingGlassIcon, PlusIcon, type Icon } from '@phosphor-icons/react';
import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../primitives/input-group';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Textarea } from '../../primitives/textarea';
import { successToast } from '../../primitives/toast';
import {
  BOT_TEMPLATE_GROUPS,
  BOT_TEMPLATES,
  findBotTemplate,
  matchesBotTemplate,
  type BotTemplate,
} from './bot-templates';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;
const INSTRUCTIONS_MAX = 20_000;

/** The first row of the picker: no template, the Bot works out its job from its name. */
export const SCRATCH = 'scratch';

type Step = 'pick' | 'form';

/**
 * "New bot", in two steps in one dialog.
 *
 * 1. Pick: "Start from scratch", then the templates by group. A search field
 *    filters them by name and tagline. Arrow keys move the selection, Enter
 *    continues. From `lg` a preview pane shows what the selected one gives.
 * 2. Form: name, description, instructions and who can use it, filled in
 *    from the template and editable. Back keeps the selection.
 *
 * `startTemplateId` opens the dialog at step 2 with that template (the
 * shortcuts on the empty Bots page). Every error stays in the dialog. On
 * success the dialog closes and `onCreated` opens the new Bot.
 */
export function CreateBotDialog({
  projectId,
  open,
  onOpenChange,
  onCreated,
  startTemplateId = null,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (bot: Bot) => void;
  startTemplateId?: string | null;
}) {
  const t = useTranslations('botPage.create');
  const id = useId();
  const create = useCreateBot(projectId);
  const pending = create.isPending;

  const [step, setStep] = useState<Step>('pick');
  const [selected, setSelected] = useState<string>(SCRATCH);
  const [query, setQuery] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [instructions, setInstructions] = useState('');
  const [visibility, setVisibility] = useState<BotVisibility>('private');
  const [error, setError] = useState<'empty' | 'failed' | null>(null);
  // The row the form was filled from: Back, then Continue on the same row, keeps the edits.
  const [filledFrom, setFilledFrom] = useState<string | null>(null);

  const fill = (templateId: string) => {
    const template = findBotTemplate(templateId);
    setFilledFrom(templateId);
    setName(template?.name ?? '');
    setDescription(template?.description ?? '');
    setInstructions(template?.instructions ?? '');
    setError(null);
  };

  // Each time the dialog opens: step 1, or step 2 with the requested template.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      const start = findBotTemplate(startTemplateId);
      setQuery('');
      setVisibility('private');
      setSelected(start?.id ?? SCRATCH);
      if (start) fill(start.id);
      else setFilledFrom(null);
      setStep(start ? 'form' : 'pick');
    }
  }

  const close = () => {
    if (pending) return;
    onOpenChange(false);
  };

  const proceed = (templateId: string) => {
    setSelected(templateId);
    if (templateId !== filledFrom) fill(templateId);
    setStep('form');
  };

  const submit = () => {
    if (pending) return;
    if (!name.trim()) return setError('empty');
    create.mutate(
      {
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        visibility,
      },
      {
        onSuccess: (bot) => {
          onOpenChange(false);
          successToast(t('created'));
          onCreated(bot);
        },
        onError: () => setError('failed'),
      },
    );
  };

  return (
    <Modal open={open} onOpenChange={(next) => !next && close()}>
      <ModalContent className="flex max-h-[90dvh] flex-col space-y-0 overflow-hidden lg:max-w-3xl" showCloseButton={!pending}>
        {step === 'pick' ? (
          <TemplatePicker
            query={query}
            onQueryChange={setQuery}
            selected={selected}
            onSelect={setSelected}
            onContinue={proceed}
            onCancel={close}
          />
        ) : (
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <ModalHeader className="shrink-0">
              <ModalTitle>{t('title')}</ModalTitle>
              <ModalDescription>{t('description')}</ModalDescription>
            </ModalHeader>
            <ModalBody className="min-h-0 overflow-y-auto">
              <FieldGroup className="gap-5">
                <Field className="gap-1.5">
                  <FieldLabel htmlFor={`${id}-name`}>{t('nameLabel')}</FieldLabel>
                  <Input
                    id={`${id}-name`}
                    autoComplete="off"
                    autoFocus
                    value={name}
                    maxLength={NAME_MAX}
                    placeholder={t('namePlaceholder')}
                    aria-invalid={error === 'empty' ? true : undefined}
                    aria-describedby={error ? `${id}-error` : undefined}
                    disabled={pending}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (error) setError(null);
                    }}
                  />
                </Field>
                <Field className="gap-1.5">
                  <FieldLabel htmlFor={`${id}-description`}>{t('descriptionLabel')}</FieldLabel>
                  <Input
                    id={`${id}-description`}
                    autoComplete="off"
                    value={description}
                    maxLength={DESCRIPTION_MAX}
                    placeholder={t('descriptionPlaceholder')}
                    disabled={pending}
                    onChange={(event) => setDescription(event.target.value)}
                  />
                </Field>
                <Field className="gap-1.5">
                  <FieldLabel htmlFor={`${id}-instructions`}>{t('instructionsLabel')}</FieldLabel>
                  <Textarea
                    id={`${id}-instructions`}
                    value={instructions}
                    maxLength={INSTRUCTIONS_MAX}
                    minHeight={72}
                    maxHeight={320}
                    placeholder={t('instructionsPlaceholder')}
                    disabled={pending}
                    onChange={(event) => setInstructions(event.target.value)}
                  />
                </Field>
                <Field className="gap-1.5">
                  <FieldLabel htmlFor={`${id}-visibility`}>{t('visibilityLabel')}</FieldLabel>
                  <Select value={visibility} onValueChange={(next) => setVisibility(next as BotVisibility)} disabled={pending}>
                    <SelectTrigger id={`${id}-visibility`} className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="private">{t('visibilityPrivate')}</SelectItem>
                      <SelectItem value="workspace">{t('visibilityWorkspace')}</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                {error ? (
                  <FieldDescription id={`${id}-error`} className="text-destructive" aria-live="polite">
                    {error === 'empty' ? t('nameRequired') : t('failed')}
                  </FieldDescription>
                ) : null}
              </FieldGroup>
            </ModalBody>
            <ModalFooter className="shrink-0 sm:justify-between">
              <Button type="button" variant="outline-ghost" onClick={() => setStep('pick')} disabled={pending}>
                {t('back')}
              </Button>
              <Button type="submit" disabled={pending} aria-busy={pending || undefined}>
                {pending ? <Loading className="size-4 shrink-0" /> : null}
                {t('submit')}
              </Button>
            </ModalFooter>
          </form>
        )}
      </ModalContent>
    </Modal>
  );
}

/** One row of the picker: "Start from scratch" or a template. */
interface PickerEntry {
  id: string;
  name: string;
  tagline: string;
  description: string;
  icon: Icon;
  instructions: string | null;
}

const toEntry = (template: BotTemplate): PickerEntry => ({
  id: template.id,
  name: template.name,
  tagline: template.tagline,
  description: template.description,
  icon: template.icon,
  instructions: template.instructions,
});

/** Step 1. Focus stays in the search field; it moves the selection with the arrow keys. */
function TemplatePicker({
  query,
  onQueryChange,
  selected,
  onSelect,
  onContinue,
  onCancel,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  selected: string;
  onSelect: (id: string) => void;
  onContinue: (id: string) => void;
  onCancel: () => void;
}) {
  const t = useTranslations('botPage.create');
  const listId = useId();
  const optionRefs = useRef(new Map<string, HTMLDivElement>());

  const scratch: PickerEntry = {
    id: SCRATCH,
    name: t('scratchName'),
    tagline: t('scratchTagline'),
    description: t('scratchDescription'),
    icon: PlusIcon,
    instructions: null,
  };

  // The groups that still have a match. Start from scratch always shows.
  const groups = useMemo(
    () =>
      BOT_TEMPLATE_GROUPS.map((group) => ({
        group,
        entries: BOT_TEMPLATES.filter((tpl) => tpl.group === group && matchesBotTemplate(tpl, query)).map(toEntry),
      })).filter((g) => g.entries.length > 0),
    [query],
  );
  const order = [scratch, ...groups.flatMap((g) => g.entries)];
  // A selection the search hides falls back to the first row, so Enter never continues with a hidden one.
  const current = order.find((entry) => entry.id === selected) ?? scratch;

  const move = (to: PickerEntry | undefined) => {
    if (!to) return;
    onSelect(to.id);
    optionRefs.current.get(to.id)?.scrollIntoView({ block: 'nearest' });
  };

  const continueWith = (entryId: string) => {
    onSelect(entryId);
    onContinue(entryId);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const index = order.findIndex((entry) => entry.id === current.id);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(order[Math.min(index + 1, order.length - 1)]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(order[Math.max(index - 1, 0)]);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      continueWith(current.id);
    }
  };

  const renderOption = (entry: PickerEntry) => {
    const active = entry.id === current.id;
    const EntryIcon = entry.icon;
    return (
      <div
        key={entry.id}
        id={`${listId}-${entry.id}`}
        ref={(node) => {
          if (node) optionRefs.current.set(entry.id, node);
          else optionRefs.current.delete(entry.id);
        }}
        role="option"
        aria-selected={active}
        className={cn(
          'flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5',
          active ? 'bg-active' : 'hover:bg-hover',
        )}
        onClick={() => onSelect(entry.id)}
        onDoubleClick={() => continueWith(entry.id)}
      >
        <span className="flex w-5 shrink-0 justify-center">
          <EntryIcon className={cn('size-4', active ? 'text-foreground' : 'text-muted-foreground')} />
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className={cn('block truncate text-sm', active ? 'text-foreground font-medium' : 'text-foreground')}>
            {entry.name}
          </span>
          <span className="text-muted-foreground block truncate text-xs">{entry.tagline}</span>
        </span>
      </div>
    );
  };

  return (
    <>
      <ModalHeader className="shrink-0">
        <ModalTitle>{t('pickTitle')}</ModalTitle>
        <ModalDescription>{t('pickDescription')}</ModalDescription>
      </ModalHeader>
      <div className="flex min-h-0 flex-1 border-t">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:max-w-sm lg:border-r">
          <InputGroupSearch className="shrink-0 border-b">
            <InputGroupSearchIcon>
              <MagnifyingGlassIcon />
            </InputGroupSearchIcon>
            <InputGroupSearchInput
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={t('searchPlaceholder')}
              aria-label={t('searchPlaceholder')}
              aria-controls={listId}
              aria-activedescendant={`${listId}-${current.id}`}
              role="combobox"
              aria-expanded
              aria-autocomplete="list"
              autoComplete="off"
              autoFocus
            />
            {query ? <InputGroupSearchClear aria-label={t('clearSearch')} onClick={() => onQueryChange('')} /> : null}
          </InputGroupSearch>
          <div
            id={listId}
            role="listbox"
            aria-label={t('templatesLabel')}
            className="h-96 min-h-0 overflow-y-auto p-2 max-lg:h-auto max-lg:flex-1"
          >
            {renderOption(scratch)}
            {groups.map(({ group, entries }) => (
              <div key={group} role="group" aria-labelledby={`${listId}-group-${group}`}>
                <div id={`${listId}-group-${group}`} className="text-muted-foreground px-2 pt-3 pb-1 text-xs font-medium">
                  {t(`groups.${group}`)}
                </div>
                {entries.map(renderOption)}
              </div>
            ))}
            {groups.length === 0 ? (
              <p className="text-muted-foreground px-3 py-6 text-center text-xs">{t('noMatch')}</p>
            ) : null}
          </div>
        </div>
        <TemplatePreview entry={current} />
      </div>
      <ModalFooter className="shrink-0 sm:justify-between">
        <Button type="button" variant="outline-ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button type="button" onClick={() => continueWith(current.id)}>
          {t('continue')}
        </Button>
      </ModalFooter>
    </>
  );
}

/** From `lg`: what the selected row gives the Bot. */
function TemplatePreview({ entry }: { entry: PickerEntry }) {
  const t = useTranslations('botPage.create');
  const EntryIcon = entry.icon;
  return (
    <aside aria-live="polite" className="hidden min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-5 lg:flex">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <EntryIcon className="text-muted-foreground size-4 shrink-0" />
          <p className="text-foreground truncate text-base font-medium">{entry.name}</p>
        </div>
        <p className="text-muted-foreground text-sm text-pretty">{entry.description}</p>
      </div>
      <div className="space-y-1.5 border-t pt-4">
        <p className="text-muted-foreground text-xs font-medium">{t('previewInstructions')}</p>
        {entry.instructions ? (
          <p className="text-foreground line-clamp-12 text-sm whitespace-pre-line text-pretty">{entry.instructions}</p>
        ) : (
          <p className="text-muted-foreground text-sm text-pretty">{t('previewScratch')}</p>
        )}
      </div>
    </aside>
  );
}
