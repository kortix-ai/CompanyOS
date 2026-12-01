'use client';

import type { Bot, BotInboxItem } from '@kortix/sdk';
import { useBotInbox, useResolveBotInboxItem } from '@kortix/sdk/react';
import { CaretRightIcon, EyeIcon, InfoIcon, TrayIcon } from '@phosphor-icons/react';
import { useId, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyArt } from '../../primitives/empty-art';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { InlineMetaTime } from '../../primitives/inline-meta';
import { Label } from '../../primitives/label';
import { LocalTime } from '../../primitives/local-time';
import Loading from '../../primitives/loading';
import { STATUS_TEXT } from '../../primitives/status';
import { Textarea } from '../../primitives/textarea';
import { errorToast } from '../../primitives/toast';

const TIME: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };

/** A link the inbox opens in a new tab; anything else that names a file opens in the panel. */
const isUrl = (link: string) => /^https?:\/\//i.test(link);

/**
 * "Needs you": the open items the Bot raised for the viewer, newest first,
 * then a collapsed "Resolved" group that loads when opened.
 */
export function BotInbox({ projectId, bot, onOpenFile }: { projectId: string; bot: Bot; onOpenFile: (path: string) => void }) {
  const t = useTranslations('botPage.inbox');
  const tPage = useTranslations('botPage');
  const inbox = useBotInbox(projectId, bot.bot_id, { status: 'open' });

  if (inbox.isLoading) return <InboxSkeleton />;
  if (inbox.isError && !inbox.data) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" size="sm" onClick={() => void inbox.refetch()}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  const items = [...(inbox.data ?? [])].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return (
    <div className="pb-4">
      {items.length === 0 ? (
        <EmptyState
          size="sm"
          className="py-16"
          media={<EmptyArt icon={TrayIcon} />}
          title={t('emptyTitle')}
          description={t('emptyDescription', { name: bot.name })}
        />
      ) : (
        <ul className="divide-border divide-y">
          {items.map((item) => (
            <InboxItem key={item.item_id} projectId={projectId} botId={bot.bot_id} item={item} readOnly={!!bot.archived_at} onOpenFile={onOpenFile} />
          ))}
        </ul>
      )}
      <ResolvedItems projectId={projectId} botId={bot.bot_id} onOpenFile={onOpenFile} />
    </div>
  );
}

function InboxSkeleton() {
  return (
    <div aria-busy className="flex justify-center py-10">
      <Loading className="size-5" />
    </div>
  );
}

