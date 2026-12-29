/**
 * The images and videos an agent hands over, as tiles in the chat (web's
 * image gallery). A tap opens the full view on that one, with every image and
 * video of the reply on either side of it.
 *
 * The tiles take their place before anything loads: two per row, an odd one
 * across the top. Only a lone picture takes its own shape, once.
 */
import * as React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Image, type ImageSource } from 'expo-image';
import type { VideoThumbnail } from 'expo-video';

import { useSandboxUrl, useSandboxImage } from '@/components/session/turn/use-sandbox-image';
import { useOpenSessionMedia, useSessionFileSource } from '@/components/session/SessionFileScope';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { sandboxFileRequest } from '@/lib/files/hooks';
import { IMAGE_FADE } from '@/lib/files/image-cache';
import { GALLERY_MAX_TILES, galleryRows, uniqueMedia, type MediaItem } from '@/lib/files/media-items';
import { ReplyMediaContext } from '@/lib/files/reply-media';
import { rememberTileSource } from '@/lib/files/shared-image';
import { videoPoster } from '@/lib/files/video-poster';
import { ImageIcon, PlayIcon, VideoIcon } from '@/lib/icons';

const GAP = 4;
const PAIR_RATIO = 4 / 3;
const ROW_RATIO = 16 / 9;
/** A lone picture's height, and the shape it holds until it says its own. */
const LONE_MAX_HEIGHT = 340;
const LONE_RATIO = 3 / 2;

/** Shapes already seen, so a chat opened again holds its place from the first frame. */
const measured = new Map<string, number>();

export function MediaGallery({ items, scope, enabled = true }: {
  items: readonly MediaItem[];
  /** The call that showed them: a file written again and shown again is a new picture. */
  scope: string;
  /** False where a row must not open anything (a sub-agent's list). */
  enabled?: boolean;
}) {
  const reply = React.useContext(ReplyMediaContext);
  const open = useOpenSessionMedia();
  const rows = galleryRows(items.length);
  const hidden = items.length - GALLERY_MAX_TILES;
  let at = 0;
  return (
    <View style={{ gap: GAP }} testID="media-gallery">
      {rows.map((count, row) => {
        const tiles = items.slice(at, (at += count));
        const last = row === rows.length - 1;
        return (
          <View key={tiles[0]!.key} style={{ flexDirection: 'row', gap: GAP }}>
            {tiles.map((item, i) => (
              <MediaTile
                key={item.key}
                item={item}
                scope={scope}
                ratio={items.length === 1 ? null : count === 1 ? ROW_RATIO : PAIR_RATIO}
                more={last && i === tiles.length - 1 && hidden > 0 ? hidden : 0}
                onPress={
                  enabled
                    ? () => open(item, reply.some((other) => other.key === item.key) ? reply : uniqueMedia(items))
                    : undefined
                }
              />
            ))}
          </View>
        );
      })}
    </View>
  );
}

interface TileProps {
  item: MediaItem;
  scope: string;
  /** Null: the picture's own. */
  ratio: number | null;
  /** How many more the full view holds, on the last tile. */
  more: number;
  onPress?: () => void;
}

