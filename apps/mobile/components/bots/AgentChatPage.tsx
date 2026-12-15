/**
 * AgentChatPage — the caller's chat with an Agent (`kortix_bot`), shown in
 * the project's view route as the tab-store page `page:agent:<botId>`.
 *
 * Opening the chat creates no session. The chat is its stored messages
 * (`useBotMessages`); a person writes with `useSendBotMessage`. A top-level
 * message starts a thread; the server gives each thread its own worker
 * session, and the Agent answers in that thread. Replies show under their
 * root, a long thread folds to its newest three, and each thread ends with
 * its reply count as the Reply control: a tap makes the next send a reply
 * in that thread (`thread_root_id`).
 *
 *   header    The floating hamburger and the Agent's mark and name.
 *   list      Inverted: the newest at the bottom, older pages load at the top.
 *             Person messages are the thread's bubble on the right; the
 *             Agent's are plain markdown on the left; a notice is a centred
 *             muted line.
 *   composer  The app's `Composer`, "Replying to …" in its header while a
 *             thread is picked. The text clears on send; a refused send puts
 *             it back and shows a toast.
 *   live      While a thread works (a running worker, or a person's message
 *             with no reply yet), the messages and the chat re-read every 5 s.
 *
 * An older server answers the chat without `workers`: its `session_id` is the
 * chat session, and `onOpenSession` opens it as an ordinary thread. A chat
 * from before threads keeps that session (`session_id` no worker holds, then
 * `previous_session_ids`): an "Earlier conversation" row at the top of the
 * list opens the newest one the same way. Each thread's footer has "View
 * work", which opens the thread's worker session through `onOpenSession`.
 */

