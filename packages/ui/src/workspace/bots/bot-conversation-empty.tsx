'use client';

import type { Bot } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { Button } from '../../primitives/button';
import { botTemplateExamples, botTemplateOf } from './bot-templates';
import { botMarkSlug } from './bot-status';

/**
 * A chat with no message yet: the Bot's face and name, one line on what it
 * does, and three first messages to start from. A pick fills the composer;
 * the person still sends it.
 */
export function BotConversationEmpty({ bot, onPick }: { bot: Bot; onPick?: (text: string) => void }) {
  const t = useTranslations('botPage');
  const template = botTemplateOf(bot);
  const line = bot.description.trim() || template?.description || t('chat.emptyDescription');
  const fromTemplate = botTemplateExamples(template);
  const examples = fromTemplate.length > 0 ? fromTemplate : [t('chat.examples.first'), t('chat.examples.second'), t('chat.examples.third')];
  return (
    <div className="mx-auto flex min-h-full w-full max-w-md flex-col items-center justify-center gap-5 px-4 py-12 text-center">
      <AgentMark slug={botMarkSlug(bot)} label={bot.name} size={28} />
      <div className="space-y-1">
        <h2 className="text-foreground text-lg font-medium text-balance">{bot.name}</h2>
        <p className="text-muted-foreground text-sm text-pretty">{line}</p>
      </div>
      {onPick ? (
        <ul aria-label={t('chat.examplesLabel')} className="flex flex-col items-center gap-2">
          {examples.map((example) => (
            <li key={example}>
              <Button variant="outline" size="sm" className="whitespace-normal" onClick={() => onPick(example)}>
                {example}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
