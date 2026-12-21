/**
 * The project home's suggestion rows (ChatGPT iOS, Jay 2026-12-21): up to
 * four rows above the composer, each a 22pt logo or glyph and a one- or
 * two-line title. No cards, no borders: the rows sit on the page.
 *
 * The rows come from `buildHomeSuggestions`: connected connectors (their own
 * logo), an image on the clipboard, then everyday work prompts. They show
 * only while the draft is empty, and fade in one after another.
 */
import * as Clipboard from 'expo-clipboard';
import * as React from 'react';
import { AppState, Pressable, View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';

import { ConnectorAppMark } from '@/components/session/connector-handshake';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import {
  GlobeIcon,
  ImageIcon,
  ListChecksIcon,
  MagnifyingGlassIcon,
  NotePencilIcon,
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
};

/**
 * True while the clipboard holds an image. `hasImageAsync` reads only the
 * pasteboard's types, so iOS shows no paste prompt. Read again whenever the
 * app returns to the foreground: a screenshot taken meanwhile shows up.
 */
function useClipboardHasImage(): boolean {
  const [hasImage, setHasImage] = React.useState(false);
  React.useEffect(() => {
    let alive = true;
    const read = () => {
      Clipboard.hasImageAsync()
        .then((value) => {
          if (alive) setHasImage(value);
        })
        .catch(() => {
          if (alive) setHasImage(false);
        });
    };
    read();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') read();
    });
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);
  return hasImage;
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
      }),
    [data, clipboardHasImage],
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
