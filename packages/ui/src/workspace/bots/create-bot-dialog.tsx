'use client';

import { ApiError, type Bot, type BotVisibility } from '@kortix/sdk';
import { useCreateBot, useProjectAccountId } from '@kortix/sdk/react';
import { useId, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import Loading from '../../primitives/loading';
import { Modal, ModalContent, ModalDescription, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { errorToast, successToast } from '../../primitives/toast';

/** `BOT_LIMITS` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;

/**
 * "New agent": one small form. A name, and "Who can use it" for a person who
 * may write agents (Team needs that right); everyone else creates a Personal
 * agent. The agent works out its job from its name and from the chat, so the
 * form asks for no description, no instructions and no template.
 *
 * A missing name, or a name whose slug another agent already holds
 * (`409 bot_exists`), shows under the Name field; any other refusal shows a
 * toast. The form stays open either way. On success the dialog closes and
 * `onCreated` opens the new agent's chat.
 */
export function CreateBotDialog({
  projectId,
  open,
  onOpenChange,
  onCreated,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (bot: Bot) => void;
}) {
  const t = useTranslations('botPage.create');
  const id = useId();
  const tCreate = useTranslations('bots.create');
  const create = useCreateBot(projectId);
  const pending = create.isPending;
  // Team needs the right to write agents: the same probe the agent page gates its editor on.
  const accountId = useProjectAccountId(projectId);
  const mayCreateTeam = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;

  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<BotVisibility>('private');
  // A missing or taken name shows under the Name field; any other refused create is a toast. The form stays open.
  const [nameError, setNameError] = useState<'missing' | 'taken' | null>(null);

  // Each time the dialog opens: an empty form.
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName('');
      setVisibility('private');
      setNameError(null);
    }
  }

  const close = () => {
    if (pending) return;
    onOpenChange(false);
  };

  const submit = () => {
    if (pending) return;
    if (!name.trim()) return setNameError('missing');
    create.mutate(
      {
        name: name.trim(),
        // Without the right to write agents the choice is not offered: always Personal.
        visibility: mayCreateTeam ? visibility : 'private',
      },
      {
        onSuccess: (bot) => {
          onOpenChange(false);
          successToast(t('created'));
          onCreated(bot);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.status === 409) setNameError('taken');
          else errorToast(t('failed'));
        },
      },
    );
  };

  return (
    <Modal open={open} onOpenChange={(next) => !next && close()}>
      <ModalContent variant="base" className="space-y-0 sm:max-w-md" showCloseButton={!pending}>
        <form
          className="flex flex-col p-2"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <PaneHeader title={t('title')} description={t('description')} />
          <FieldGroup className="gap-5 px-4 pt-1 pb-4">
            <Field className="gap-1.5">
              <FieldLabel htmlFor={`${id}-name`}>{t('nameLabel')}</FieldLabel>
              <Input
                id={`${id}-name`}
                autoComplete="off"
                autoFocus
                value={name}
                maxLength={NAME_MAX}
                placeholder={t('namePlaceholder')}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? `${id}-name-error` : undefined}
                disabled={pending}
                onChange={(event) => {
                  setName(event.target.value);
                  if (nameError) setNameError(null);
                }}
              />
              {nameError ? (
                <FieldDescription id={`${id}-name-error`} role="alert" className="text-destructive text-xs">
                  {nameError === 'taken' ? tCreate('nameTaken') : t('nameRequired')}
                </FieldDescription>
              ) : null}
            </Field>
            {mayCreateTeam ? (
              <Field className="gap-1.5">
                <FieldLabel htmlFor={`${id}-visibility`}>{t('visibilityLabel')}</FieldLabel>
                <Select
                  value={visibility}
                  onValueChange={(next) => setVisibility(next as BotVisibility)}
                  disabled={pending}
                >
                  <SelectTrigger id={`${id}-visibility`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="private">{tCreate('personal')}</SelectItem>
                    <SelectItem value="workspace">{tCreate('team')}</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            ) : null}
          </FieldGroup>
          <PaneFooter>
            <Button type="button" variant="outline" onClick={close} disabled={pending}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={pending} aria-busy={pending || undefined}>
              {pending ? <Loading className="size-4 shrink-0" /> : null}
              {t('submit')}
            </Button>
          </PaneFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** The dialog's title and its one fact line. `pr-10` clears the close button. */
function PaneHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="shrink-0 space-y-1 px-4 pt-4 pr-10 pb-4">
      <ModalTitle className="text-lg font-medium">{title}</ModalTitle>
      <ModalDescription className="text-pretty">{description}</ModalDescription>
    </div>
  );
}

/** The dialog's actions, together on the right; the main action last. */
function PaneFooter({ children }: { children: ReactNode }) {
  return <div className="flex shrink-0 items-center justify-end gap-2 px-4 pt-3 pb-2">{children}</div>;
}
