/**
 * A file opens in `FileSheet`, a `KortixBottomSheetModal` at full height: the
 * file name as the title, `FilePreview` as the body (the recent-files sheet's
 * layout), and a pinned bar with Download · History. History pushes in
 * (`sheet-push`) and a checkpoint pushes its diff in after it.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useColorScheme } from 'nativewind';
import Animated from 'react-native-reanimated';

import { PatchDiffView } from '@/components/diff/PatchDiffView';
import { FilePreview } from '@/components/files/FilePreviewRenderers';
import { FilePreviewBottomInsetContext } from '@/components/files/file-preview-webview';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { CopyContentButton, KortixBottomSheetModal } from '@/components/kortix/sheet';
import { SheetFlatList, SheetScrollView } from '@/components/kortix/sheet-parts';
import { POP_IN, PUSH_IN, SheetBackButton } from '@/components/kortix/sheet-push';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { basename } from '@/lib/files/file-name';
import { getFilePreviewType } from '@/lib/files/preview-type';
import { downloadToDevice } from '@/lib/files/save-to-device';
import { haptics } from '@/lib/haptics';
import {
  ClockCounterClockwiseIcon,
  DownloadSimpleIcon,
  GitCommitIcon,
  CaretRightIcon as ChevronRight,
} from '@/lib/icons';
import { useProjectCommitDiff, useProjectFileContent, useProjectFileHistory } from '@/lib/projects/hooks';
import { workspaceFileRawRequest } from '@/lib/projects/projects-client';
import type { ProjectCommit } from '@/lib/projects/projects-client';
import { relativeTime } from '@/lib/projects/triggers-format';
import { THEME } from '@/lib/utils/theme';

/** The pinned bar's controls are 40pt `icon` buttons. */
const BAR_CONTROL_HEIGHT = 40;
const commitKeyExtractor = (commit: ProjectCommit) => commit.hash;

type FileSheetView = { kind: 'preview' } | { kind: 'history' } | { kind: 'commit'; commit: ProjectCommit };
const DEFAULT_FILE_SHEET_VIEW: FileSheetView = { kind: 'preview' };
const NOOP_FILE_SHEET_NAVIGATE = (_next: FileSheetView, _back: boolean) => {};

