'use client';

import { ApiError, type BotAvatar } from '@kortix/sdk';
import { useCreateBot } from '@kortix/sdk/react';
import { useId, useState } from 'react';

import { useTranslations } from '../../i18n';
import { PixelBotAvatar, PixelBotPicker } from '../../internal/components/pixel-bot';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { Field, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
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
import { StatusDot } from '../../primitives/status';
import { errorToast } from '../../primitives/toast';
import { useUiRouter } from '../../providers/ui-provider';

/** `BOT_LIMITS.name` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;

/**
 * "New agent" with `kortix_v2_ux` on: one field, the name. Create makes the
 * Agent at once (`POST /bots` writes its block, with every tool and the
 * default instructions, and grants it to the creator) and opens its chat,
 * where the person tells it what to do. No session of My Kortix and no change
 * request stand between the form and the Agent.
 *
 * A name another agent holds (`409 bot_exists`) shows under the field; any
 * other refusal is a toast. The dialog stays open either way, and it cannot
 * be closed while the create runs.
 */
export function QuickAgentDialog({
  projectId,
  open,
  onOpenChange,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('botPage.create');
  const tAgent = useTranslations('agentEditor.tabs');
  const id = useId();
  const create = useCreateBot(projectId);
  const router = useUiRouter();
  const pending = create.isPending;
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState<BotAvatar | undefined>(undefined);
  const [taken, setTaken] = useState(false);

  // Each time the dialog opens: an empty form.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName('');
      setAvatar(undefined);
      setTaken(false);
    }
  }

  const trimmed = name.trim();
  const previewSlug = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'new-agent';

  const submit = () => {
    if (pending || !trimmed) return;
    create.mutate(
      {
        name: trimmed,
        ...(avatar ? { avatar, ...(avatar.color ? { color: avatar.color } : {}) } : {}),
      },
      {
        onSuccess: (bot) => {
          onOpenChange(false);
          const chat = uiRoutes().bots?.(projectId, bot.bot_id);
          if (chat) router.push(chat);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.status === 409) setTaken(true);
          else errorToast(t('failed'));
        },
      },
    );
  };

  return (
    <Modal open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <ModalContent className="lg:max-w-md" showCloseButton={!pending}>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <ModalHeader>
            <ModalTitle>{t('title')}</ModalTitle>
            <ModalDescription>{t('description')}</ModalDescription>
          </ModalHeader>
          <ModalBody>
            <div className="flex items-start gap-3">
              <PixelBotPicker
                slug={previewSlug}
                color={avatar?.color}
                avatar={avatar}
                onChange={setAvatar}
                onReset={() => setAvatar(undefined)}
              >
                <button
                  type="button"
                  aria-label="Customize agent avatar"
                  className="bg-secondary hover:bg-hover focus-visible:ring-ring mt-5 inline-flex size-12 shrink-0 cursor-pointer items-center justify-center rounded-xl transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2"
                >
                  <PixelBotAvatar slug={previewSlug} color={avatar?.color} avatar={avatar} size={40} interactive />
                </button>
              </PixelBotPicker>
              <Field className="min-w-0 flex-1">
                <FieldLabel htmlFor={`${id}-name`}>{t('nameLabel')}</FieldLabel>
                <Input
                  id={`${id}-name`}
                  autoFocus
                  autoComplete="off"
                  value={name}
                  maxLength={NAME_MAX}
                  placeholder={t('namePlaceholder')}
                  aria-invalid={taken || undefined}
                  aria-describedby={taken ? `${id}-name-error` : undefined}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (taken) setTaken(false);
                  }}
                />
                {taken ? (
                  <p id={`${id}-name-error`} role="alert" className="text-foreground flex items-center gap-1.5 text-xs">
                    <StatusDot tone="destructive" />
                    {tAgent('nameTaken')}
                  </p>
                ) : null}
              </Field>
            </div>
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" className="w-full sm:w-auto" disabled={pending} onClick={() => onOpenChange(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" className="w-full sm:w-auto" disabled={pending || !trimmed} aria-busy={pending || undefined}>
              {pending ? <Loading className="size-4 shrink-0" /> : null}
              {t('submit')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}
