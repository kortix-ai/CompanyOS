'use client';

import type { Bot } from '@kortix/sdk';
import { useProjectAccountId, useUpdateBot } from '@kortix/sdk/react';
import { useState } from 'react';

import { AgentShareDialog } from '../../customize/agents/agent-share-dialog';
import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { errorToast, successToast } from '../../primitives/toast';
import { BOT_SETTINGS_CARD, BotSettingsRow } from './bot-settings-section';

/**
 * Who may use the Bot. A Bot's access is its agent's IAM grants; there is no
 * second access model.
 *
 * The sharing state comes from `bot.visibility`; `bot.personal` only says the
 * viewer created it (sharing keeps the owner, so it stays true).
 *
 * - Personal and not shared (`visibility: 'private'`): granted to its creator
 *   alone. One row, "Only you", and, for a person who may write agents (the
 *   right a Team Bot needs), "Share with workspace" behind a confirm. It sends
 *   `visibility: 'workspace'`, which grants the agent to the whole workspace
 *   and makes it a Team Bot.
 * - Team: one row and "Manage access", which opens the agent page's Share
 *   dialog (`AgentShareDialog`): the same grants, the same rules. A Bot the
 *   viewer created says they own it.
 *
 * Every person who may use a Bot gets their own one-to-one chat with it, so
 * sharing never shows anyone else's messages.
 */
export function BotAccessPane({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('bots.modal.access');
  const accountId = useProjectAccountId(projectId);
  const mayWriteAgents = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;
  // The share dialog edits agent grants, which needs `project.members.manage`; without it the dialog renders nothing.
  const mayManageAccess = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, { accountId }).allowed === true && bot.access.share;
  const update = useUpdateBot(projectId);
  const mayShareWithWorkspace = mayWriteAgents && bot.access.share;
  const [confirming, setConfirming] = useState(false);
  const [sharing, setSharing] = useState(false);

  if (bot.personal && bot.visibility !== 'workspace') {
    return (
      <div className={BOT_SETTINGS_CARD}>
        <BotSettingsRow label={t('personalTitle')} description={t('personalHint', { name: bot.name })}>
          {mayManageAccess || mayShareWithWorkspace ? (
            <div className="flex items-center gap-2">
              {mayManageAccess ? (
                <Button variant="ghost" onClick={() => setSharing(true)}>
                  {t('manage')}
                </Button>
              ) : null}
              {mayShareWithWorkspace ? (
                <Button variant="secondary" onClick={() => setConfirming(true)}>
                  {t('shareWithWorkspace')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </BotSettingsRow>
        {mayManageAccess ? (
          <AgentShareDialog projectId={projectId} agentName={bot.bot_id} open={sharing} onOpenChange={setSharing} />
        ) : null}
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={t('shareTitle', { name: bot.name })}
          description={t('shareDescription', { name: bot.name })}
          confirmLabel={t('share')}
          isPending={update.isPending}
          onConfirm={() =>
            update.mutate(
              { botId: bot.bot_id, input: { visibility: 'workspace' } },
              {
                onSuccess: () => {
                  setConfirming(false);
                  successToast(t('shared', { name: bot.name }));
                },
                onError: () => errorToast(t('shareFailed')),
              },
            )
          }
        />
      </div>
    );
  }

  return (
    <div className={BOT_SETTINGS_CARD}>
      <BotSettingsRow label={t('teamTitle')} description={t(bot.personal ? 'ownedHint' : 'teamHint', { name: bot.name })}>
        {mayManageAccess ? (
          <Button variant="secondary" onClick={() => setSharing(true)}>
            {t('manage')}
          </Button>
        ) : null}
      </BotSettingsRow>
      {mayManageAccess ? (
        <AgentShareDialog projectId={projectId} agentName={bot.bot_id} open={sharing} onOpenChange={setSharing} />
      ) : null}
    </div>
  );
}