export function FileSheetBody({
  projectId,
  ref_,
  file,
  view = DEFAULT_FILE_SHEET_VIEW,
  returning = false,
  onNavigate = NOOP_FILE_SHEET_NAVIGATE,
  onCopyTextChange,
}: {
  projectId: string;
  ref_: string;
  file: { name: string; path: string };
  view?: FileSheetView;
  returning?: boolean;
  onNavigate?: (next: FileSheetView, back: boolean) => void;
  /** The file's text once it has loaded, else ''. */
  onCopyTextChange: (text: string) => void;
}) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const pageBackground = THEME[isDark ? 'dark' : 'light'].background;
  const contentInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);
  const toast = useToast();
  const [downloading, setDownloading] = useState(false);

  const content = useProjectFileContent(projectId, file.path, ref_);
  const copyText = !content.isError && typeof content.data?.content === 'string' ? content.data.content : '';
  useEffect(() => {
    onCopyTextChange(copyText);
  }, [copyText, onCopyTextChange]);
  const history = useProjectFileHistory(projectId, view.kind === 'preview' ? null : file.path, ref_);

  const download = async () => {
    if (downloading) return;
    haptics.tap();
    setDownloading(true);
    try {
      // The file's raw bytes, never the text read above: that read is UTF-8 text, which corrupts or drops a binary file.
      const result = await downloadToDevice(await workspaceFileRawRequest(projectId, file.path, ref_), basename(file.name));
      if (result.status === 'saved') {
        haptics.success();
        toast.success(`Saved to ${result.folder}`);
      }
    } catch (e: any) {
      haptics.warning();
      toast.error(e?.message || 'Unable to download the file. Try again.');
    } finally {
      setDownloading(false);
    }
  };

  if (view.kind === 'commit') {
    return (
      <Animated.View key={view.commit.hash} entering={PUSH_IN} style={{ flex: 1 }}>
        <SheetScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: contentInset, gap: 12 }}
          showsVerticalScrollIndicator={false}>
          <View className="gap-1 px-2">
            <Text numberOfLines={3}>{view.commit.subject || '(no message)'}</Text>
            <Text variant="muted" numberOfLines={1}>
              {view.commit.author_name || 'Unknown'} · {relativeTime(view.commit.committed_at || view.commit.authored_at)}
            </Text>
          </View>
          <CommitDiff projectId={projectId} sha={view.commit.hash} path={file.path} isDark={isDark} />
        </SheetScrollView>
      </Animated.View>
    );
  }

  if (view.kind === 'history') {
    const commits = history.data?.commits ?? [];
    const historyLoading = Boolean(projectId && file.path && ref_) && history.isPending;
    const historyEmpty = historyLoading ? (
      <View className="gap-3">
        <Skeleton className="h-12 w-full rounded-2xl" />
        <Skeleton className="h-12 w-full rounded-2xl" />
        <Skeleton className="h-12 w-full rounded-2xl" />
      </View>
    ) : history.isError ? (
      <Text variant="muted" className="px-2 py-6 text-center">
        Unable to load the history
      </Text>
    ) : (
      <Text variant="muted" className="px-2 py-6 text-center">
        No checkpoints for this file yet
      </Text>
    );

    return (
      <Animated.View key="history" entering={returning ? POP_IN : PUSH_IN} style={{ flex: 1 }}>
        <SheetFlatList<ProjectCommit>
          style={{ flex: 1 }}
          data={historyLoading || history.isError ? [] : commits}
          keyExtractor={commitKeyExtractor}
          renderItem={({ item: c, index }) => (
            <SettingsGroupItem index={index} count={commits.length}>
              <SettingsRow
                icon={GitCommitIcon}
                label={c.subject || '(no message)'}
                accessibilityLabel={`${c.subject || '(no message)'}, ${relativeTime(c.committed_at || c.authored_at)}`}
                // A long message truncates; the date never does (a row's `value` would).
                right={
                  <View className="flex-row items-center gap-3">
                    <Text variant="muted" className="text-base tabular-nums">
                      {relativeTime(c.committed_at || c.authored_at)}
                    </Text>
                    <Icon as={ChevronRight} size={16} className="text-muted-foreground" />
                  </View>
                }
                onPress={() => onNavigate({ kind: 'commit', commit: c }, false)}
              />
            </SettingsGroupItem>
          )}
          ListEmptyComponent={historyEmpty}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={5}
          contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: contentInset }}
          showsVerticalScrollIndicator={false}
        />
      </Animated.View>
    );
  }

  const previewType = getFilePreviewType(file.name);
  const contentLoading = Boolean(projectId && file.path && ref_) && content.isPending;
  return (
    <Animated.View key="preview" entering={returning ? POP_IN : undefined} style={{ flex: 1 }}>
      {/* The document fills the sheet and scrolls under the pinned bar; the
          renderers end their content `contentInset` above the edge. */}
      <FilePreviewBottomInsetContext.Provider value={contentInset}>
        {contentLoading ? (
          <View className="flex-1 items-center justify-center" style={{ paddingBottom: contentInset }}>
            <KortixLoader size="small" />
          </View>
        ) : content.isError ? (
          <View className="flex-1 items-center justify-center gap-3 px-8" style={{ paddingBottom: contentInset }}>
            <Text variant="muted" className="text-center">
              This file cannot be shown as text. Download it to view.
            </Text>
          </View>
        ) : (
          <FilePreview content={content.data?.content ?? ''} fileName={file.name} previewType={previewType} filePath={file.path} />
        )}
      </FilePreviewBottomInsetContext.Provider>

      {/* The project drawer's pinned bar: Download · History, over a fade. */}
      <PinnedBar controlHeight={BAR_CONTROL_HEIGHT} background={pageBackground} className="gap-2 px-4">
        {/* Download saves the file on the device, as it is (no PDF on mobile). */}
        <Button
          variant="secondary"
          className="flex-1 rounded-full"
          onPress={() => void download()}
          disabled={downloading}>
          <Icon as={DownloadSimpleIcon} size={18} className="text-foreground" />
          <Text>{downloading ? 'Downloading…' : 'Download'}</Text>
        </Button>
        <Button variant="secondary" className="flex-1 rounded-full" onPress={() => onNavigate({ kind: 'history' }, false)}>
          <Icon as={ClockCounterClockwiseIcon} size={18} className="text-foreground" />
          <Text>History</Text>
        </Button>
      </PinnedBar>
    </Animated.View>
  );
}