import * as React from 'react';
import { FlatList, Keyboard, View, type ListRenderItem, type TextInputInstance } from 'react-native';
import { KeyboardAvoidingView, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Reanimated, { useAnimatedStyle } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';
import { useIsFocused } from 'expo-router/react-navigation';
import { useTranslation } from 'react-i18next';
import type { Bot } from '@kortix/sdk';
import { useBotChat, useBotMessages, useSendBotMessage, type BotMessageDraft } from '@kortix/sdk/react';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { Composer } from '@/components/kortix/composer';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { TextShimmer } from '@/components/kortix/text-shimmer';
import { useToast } from '@/components/kortix/toast-provider';
import { BotThreadMark, useMarkBotReadWhileVisible } from '@/components/bots/bot-chat';
import { FLOATING_MENU_CLEARANCE, FloatingMenuButton } from '@/components/session/FloatingMenuButton';
import { SessionThreadTitle } from '@/components/session/SessionThreadTitle';
import { TextPartBlock } from '@/components/session/turn/text-part';
import { MessageBody, UserMessageBubble } from '@/components/session/turn/user-message';
import { AgentPixelMark } from '@/components/session/tool/shared/agent-pixel-mark';
import {
  agentChatRows,
  agentChatThreads,
  chatHasThreads,
  earlierChatSessionIds,
  noticePlainText,
  sendErrorKey,
  threadExcerpt,
  threadWorkSessions,
  workingThreadIds,
  type AgentChatRow,
} from '@/lib/bots/agent-chat';
import { botMarkSlug } from '@/lib/bots/bot-rows';
import { haptics } from '@/lib/haptics';
import { ArrowBendUpLeftIcon, ClockCounterClockwiseIcon, FileTextIcon, XIcon } from '@/lib/icons';

/** The thread composer's resting gap and its gap to the keyboard (ProjectHome's values). */
const COMPOSER_BOTTOM_GAP = 12;
const KEYBOARD_GAP = 12;
/** Re-read interval while a thread works (the SDK's live DM interval). */
const LIVE_MS = 5_000;
/** How often "Working…" re-checks a send that has no reply yet. */
const AWAIT_TICK_MS = 15_000;
/** Mention chips have no sessions to name here. */
const NO_SESSIONS: { id: string; title: string }[] = [];

interface ReplyTarget {
  rootId: string;
  excerpt: string;
}

export function AgentChatPage({
  projectId,
  bot,
  botMissing = false,
  onOpenDrawer,
  onOpenSession,
}: {
  projectId: string;
  /** Null while the Agent list loads, and when the list holds no such Agent. */
  bot: Bot | null;
  /** The Agent list loaded without this Agent (removed, or no access): the not-found state. */
  botMissing?: boolean;
  onOpenDrawer: () => void;
  /** A session of the chat (an older server's chat, an earlier conversation, a thread's work): open it as an ordinary thread. */
  onOpenSession: (bot: Bot, sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const isFocused = useIsFocused();
  const botId = bot?.bot_id ?? null;

  // Gets or creates the chat (a POST): no session starts. Each mount asks again.
  const chat = useBotChat(projectId, botId);
  const chatData = chat.data;
  const threaded = !!chatData && chatHasThreads(chatData);

  // An older server: the chat is a session. Open it once this mount's read confirmed it.
  const legacySessionId = chatData && !threaded && chat.isFetchedAfterMount ? chatData.session_id : '';
  const openedLegacyRef = React.useRef(false);
  React.useEffect(() => {
    if (!bot || !legacySessionId || openedLegacyRef.current) return;
    openedLegacyRef.current = true;
    onOpenSession(bot, legacySessionId);
  }, [bot, legacySessionId, onOpenSession]);

  // "Working…" for a send with no reply yet expires on a timer, not only on new data.
  const [now, setNow] = React.useState(() => Date.now());
  const [working, setWorking] = React.useState(false);
  const workerSessionIds = React.useMemo(
    () => (chatData?.workers ?? []).filter((w) => w.status === 'running').map((w) => w.session_id),
    [chatData?.workers]
  );
  const dm = useBotMessages(projectId, botId, {
    enabled: threaded,
    sessionIds: workerSessionIds,
    live: working,
  });
  const threads = React.useMemo(() => agentChatThreads(dm.messages), [dm.messages]);
  const workingIds = React.useMemo(() => workingThreadIds(chatData, threads, now), [chatData, threads, now]);
  const anyWorking = workingIds.size > 0;
  React.useEffect(() => setWorking(anyWorking), [anyWorking]);

  // While a thread works, the chat (its workers) re-reads with the messages, and the clock ticks.
  const refetchChat = chat.refetch;
  React.useEffect(() => {
    if (!anyWorking || !isFocused) return;
    const live = setInterval(() => void refetchChat(), LIVE_MS);
    const tick = setInterval(() => setNow(Date.now()), AWAIT_TICK_MS);
    return () => {
      clearInterval(live);
      clearInterval(tick);
    };
  }, [anyWorking, isFocused, refetchChat]);
  // A new message moves the clock, so a reply ends "Working…" at once.
  const lastSeq = dm.messages.at(-1)?.seq ?? 0;
  React.useEffect(() => setNow(Date.now()), [lastSeq]);

  useMarkBotReadWhileVisible(projectId, bot, isFocused && threaded);

  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set());
  const workSessions = React.useMemo(() => threadWorkSessions(chatData, threads), [chatData, threads]);
  const rows = React.useMemo(
    () => agentChatRows(threads, expanded, workingIds, workSessions),
    [threads, expanded, workingIds, workSessions]
  );
  // The chat's session from before threads (newest first): the list's top row opens the newest.
  const earlierSessionId = (threaded && chatData ? earlierChatSessionIds(chatData) : [])[0] ?? null;
  // Inverted list: the newest row first.
  const listRows = React.useMemo(() => [...rows].reverse(), [rows]);

  const [replyTo, setReplyTo] = React.useState<ReplyTarget | null>(null);
  const [value, setValue] = React.useState('');
  const listRef = React.useRef<FlatList<AgentChatRow>>(null);
  const inputRef = React.useRef<TextInputInstance>(null);
  const send = useSendBotMessage(projectId, botId ?? '');
  const { mutateAsync: sendMessage } = send;

  const pickThread = React.useCallback(
    (rootId: string) => {
      haptics.selection();
      const root = threads.find((thread) => thread.rootId === rootId)?.root;
      setReplyTo({ rootId, excerpt: threadExcerpt(root?.text ?? '') });
      // Reply means type now: the keyboard opens on the composer.
      inputRef.current?.focus();
    },
    [threads]
  );
  const openSession = React.useCallback(
    (sessionId: string) => {
      if (!bot) return;
      haptics.tap();
      onOpenSession(bot, sessionId);
    },
    [bot, onOpenSession]
  );
  const expandThread = React.useCallback((rootId: string) => {
    haptics.selection();
    setExpanded((prev) => new Set(prev).add(rootId));
  }, []);

  const handleSubmit = React.useCallback(() => {
    const text = value.trim();
    if (!text || !threaded || !bot) return;
    const target = replyTo;
    const draft: BotMessageDraft = { text, ...(target ? { thread_root_id: target.rootId } : {}) };
    haptics.tap();
    setValue('');
    setReplyTo(null);
    setNow(Date.now());
    // A new thread lands at the bottom: show it. A reply shows in its thread, where the person is.
    if (!target) listRef.current?.scrollToOffset({ offset: 0, animated: true });
    sendMessage(draft).catch((error: unknown) => {
      toast.error(t(sendErrorKey(error), { name: bot.name }));
      // Give the words back, unless the person already typed something new.
      setValue((current) => (current ? current : text));
      if (target) setReplyTo((current) => current ?? target);
    });
  }, [value, threaded, bot, replyTo, sendMessage, toast, t]);

  // The composer rests on the safe-area line and rides the keyboard (ProjectHome's rule).
  const restingGap = Math.max(insets.bottom, COMPOSER_BOTTOM_GAP);
  const { progress } = useReanimatedKeyboardAnimation();
  const composerStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: progress.value * (restingGap - KEYBOARD_GAP) }],
  }));

  const renderItem = React.useCallback<ListRenderItem<AgentChatRow>>(
    ({ item }) => (
      <ChatRow row={item} isDark={isDark} onReply={pickThread} onExpand={expandThread} onOpenSession={openSession} />
    ),
    [isDark, pickThread, expandThread, openSession]
  );
  const earlierRow = earlierSessionId ? (
    <EarlierConversationRow onPress={() => openSession(earlierSessionId)} />
  ) : null;

  const failed = (chat.isError && !chatData) || (dm.isError && dm.messages.length === 0);
  const loading = !bot || !chatData || !threaded || dm.isLoading;
  const { loadOlder, hasOlder, isLoadingOlder } = dm;
  const retry = React.useCallback(() => {
    haptics.tap();
    void refetchChat();
    void dm.refetch();
  }, [refetchChat, dm]);

  const title = bot ? (
    <SessionThreadTitle title={bot.name} leading={<BotThreadMark bot={bot} />} />
  ) : undefined;

  return (
    <View className="flex-1 bg-background">
      <KeyboardAvoidingView className="flex-1" behavior="padding">
        <View className="flex-1">
          {botMissing && !bot ? (
            <View className="flex-1 items-center justify-center gap-2 px-8">
              <Text variant="small" className="text-center leading-5">
                {t('bots.chat.notFoundTitle')}
              </Text>
              <Text variant="muted" className="text-center">
                {t('bots.chat.notFoundDescription')}
              </Text>
            </View>
          ) : failed ? (
            <View className="flex-1 items-center justify-center gap-2 px-4">
              <Text variant="small" className="leading-5">
                {t('bots.chat.loadFailed')}
              </Text>
              <Button variant="secondary" size="sm" onPress={retry}>
                <Text>{t('bots.chat.tryAgain')}</Text>
              </Button>
            </View>
          ) : loading ? (
            <View className="flex-1 items-center justify-center">
              <KortixLoader />
            </View>
          ) : rows.length === 0 ? (
            <View className="flex-1" style={{ paddingTop: insets.top + FLOATING_MENU_CLEARANCE }}>
              {earlierRow}
              <View className="flex-1 items-center justify-center gap-3 px-8" onTouchStart={Keyboard.dismiss}>
                <AgentPixelMark slug={botMarkSlug(bot)} size={21} tile={32} />
                <Text className="text-center text-muted-foreground">{t('bots.chat.empty', { name: bot.name })}</Text>
              </View>
            </View>
          ) : (
            <FlatList
              ref={listRef}
              inverted
              data={listRows}
              keyExtractor={rowKey}
              renderItem={renderItem}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              // Inverted: the top padding is the bottom of the screen, the bottom padding its top.
              contentContainerStyle={{ paddingTop: 16, paddingBottom: insets.top + FLOATING_MENU_CLEARANCE }}
              onEndReached={hasOlder ? () => void loadOlder() : undefined}
              onEndReachedThreshold={0.5}
              // Inverted: the footer is the top of the list. Older pages load there; the
              // earlier conversation shows once nothing older is left.
              ListFooterComponent={
                isLoadingOlder ? (
                  <View className="items-center py-3">
                    <KortixLoader customSize={16} />
                  </View>
                ) : hasOlder ? undefined : (
                  earlierRow ?? undefined
                )
              }
            />
          )}

          <Reanimated.View className="px-4" style={[{ paddingBottom: restingGap }, composerStyle]}>
            <Composer
              projectId={projectId}
              value={value}
              onChangeText={setValue}
              onSubmit={handleSubmit}
              placeholder={bot ? t('bots.chat.placeholder', { name: bot.name }) : undefined}
              disabled={!threaded}
              inputRef={inputRef}
              header={replyTo ? <ReplyChip target={replyTo} onCancel={() => setReplyTo(null)} /> : undefined}
            />
          </Reanimated.View>
        </View>
      </KeyboardAvoidingView>

      <FloatingMenuButton onPress={onOpenDrawer} fade title={title} />
    </View>
  );
}