/** "Resolved": a heading that toggles the answered items, read only when opened. */
function ResolvedItems({ projectId, botId, onOpenFile }: { projectId: string; botId: string; onOpenFile: (path: string) => void }) {
  const t = useTranslations('botPage.inbox');
  const [open, setOpen] = useState(false);
  const listId = useId();
  const resolved = useBotInbox(projectId, botId, { status: 'resolved', enabled: open });
  const items = [...(resolved.data ?? [])].sort((a, b) => (b.resolved_at ?? b.created_at).localeCompare(a.resolved_at ?? a.created_at));
  return (
    <section className="pt-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((value) => !value)}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast mx-3 flex items-center gap-1 rounded-sm px-2 py-1 text-xs transition-colors outline-none focus-visible:ring-2"
      >
        {t('resolved')}
        <CaretRightIcon aria-hidden className={cn('size-3', open && 'rotate-90')} />
      </button>
      {open ? (
        <div id={listId}>
          {resolved.isLoading ? (
            <div aria-busy className="flex justify-center py-4">
              <Loading className="size-4" />
            </div>
          ) : resolved.isError && !resolved.data ? (
            <p className="text-muted-foreground px-5 py-3 text-sm">{t('resolvedLoadFailed')}</p>
          ) : items.length === 0 ? (
            <p className="text-muted-foreground px-5 py-3 text-sm">{t('resolvedEmpty')}</p>
          ) : (
            <ul className="divide-border divide-y">
              {items.map((item) => (
                <li key={item.item_id} className="space-y-1 px-5 py-4">
                  <ItemMeta item={item} />
                  <p className="text-foreground text-sm font-medium break-words">{item.title}</p>
                  {item.answer ? <p className="text-muted-foreground text-sm whitespace-pre-wrap break-words">{item.answer}</p> : null}
                  {item.link ? <InboxLink link={item.link} onOpenFile={onOpenFile} /> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

/** The kind word with its glyph, then the time. Decision, review and permission wait in the waiting hue; a report is meta ink. */
function ItemMeta({ item }: { item: BotInboxItem }) {
  const t = useTranslations('botPage.inbox');
  const report = item.kind === 'report';
  const Glyph = report ? InfoIcon : EyeIcon;
  return (
    <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <Glyph aria-hidden className={cn('size-3.5 shrink-0', report ? 'text-muted-foreground' : STATUS_TEXT.warning)} />
      <span>{t(`kind.${item.kind}`)}</span>
      <InlineMetaTime date={item.created_at}>
        <LocalTime value={item.created_at} options={TIME} className="tabular-nums" />
      </InlineMetaTime>
    </div>
  );
}

/**
 * One open item: what kind it is and when, its title and body, the result
 * under review. A decision offers its options as buttons, the Bot's pick in
 * the primary style, and takes an optional note. Review and permission take
 * a written answer; a report only needs "Mark read".
 */
function InboxItem({
  projectId,
  botId,
  item,
  readOnly,
  onOpenFile,
}: {
  projectId: string;
  botId: string;
  item: BotInboxItem;
  readOnly: boolean;
  onOpenFile: (path: string) => void;
}) {
  const t = useTranslations('botPage.inbox');
  const id = useId();
  const resolve = useResolveBotInboxItem(projectId, botId);
  const [answer, setAnswer] = useState('');
  const [sent, setSent] = useState<string | null>(null);
  const pending = resolve.isPending;
  const report = item.kind === 'report';
  const decision = item.options.length > 0;
  const note = answer.trim();

  const send = (value: string | undefined, key: string) => {
    if (pending) return;
    setSent(key);
    resolve.mutate(
      { itemId: item.item_id, ...(value ? { answer: value } : {}) },
      {
        onError: () => {
          setSent(null);
          errorToast(report ? t('markReadFailed') : t('answerFailed'));
        },
      },
    );
  };
  const busy = (key: string) => (pending && sent === key ? { 'aria-busy': true as const } : {});
  const spinner = (key: string) => (pending && sent === key ? <Loading className="size-4 shrink-0" /> : null);

  return (
    <li className="space-y-3 px-5 py-4">
      <div className="space-y-1">
        <ItemMeta item={item} />
        <p className="text-foreground text-sm font-medium break-words">{item.title}</p>
        {item.body ? <p className="text-muted-foreground text-sm whitespace-pre-wrap break-words">{item.body}</p> : null}
        {item.link ? <InboxLink link={item.link} onOpenFile={onOpenFile} /> : null}
      </div>
      {readOnly ? null : report ? (
        <Button variant="outline" size="sm" disabled={pending} {...busy('read')} onClick={() => send(undefined, 'read')}>
          {spinner('read')}
          {t('markRead')}
        </Button>
      ) : (
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          {decision ? (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-2">
                {item.options.map((option) => (
                  <Button
                    key={option}
                    size="sm"
                    variant={option === item.recommended ? 'default' : 'outline'}
                    {...busy(`option:${option}`)}
                    onClick={() => send(note ? `${option}\n\n${note}` : option, `option:${option}`)}
                  >
                    {spinner(`option:${option}`)}
                    {option}
                  </Button>
                ))}
              </div>
              {item.recommended && item.options.includes(item.recommended) ? (
                <p className="text-muted-foreground text-xs">{t('recommended', { option: item.recommended })}</p>
              ) : null}
            </div>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-answer`} className="text-muted-foreground text-xs font-normal">
              {decision ? t('noteLabel') : t('answerLabel')}
            </Label>
            <Textarea
              id={`${id}-answer`}
              value={answer}
              minHeight={52}
              maxHeight={200}
              onChange={(event) => setAnswer(event.target.value)}
            />
          </div>
          {decision ? null : (
            <Button size="sm" {...busy('resolve')} onClick={() => send(note || undefined, 'resolve')}>
              {spinner('resolve')}
              {t('sendAnswer')}
            </Button>
          )}
        </fieldset>
      )}
    </li>
  );
}

/** A URL opens in a new tab; a workspace path opens the file in this panel. */
function InboxLink({ link, onOpenFile }: { link: string; onOpenFile: (path: string) => void }) {
  const t = useTranslations('botPage.inbox');
  const className =
    'text-foreground hover:text-muted-foreground focus-visible:ring-ring duration-fast block max-w-full rounded-sm text-left text-sm underline underline-offset-4 transition-colors outline-none [overflow-wrap:anywhere] focus-visible:ring-2';
  if (isUrl(link)) {
    return (
      <a href={link} target="_blank" rel="noreferrer" className={className}>
        {t('openLink')}
      </a>
    );
  }
  return (
    <button type="button" className={cn(className, 'font-mono text-xs')} onClick={() => onOpenFile(link)}>
      {link}
    </button>
  );
}
