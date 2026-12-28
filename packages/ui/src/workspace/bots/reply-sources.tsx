'use client';

import { deriveTurnSources, getSessionLogPage } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { ErrorState } from '../../primitives/error-state';
import { Button } from '../../primitives/button';
import { Modal, ModalBody, ModalContent, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { SourceList } from '../../session/turn/turn-sources';

/** The newest messages of the session's log read for its sources: a long one names its last pages first. */
const LOG_LIMIT = 200;

/**
 * The web pages behind a reply: every page the session that wrote it searched
 * or read. The chat holds only the reply's words, so the session's log is read
 * when somebody asks.
 */
export function ReplySources({ projectId, sessionId, onClose }: { projectId: string; sessionId: string; onClose: () => void }) {
  const t = useTranslations('botPage.chat');
  const tBot = useTranslations('botPage');
  const sources = useQuery({
    queryKey: ['agent-reply-sources', projectId, sessionId],
    queryFn: async () => {
      const page = await getSessionLogPage(projectId, sessionId, { limit: LOG_LIMIT });
      return deriveTurnSources((page?.messages ?? []).flatMap((message) => message.blocks.flatMap((block) => (block.type === 'tool_call' ? [block] : []))));
    },
  });
  return (
    <Modal open onOpenChange={(open) => !open && onClose()}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('sources')}</ModalTitle>
        </ModalHeader>
        <ModalBody className="max-h-[60vh] min-h-32 overflow-y-auto">
          {sources.isPending ? (
            <div aria-busy className="flex flex-col gap-3 py-2">
              {['w-2/3', 'w-4/5', 'w-1/2'].map((width) => (
                <Skeleton key={width} className={`h-4 py-0 ${width}`} />
              ))}
            </div>
          ) : sources.isError ? (
            <ErrorState
              size="sm"
              title={t('sourcesFailed')}
              action={
                <Button variant="outline" onClick={() => void sources.refetch()}>
                  {tBot('tryAgain')}
                </Button>
              }
            />
          ) : sources.data.length > 0 ? (
            <SourceList sources={sources.data} />
          ) : (
            <p className="text-muted-foreground py-2 text-sm">{t('sourcesNone')}</p>
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
