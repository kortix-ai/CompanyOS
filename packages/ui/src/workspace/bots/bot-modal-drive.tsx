'use client';

import type { Bot } from '@kortix/sdk';
import { useUpdateBot } from '@kortix/sdk/react';
import { useId } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Switch } from '../../primitives/switch';
import { errorToast } from '../../primitives/toast';
import { UiLink as Link } from '../../providers/ui-provider';
import { botDriveHref } from './bot-panel';
import { BotSettingsRow } from './bot-settings-section';

/**
 * The Bot's own Drive folder (`drive_path`, `/Agents/<slug>`), as rows of the
 * General pane's card: one switch
 * (`drive_enabled`, saved at once, mounted at `/drives/agent` in every session
 * the Bot runs), then the folder's path and "Open folder" (the Files page at
 * that folder). The folder and its files stay when the switch goes off; the
 * Bot's sessions only stop mounting it.
 */
export function BotDriveRows({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('bots.modal.drive');
  const switchId = useId();
  const update = useUpdateBot(projectId);
  const enabled = bot.drive_enabled !== false;
  const path = bot.drive_path ?? null;
  const href = path ? botDriveHref(projectId, path) : null;

  return (
    <>
      <BotSettingsRow label={t('folder')} description={t('folderHint', { name: bot.name })} htmlFor={switchId}>
        <Switch
          id={switchId}
          checked={enabled}
          onCheckedChange={(next) =>
            update.mutate({ botId: bot.bot_id, input: { drive_enabled: next } }, { onError: () => errorToast(t('failed')) })
          }
        />
      </BotSettingsRow>
      {path ? (
        <BotSettingsRow label={<span className="font-mono text-xs">{path}</span>} description={t('pathHint')}>
          {href ? (
            <Button asChild variant="secondary" size="sm">
              <Link href={href}>{t('open')}</Link>
            </Button>
          ) : null}
        </BotSettingsRow>
      ) : null}
    </>
  );
}