function CommitDiff({ projectId, sha, path, isDark }: { projectId: string; sha: string; path: string; isDark: boolean }) {
  const diff = useProjectCommitDiff(projectId, sha, path);
  if (diff.isLoading) return <Skeleton className="h-24 w-full rounded-xl" />;
  if (diff.isError || !diff.data) {
    return (
      <Text variant="muted" className="px-2">
        Unable to load this checkpoint's changes
      </Text>
    );
  }
  return <PatchDiffView patch={diff.data.patch} isDark={isDark} />;
}

/** The page's file sheet: the file it shows, how to open one, and the sheet to render. */
export function useFileSheet(projectId: string, ref_: string) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const pageBackground = THEME[isDark ? 'dark' : 'light'].background;
  const [openFile, setOpenFile] = useState<{ name: string; path: string } | null>(null);
  const [fileSheetView, setFileSheetView] = useState<FileSheetView>({ kind: 'preview' });
  const [fileSheetReturning, setFileSheetReturning] = useState(false);
  const [copyText, setCopyText] = useState('');
  const fileSheetRef = React.useRef<BottomSheetModal>(null);

  const navigateFileSheet = useCallback((next: FileSheetView, back: boolean) => {
    haptics.tap();
    setFileSheetReturning(back);
    setFileSheetView(next);
  }, []);

  const openFileSheet = useCallback((file: { name: string; path: string }) => {
    setFileSheetView({ kind: 'preview' });
    setFileSheetReturning(false);
    setOpenFile({ name: file.name, path: file.path });
    fileSheetRef.current?.present();
  }, []);

  // File: preview, history, checkpoint diff. Single header driven from the active view.
  const fileSheet = (
    <KortixBottomSheetModal
      ref={fileSheetRef}
      title={
        fileSheetView.kind === 'commit'
          ? fileSheetView.commit.short_hash
          : fileSheetView.kind === 'history'
            ? 'History'
            : openFile?.name
      }
      titleLeading={
        fileSheetView.kind === 'commit' ? (
          <SheetBackButton onPress={() => navigateFileSheet({ kind: 'history' }, true)} />
        ) : fileSheetView.kind === 'history' ? (
          <SheetBackButton onPress={() => navigateFileSheet({ kind: 'preview' }, true)} />
        ) : undefined
      }
      titleTrailing={fileSheetView.kind === 'preview' && copyText ? <CopyContentButton text={copyText} /> : undefined}
      enableDynamicSizing={false}
      enablePanDownToClose
      enableContentPanningGesture={false}
      backgroundStyle={{ backgroundColor: pageBackground }}
      onBackPress={() => {
        if (fileSheetView.kind === 'commit') {
          navigateFileSheet({ kind: 'history' }, true);
          return true;
        }
        if (fileSheetView.kind === 'history') {
          navigateFileSheet({ kind: 'preview' }, true);
          return true;
        }
        return false;
      }}
      onDismiss={() => {
        setOpenFile(null);
        setFileSheetView({ kind: 'preview' });
        setFileSheetReturning(false);
        setCopyText('');
      }}>
      {openFile ? (
        <FileSheetBody
          projectId={projectId}
          ref_={ref_}
          file={openFile}
          view={fileSheetView}
          returning={fileSheetReturning}
          onNavigate={navigateFileSheet}
          onCopyTextChange={setCopyText}
        />
      ) : null}
    </KortixBottomSheetModal>
  );

  return { openFile, openFileSheet, fileSheet };
}
