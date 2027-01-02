/** One entry of the Files page: its glyph, its size label and its grid tile. */
import { Pressable, View } from 'react-native';

import type { SandboxFile } from '@/api/types';
import { FileGlyph } from '@/components/files/file-icons';
import { Text } from '@/components/ui/text';
import { nameEllipsis } from '@/lib/files/file-name';
import { folderTone } from '@/lib/files/folder-tone';
import { FolderIcon } from '@/lib/icons';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';

/**
 * A folder is a filled folder glyph in the folder's own tone. A file is its
 * type's glyph (`FileGlyph`: one per web language, the Kortix symbol on the
 * Kortix files, git on git's dotfiles), filled, in the muted foreground.
 */
export function EntryIcon({ file, size }: { file: SandboxFile; size: number }) {
  const tone = useTone();
  if (file.type === 'directory') {
    return <FolderIcon size={size} weight="fill" color={THEME.accent[tone][folderTone(file.name)]} />;
  }
  return <FileGlyph name={file.name} size={size} />;
}

export function fileSizeLabel(size: number | undefined): string | undefined {
  if (size == null) return undefined;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function FileTile({
  file,
  label,
  detail,
  onPress,
}: {
  file: SandboxFile;
  label: string;
  /** The second line: a search result's folder; else a file's size. */
  detail?: string;
  onPress: (file: SandboxFile) => void;
}) {
  const second = detail ?? (file.type === 'file' ? fileSizeLabel(file.size) : undefined);
  const accessibilityLabel =
    file.type === 'directory'
      ? [file.name, 'folder', detail].filter(Boolean).join(', ')
      : [file.name, second].filter(Boolean).join(', ');
  return (
    <Pressable
      onPress={() => onPress(file)}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      className="gap-3 overflow-hidden rounded-2xl bg-card p-4 active:bg-accent">
      {/* The glyph's visible left edge sits ~3pt inside its box: pull it back so it
          lines up with the name below. */}
      <View style={{ marginLeft: -3 }}>
        <EntryIcon file={file} size={36} />
      </View>
      <View className="gap-0.5">
        {/* `small` is `leading-none`: a 14pt line clips g/p/y once
            `numberOfLines` clips to the line box. `leading-5` = text-sm's 20pt. */}
        <Text variant="small" className="leading-5" ellipsizeMode={nameEllipsis(label)} numberOfLines={1}>
          {label}
        </Text>
        {second ? (
          <Text variant="muted" className="text-xs" numberOfLines={1}>
            {second}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