function MediaTile({ item, scope, ratio, more, onPress }: TileProps) {
  const own = measured.get(item.key);
  const [natural, setNatural] = React.useState(own);
  const onRatio = React.useCallback(
    (next: number) => {
      measured.set(item.key, next);
      setNatural(next);
    },
    [item.key],
  );
  // A very long or very wide picture is cropped: no whole screen, no sliver.
  const shape = ratio ?? Math.min(3, Math.max(0.6, natural ?? LONE_RATIO));
  const video = item.kind === 'video';
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      accessibilityRole="imagebutton"
      accessibilityLabel={`${video ? 'Play' : 'Open'} ${item.name}${more ? `, and ${more} more` : ''}`}
      className="bg-muted overflow-hidden rounded-lg"
      style={ratio ? { flex: 1, aspectRatio: shape } : { width: '100%', maxWidth: LONE_MAX_HEIGHT * shape, aspectRatio: shape }}>
      {video ? <VideoStill item={item} onRatio={onRatio} /> : <Picture item={item} scope={scope} onRatio={onRatio} />}
      {/* The hairline keeps a white screenshot apart from a white page. */}
      <View pointerEvents="none" className="border-foreground/10 rounded-lg" style={[StyleSheet.absoluteFill, { borderWidth: StyleSheet.hairlineWidth }]} />
      {more ? (
        <View pointerEvents="none" className="items-center justify-center bg-black/50" style={StyleSheet.absoluteFill}>
          <Text className="font-roobert-medium text-xl text-white">+{more}</Text>
        </View>
      ) : video ? (
        <View pointerEvents="none" className="items-center justify-center" style={StyleSheet.absoluteFill}>
          <View className="size-11 items-center justify-center rounded-full bg-black/50">
            <Icon as={PlayIcon} size={20} weight="fill" className="text-white" />
          </View>
        </View>
      ) : null}
    </Pressable>
  );
}

/** Shown until there is a picture, and in its place when there is none. */
function Named({ item }: { item: MediaItem }) {
  return (
    <View className="items-center justify-end gap-2 p-3" style={StyleSheet.absoluteFill}>
      {item.kind === 'image' ? (
        <View className="flex-1 items-center justify-center">
          <Icon as={ImageIcon} size={24} className="text-muted-foreground" />
        </View>
      ) : null}
      <Text variant="muted" className="text-xs" numberOfLines={1}>
        {item.name}
      </Text>
    </View>
  );
}

function Picture({ item, scope, onRatio }: { item: MediaItem; scope: string; onRatio: (ratio: number) => void }) {
  const owner = useSandboxUrl();
  const image = useSandboxImage(item.path, !!item.path);
  const [failed, setFailed] = React.useState(false);
  const loaded = image.phase === 'load' ? image.source : null;
  const { path, uri } = item;
  const source = React.useMemo<ImageSource | null>(
    () => (uri ? { uri } : loaded ? { ...loaded, cacheKey: `${loaded.uri.split('?')[0]}:${path}:${scope}` } : null),
    [uri, loaded, path, scope],
  );
  if (!source || failed) return <Named item={item} />;
  return (
    <Image
      key={image.attempt}
      source={source}
      accessible={false}
      contentFit="cover"
      contentPosition="top"
      cachePolicy={uri ? 'memory-disk' : 'memory'}
      transition={IMAGE_FADE}
      recyclingKey={item.key}
      onLoad={({ source: size }) => {
        if (size.width > 0 && size.height > 0) onRatio(size.width / size.height);
        if (path && source.uri) rememberTileSource(owner, path, source as { uri: string });
      }}
      onError={() => (uri ? setFailed(true) : image.handleError())}
      style={StyleSheet.absoluteFill}
    />
  );
}

function VideoStill({ item, onRatio }: { item: MediaItem; onRatio: (ratio: number) => void }) {
  const { sandboxUrl } = useSandboxContext();
  const files = useSessionFileSource();
  const [still, setStill] = React.useState<VideoThumbnail | null>(null);
  const { path, uri, key } = item;
  React.useEffect(() => {
    if (!uri && !files && !sandboxUrl) return undefined;
    let gone = false;
    void videoPoster(`${files?.key ?? sandboxUrl ?? ''}|${key}`, async () => {
      if (uri) return { uri };
      const request = await sandboxFileRequest(sandboxUrl, path, files);
      return { uri: request.url, headers: request.headers as Record<string, string> };
    }).then((next) => {
      if (gone || !next) return;
      setStill(next);
      if (next.width > 0 && next.height > 0) onRatio(next.width / next.height);
    });
    return () => {
      gone = true;
    };
  }, [uri, path, key, files, sandboxUrl, onRatio]);
  if (!still) return <Named item={item} />;
  return <Image source={still} accessible={false} contentFit="cover" transition={IMAGE_FADE} style={StyleSheet.absoluteFill} />;
}