const rowKey = (row: AgentChatRow) => row.key;

/** The composer's header while a thread is picked: what the send replies to, and an X. */
function ReplyChip({ target, onCancel }: { target: ReplyTarget; onCancel: () => void }) {
  const { t } = useTranslation();
  return (
    <View className="flex-row items-center gap-2">
      <Icon as={ArrowBendUpLeftIcon} size={16} className="text-muted-foreground" />
      <Text variant="muted" numberOfLines={1} className="flex-1 leading-5">
        {target.excerpt ? t('bots.chat.replyingTo', { excerpt: target.excerpt }) : t('bots.chat.replyingInThread')}
      </Text>
      <Button variant="ghost" size="icon-sm" onPress={onCancel} accessibilityLabel={t('bots.chat.cancelReply')}>
        <Icon as={XIcon} size={16} className="text-muted-foreground" />
      </Button>
    </View>
  );
}

/** The list's top row in a chat from before threads: opens that conversation's session. */
function EarlierConversationRow({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <View className="mb-3 items-start px-1">
      <Button variant="ghost" size="sm" onPress={onPress}>
        <Icon as={ClockCounterClockwiseIcon} size={16} className="text-muted-foreground" />
        <Text className="text-muted-foreground">{t('bots.chat.earlierConversation')}</Text>
      </Button>
    </View>
  );
}

