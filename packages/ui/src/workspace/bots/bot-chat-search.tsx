'use client';

import { listBotMessages, type Bot, type BotMessage } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { useDebounce } from '../../internal/hooks/use-debounced-value';
import { timeAgo } from '../../internal/lib/relative-time';
import { cn } from '../../lib/utils';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import { CommandInput, CommandItem, CommandList, CommandPopover, CommandPopoverContent, CommandPopoverTrigger } from '../../primitives/command';
import Hint from '../../primitives/hint';
import { Kbd, KbdGroup } from '../../primitives/kbd';
import { markdownToPlainText } from '../spaces/space-timeline';
import { parseReply, postWords } from './bot-conversation-items';
import { MOD_KEY } from './tasks/task-model';

/** The matches one search lists, newest first. */
const HITS_MAX = 50;
/** The words kept before a match, so it stands in the first line of its row. */
const LEAD_CHARS = 32;

export interface ChatHit {
  id: string;
  author: BotMessage['author'];
  at: string;
  before: string;
  match: string;
  after: string;
}

/**
 * The rows of a search, newest first. The server matches the stored text, with
 * its markup and the message it answers; a row shows the words the chat draws,
 * so a match in neither is left out, and so is a notice, which the chat hides.
 */
export function chatHits(messages: readonly BotMessage[], query: string): ChatHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return messages
    .filter((message) => message.source !== 'notice')
    .flatMap((message) => {
      const drawn = message.author === 'agent' ? markdownToPlainText(postWords(message.text)) : parseReply(message.text).text;
      const words = drawn.replace(/\s+/g, ' ').trim();
      const at = words.toLowerCase().indexOf(needle);
      if (at < 0) return [];
      // Start at a word, never inside one.
      const from = at > LEAD_CHARS ? words.indexOf(' ', at - LEAD_CHARS) + 1 : 0;
      const start = from > at ? at : from;
      return [
        {
          id: message.message_id,
          author: message.author,
          at: message.created_at,
          before: (start > 0 ? '… ' : '') + words.slice(start, at),
          match: words.slice(at, at + needle.length),
          after: words.slice(at + needle.length, at + needle.length + 160),
        },
      ];
    })
    .reverse();
}

/**
 * Find a message in this chat: the header's magnifier, or ⌘F. The server
 * searches the whole chat, not only the page on screen. A row scrolls the chat
 * to its message and rings it. ⌘F again, with the list open, is the browser's
 * own find.
 */
export function BotChatSearch({ projectId, bot, onFind }: { projectId: string; bot: Pick<Bot, 'bot_id' | 'name'>; onFind: (messageId: string) => void }) {
  const t = useTranslations('botPage.chatSearch');
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const typed = text.trim();
  const query = useDebounce(typed, 200);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useQuery({
    // Beside the chat's own pages, not under them: a send must not rewrite a search as if it were a page.
    queryKey: [...qk.project.bots(projectId), 'message-search', bot.bot_id, query],
    queryFn: () => listBotMessages(projectId, bot.bot_id, { q: query, limit: HITS_MAX }),
    enabled: open && query !== '',
    staleTime: 0,
    placeholderData: keepPreviousData,
  });
  const hits = useMemo(() => (query && typed ? chatHits(search.data?.messages ?? [], query) : []), [search.data, query, typed]);
  // The answer is of the words in the field: until then "No messages" would be a guess.
  const settled = typed === query && !search.isPlaceholderData && search.isFetched;

  const change = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setText('');
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f') return;
      // The panel beside the chat (a terminal, a file) keeps its own find; so does a dialog on top, or a chat not on screen.
      if (event.defaultPrevented || hasOpenFloatingLayer() || !trigger.current?.getClientRects().length) return;
      if (event.target instanceof Element && event.target.closest('[data-bot-panel]')) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <CommandPopover open={open} onOpenChange={change}>
      <Hint
        side="bottom"
        label={
          <span className="flex items-center gap-1.5">
            {t('open')}
            <KbdGroup>
              <Kbd>{MOD_KEY}</Kbd>
              <Kbd>F</Kbd>
            </KbdGroup>
          </span>
        }
      >
        <CommandPopoverTrigger>
          <Button ref={trigger} variant="ghost" size="icon" aria-label={t('open')} aria-keyshortcuts="Meta+F Control+F" className={cn(open && 'bg-active')}>
            <MagnifyingGlassIcon />
          </Button>
        </CommandPopoverTrigger>
      </Hint>
      <CommandPopoverContent side="bottom" align="end" className="w-90 max-w-[calc(100vw-1rem)]">
        <CommandInput compact autoFocus value={text} onValueChange={setText} placeholder={t('placeholder', { name: bot.name })} aria-label={t('open')} />
        {typed ? (
          <CommandList className="max-h-80 p-1" aria-busy={!settled || undefined}>
            {hits.map((hit) => (
              <CommandItem
                key={hit.id}
                value={hit.id}
                className="flex-col items-stretch gap-0.5"
                onSelect={() => {
                  change(false);
                  onFind(hit.id);
                }}
              >
                <span className="text-muted-foreground flex items-center justify-between gap-2 text-xs">
                  <span className="truncate">{hit.author === 'agent' ? bot.name : t('you')}</span>
                  <time dateTime={hit.at} className="shrink-0 tabular-nums">
                    {timeAgo(hit.at, locale)}
                  </time>
                </span>
                <span className="text-muted-foreground line-clamp-2 text-sm wrap-anywhere">
                  {hit.before}
                  <mark className="text-foreground bg-transparent font-medium">{hit.match}</mark>
                  {hit.after}
                </span>
              </CommandItem>
            ))}
            {settled && hits.length === 0 ? (
              <p role="status" className="text-muted-foreground px-3 py-6 text-center text-xs">
                {search.isError ? t('failed') : t('empty')}
              </p>
            ) : null}
          </CommandList>
        ) : null}
      </CommandPopoverContent>
    </CommandPopover>
  );
}
