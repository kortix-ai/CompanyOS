/**
 * The project home's suggestion rows (Jay, 2026-12-21): up to
 * four rows above the composer, each a 22pt logo or glyph and a one- or
 * two-line title. No cards, no borders: the rows sit on the page.
 *
 * The rows come from `buildHomeSuggestions`: connected connectors (their own
 * logo), an image on the clipboard, then everyday work prompts, shuffled
 * fresh each time the rows appear (`useShuffleSeed`). They show only while the draft is empty,
 * and fade in one after another.
 */
import * as Clipboard from 'expo-clipboard';
import * as React from 'react';
import { AppState, Pressable, View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { useFocusEffect } from 'expo-router/react-navigation';

import { ConnectorAppMark } from '@/components/session/connector-handshake';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import {
  BookOpenIcon,
  BrainIcon,
  CalendarIcon,
  ChatIcon,
  EnvelopeIcon,
  GlobeIcon,
  ImageIcon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  NotePencilIcon,
  PencilSimpleIcon,
  PresentationChartIcon,
  SparkleIcon,
  type AppIcon,
} from '@/lib/icons';
import { useConnectors } from '@/lib/projects/hooks';
import { isConnectorConnected } from '@/lib/session/connector-handoff';
import { buildHomeSuggestions, type HomeSuggestion } from '@/lib/session/home-suggestions';
import mobileType from '@/lib/ui/type-scale.json';

const MARK_SIZE = 22;
const ROW_STAGGER_MS = 45;

/** A glyph for each general prompt; connectors draw their own logo. */
const PROMPT_GLYPHS: Record<string, AppIcon> = {
  'prompt:research-brief': MagnifyingGlassIcon,
  'prompt:weekly-update': NotePencilIcon,
  'prompt:notes-to-tasks': ListChecksIcon,
  'prompt:build-page': GlobeIcon,
  'prompt:email-draft': EnvelopeIcon,
  'prompt:plan-week': CalendarIcon,
  'prompt:slides-outline': PresentationChartIcon,
  'prompt:explain-simply': BookOpenIcon,
  'prompt:meeting-prep': ChatIcon,
  'prompt:compare-options': BrainIcon,
  'prompt:proofread': PencilSimpleIcon,
};

function scheduleDeferredRead(callback: () => void): () => void {
  const g = globalThis as unknown as {
    requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  let cancelled = false;
  let cancelIdle: (() => void) | null = null;
  const run = () => {
    if (cancelled) return;
    if (typeof g.requestIdleCallback === 'function') {
      const id = g.requestIdleCallback(() => {
        if (!cancelled) callback();
      }, { timeout: 400 });
      cancelIdle = () => g.cancelIdleCallback?.(id);
    } else {
      const timer = setTimeout(() => {
        if (!cancelled) callback();
      }, 0);
      cancelIdle = () => clearTimeout(timer);
    }
  };
  const frame =
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : (run(), null);
  return () => {
    cancelled = true;
    if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    cancelIdle?.();
  };
}

/**
 * True while the clipboard holds an image. `hasImageAsync` reads only the
 * pasteboard's types, so iOS shows no paste prompt. Deferred past frame 0 via
 * `requestIdleCallback` (`InteractionManager` was removed in RN 0.88) so
 * Android Binder IPC does not block initial mount. Read again whenever the app
 * returns to the foreground: a screenshot taken meanwhile shows up.
 */
function useClipboardHasImage(): boolean {
  const [hasImage, setHasImage] = React.useState(false);
  React.useEffect(() => {
    let alive = true;
    let cancelPending: (() => void) | null = null;
    const read = () => {
      cancelPending?.();
      cancelPending = scheduleDeferredRead(() => {
        cancelPending = null;
        if (!alive) return;
        Clipboard.hasImageAsync()
          .then((value) => {
            if (alive) setHasImage(value);
          })
          .catch(() => {
            if (alive) setHasImage(false);
          });
      });
    };
    read();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') read();
    });
    return () => {
      alive = false;
      cancelPending?.();
      sub.remove();
    };
  }, []);
  return hasImage;
}

function newSeed(): number {
  return Math.floor(Math.random() * 2 ** 31);
}

/**
 * The shuffle's seed: new each time the rows appear, each time the project
 * home comes back into view, and each time the app returns to the
 * foreground. It never changes while the rows sit on screen, so a refetch or
 * a re-render does not move them.
 */
function useShuffleSeed(): number {
  const [seed, setSeed] = React.useState(newSeed);
  // The first focus is the mount itself: it already has a fresh seed.
  const focusedOnce = React.useRef(false);
  useFocusEffect(
    React.useCallback(() => {
      if (focusedOnce.current) setSeed(newSeed());
      focusedOnce.current = true;
    }, []),
  );
  React.useEffect(() => {
    let last = AppState.currentState;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && last !== 'active') setSeed(newSeed());
      last = state;
    });
    return () => sub.remove();
  }, []);
  return seed;
}

export interface HomeSuggestionsProps {
  projectId: string;
  /** A prompt row: write the prompt into the composer. */
  onPickPrompt: (prompt: string) => void;
  /** The clipboard row: attach the copied image. */
  onAttachClipboardImage: () => void;
}

export function HomeSuggestions({ projectId, onPickPrompt, onAttachClipboardImage }: HomeSuggestionsProps) {
  const { data } = useConnectors(projectId);
  const clipboardHasImage = useClipboardHasImage();
  const seed = useShuffleSeed();
  const rows = React.useMemo(
    () =>
      buildHomeSuggestions({
        connectors: data?.connectors.map((c) => ({
          slug: c.slug,
          name: c.name,
          // A connector counts once it holds a credential (`isConnectorConnected`).
          status: c.status === 'active' && isConnectorConnected(c) ? 'active' : c.status,
          iconUrl: c.iconUrl,
        })),
        clipboardHasImage,
        seed,
      }),
    [data, clipboardHasImage, seed],
  );

  const onPress = (row: HomeSuggestion) => {
    haptics.tap();
    if (row.kind === 'clipboard-image') onAttachClipboardImage();
    else onPickPrompt(row.prompt);
  };

  return (
    <View className="gap-1 px-1 pb-2" accessibilityRole="list">
      {rows.map((row, index) => (
        <Animated.View
          key={row.id}
          entering={FadeIn.duration(220).delay(index * ROW_STAGGER_MS)}
          exiting={FadeOut.duration(120)}>
          <Pressable
            onPress={() => onPress(row)}
            accessibilityRole="button"
            accessibilityLabel={row.title}
            className="flex-row items-center gap-3.5 rounded-2xl px-2 py-2.5 active:bg-secondary">
            <SuggestionMark row={row} />
            <Text
              numberOfLines={2}
              className="flex-1 text-foreground"
              style={{
                fontSize: mobileType.conversation.fontSize,
                lineHeight: 22,
              }}>
              {row.title}
            </Text>
          </Pressable>
        </Animated.View>
      ))}
    </View>
  );
}

function SuggestionMark({ row }: { row: HomeSuggestion }) {
  if (row.kind === 'connector') {
    return <ConnectorAppMark name={row.name} iconUrl={row.iconUrl} size={MARK_SIZE} radius={6} />;
  }
  const glyph = row.kind === 'clipboard-image' ? ImageIcon : (PROMPT_GLYPHS[row.id] ?? SparkleIcon);
  return (
    <View style={{ width: MARK_SIZE, height: MARK_SIZE }} className="items-center justify-center">
      <Icon as={glyph} size={MARK_SIZE} className="text-muted-foreground" />
    </View>
  );
}