const ChatRow = React.memo(function ChatRow({
  row,
  isDark,
  onReply,
  onExpand,
  onOpenSession,
}: {
  row: AgentChatRow;
  isDark: boolean;
  onReply: (rootId: string) => void;
  onExpand: (rootId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  if (row.kind === 'earlier') {
    return (
      <View className="mt-3 items-start px-1">
        <Button variant="ghost" size="sm" onPress={() => onExpand(row.threadId)}>
          <Text className="text-muted-foreground">{t('bots.chat.earlierReplies', { count: row.count })}</Text>
        </Button>
      </View>
    );
  }
  if (row.kind === 'footer') {
    const label = row.replyCount > 0 ? t('bots.chat.replies', { count: row.replyCount }) : t('bots.chat.reply');
    const workSessionId = row.workSessionId;
    return (
      <View className="mt-1 gap-1 px-1">
        {row.working ? (
          <TextShimmer variant="muted" tone="muted" numberOfLines={1} containerStyle={{ paddingTop: 8, paddingHorizontal: 12 }}>
            {t('bots.chat.working')}
          </TextShimmer>
        ) : null}
        <View className="flex-row items-center">
          <Button
            variant="ghost"
            size="sm"
            onPress={() => onReply(row.threadId)}
            accessibilityLabel={t('bots.chat.replyLabel', { replies: label })}>
            <Icon as={ArrowBendUpLeftIcon} size={16} className="text-muted-foreground" />
            <Text className="text-muted-foreground">{label}</Text>
          </Button>
          {workSessionId ? (
            <Button variant="ghost" size="sm" onPress={() => onOpenSession(workSessionId)}>
              <Text className="text-muted-foreground">{t('bots.chat.viewWork')}</Text>
            </Button>
          ) : null}
        </View>
      </View>
    );
  }
  const { message } = row;
  // A new thread sits 24pt below the one before it; a reply 12pt below its message.
  const gap = row.first ? 'mt-6' : 'mt-3';
  if (message.source === 'notice') {
    return (
      <View className={`${gap} px-8`}>
        <Text variant="muted" className="text-center">
          {noticePlainText(message.text)}
        </Text>
      </View>
    );
  }
  const files = message.files.length > 0 ? <MessageFiles paths={message.files.map((f) => f.path)} /> : null;
  if (message.author === 'person') {
    return (
      <View className={`${gap} px-4`}>
        <View className="items-end self-end gap-1.5" style={{ maxWidth: '80%' }}>
          {message.text ? (
            <UserMessageBubble isDark={isDark} fullText={message.text}>
              <MessageBody text={message.text} sessions={NO_SESSIONS} />
            </UserMessageBubble>
          ) : null}
          {files}
        </View>
      </View>
    );
  }
  return (
    <View className={`${gap} gap-1.5 px-4`}>
      {message.text ? <TextPartBlock text={message.text} isDark={isDark} revealKey={message.message_id} /> : null}
      {files}
    </View>
  );
});

/** The files a message carries: one muted line each, by name. */
function MessageFiles({ paths }: { paths: string[] }) {
  return (
    <View className="gap-1">
      {paths.map((path) => (
        <View key={path} className="flex-row items-center gap-1.5">
          <Icon as={FileTextIcon} size={16} className="text-muted-foreground" />
          <Text variant="muted" numberOfLines={1} className="shrink leading-5">
            {path.split('/').pop() || path}
          </Text>
        </View>
      ))}
    </View>
  );
}
