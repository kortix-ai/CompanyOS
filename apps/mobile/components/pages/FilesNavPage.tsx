/**
 * FilesNavPage — the project's repo files (web parity: features/project-files).
 * Opens from the drawer's Files pill (the `files` route: the hamburger) and,
 * as a sub-page over the thread, from the session ··· sheet's Files row
 * (`page:files-nav`, KRTX-1636: Go back in the hamburger's place, which
 * returns to that thread).
 * A READ-ONLY git-repo browser: each folder is one `GET /files?depth=1` read
 * (KRTX-1723: the recursive list stopped at 1,000 files and hid every folder
 * after them). Browse by version (branch), open a file, see its history, and
 * download a file or a folder as a zip. No write, rename or delete: project
 * files come from git.
 *
 * Layout (Jay, 2026-09-22):
 * - `PageHeader` with the large title and one right button, View options
 *   (sliders; a glass circle on iOS 26+, the Schedules page's `+` slot). On
 *   iOS it is the system pull-down menu (`NativeMenuButton`; Jay,
 *   2026-11-11): a Sort submenu and a View submenu (the active choice
 *   checked), then Download. Elsewhere it opens the View options sheet with
 *   the same three groups: Sort (four rows), View (Grid · List) and Download
 *   (this folder, or every file).
 * - Search (the Schedules page's `SearchListHeader`), then the breadcrumb
 *   (chips, never clipped). On iOS the search sits at the bottom instead
 *   (`BottomSearchBar`): the search circle sits bottom left, the version
 *   switcher bottom right (Jay, 2026-11-11). Inside a folder the
 *   hamburger (or, as a sub-page, Go back) stays: a crumb, or Android back,
 *   goes up one folder, never to home. Go back on the sub-page leaves the
 *   page from any folder.
 * - List: sections titled "Folders" and "Files", rows of `SettingsRow` in
 *   `SettingsGroupItem`s. Grid: 2-up tiles. Both are one virtualised
 *   `FlatList` (`buildFilesListItems`, COR-155).
 * - Search covers the whole repository, not the open folder: the server
 *   matches filenames, and `searchFileTree` ranks them and adds the folders
 *   their paths name (COR-155). Each result shows its folder under its name.
 * - The pinned bar (`PinnedBar`, the project drawer's bottom bar) holds only
 *   the version switcher, bottom left, floating over a fade of the page. On
 *   iOS 26+ it is a Liquid Glass button (`GlassButtons`: the glass is inside
 *   the button, never a layer behind it); elsewhere the secondary fill.
 *   Refresh is a pull on the list; there is no button.
 * - No scale, no opacity, no spring on a press: rows use `SettingsRow`'s
 *   pressed fill; tiles use `active:bg-accent`.
 *
 * A file opens in the file sheet (`FileSheet`).
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BackHandler, Platform, Pressable, ScrollView, useWindowDimensions, View, type FlatList, type ListRenderItem } from 'react-native';
import { useFocusEffect } from 'expo-router/react-navigation';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useColorScheme } from 'nativewind';
import Animated from 'react-native-reanimated';

import type { SandboxFile } from '@/api/types';
import { AppRefreshControl } from '@/components/kortix/refresh-control';
import {
  CollapsibleLargeHeader,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '@/components/kortix/collapsible-large-header';
import { GlassButtons, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { BottomSearchBar, useBottomSearchInset, usesBottomSearch } from '@/components/kortix/bottom-search-bar';
import { SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { useToast } from '@/components/kortix/toast-provider';
import { useProjectDrawerOpen } from '@/components/session/ProjectRoutes';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { basename } from '@/lib/files/file-name';
import { downloadToDevice } from '@/lib/files/save-to-device';
import { buildFilesListItems, type FilesListItem } from '@/lib/files/files-list-items';
import { directoryChildren, isCutDirectory, searchFileTree, searchResultLocation, type TreeSearchEntry } from '@/lib/files/tree-search';
import { haptics } from '@/lib/haptics';
import { noResultsLabel } from '@/lib/ui/search-filter';
import { CaretRightIcon, GitBranchIcon } from '@/lib/icons';
import { useProjectBranches, useProjectDirectory, useProjectFileSearch } from '@/lib/projects/hooks';
import { versionLabel } from '@/lib/projects/version-label';
import { projectArchiveRequest } from '@/lib/projects/projects-client';
import { THEME } from '@/lib/utils/theme';
import { useFileSheet } from './FileSheet';
import { EntryIcon, FileTile, fileSizeLabel } from './FileTile';
import { VersionSheet } from './FileVersionSheet';
import { type SortBy, type SortOrder, type ViewMode, useFileViewOptions } from './FileViewOptions';

/** The file sheet's body, from the page that opens it. */
export { FileSheetBody } from './FileSheet';

interface FilesNavPageProps {
  page: { id: string; label: string };
  projectId: string;
  /** As a sub-page: Go back in place of the hamburger. */
  onBack?: () => void;
  onOpenDrawer?: () => void;
}

const ext = (name: string) => {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
};

/** Pinned config dirs: always first (web parity). */
const ELEVATED = new Set(['.kortix']);

/** A row or tile of the list. `parent` is set on a search result: its folder. */
type FileRow = SandboxFile & { parent?: string };

/** Space between the Folders and Files sections. */
const SECTION_GAP = 18;
const EMPTY_ITEMS: FilesListItem<FileRow>[] = [];
const LIST_STYLE = { flex: 1 } as const;
const filesListItemKey = (item: FilesListItem<FileRow>) => item.key;

/** The pinned bar's controls are 40pt `icon` buttons. */
const BAR_CONTROL_HEIGHT = 40;

/** Stable while a query loads: a new `[]` each render re-runs every memo below. */
const NO_ENTRIES: TreeSearchEntry[] = [];
const NO_CHILDREN: { dirs: string[]; files: TreeSearchEntry[] } = { dirs: [], files: [] };
/** A keystroke waits this long before it becomes a server search. */
const SEARCH_DEBOUNCE_MS = 200;

export function FilesNavPage({
  page,
  projectId,
  onBack,
  onOpenDrawer,
}: FilesNavPageProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const glassy = useLiquidGlassAvailable();
  const pageBackground = THEME[isDark ? 'dark' : 'light'].background;
  const { height: windowHeight } = useWindowDimensions();
  const isDrawerOpen = useProjectDrawerOpen();
  const toast = useToast();
  const { scrollY, onScroll: headerOnScroll, headerInset } = useCollapsibleHeaderScroll();
  const listRef = React.useRef<FlatList>(null);
  // iOS: the search sits in the bottom bar with the version switcher (`BottomSearchBar`, 44pt).
  const bottomSearch = usesBottomSearch();
  const pinnedBarInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);
  const bottomSearchInset = useBottomSearchInset();
  const contentInset = bottomSearch ? bottomSearchInset : pinnedBarInset;

  const [chosenRef, setRef] = useState('');
  const [path, setPath] = useState('');
  useEffect(() => {
    scrollY.value = 0;
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [path, scrollY]);
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<SortBy>('name');
  const [sortOrder, setSortOrder] = useState<SortOrder>('asc');
  const [viewMode, setViewMode] = useState<ViewMode>('grid'); // the grid is the default (Jay, 2026-09-22)
  const [downloadingDir, setDownloadingDir] = useState(false);
  const versionSheetRef = React.useRef<BottomSheetModal>(null);

  const branchesQuery = useProjectBranches(projectId);
  const defaultBranch = branchesQuery.data?.default_branch ?? '';
  // Read, not copied into state by an effect: a re-open finds both answers cached,
  // and draws the files in its first frame instead of a loading frame first.
  const ref_ = chosenRef || defaultBranch;
  const { openFile, openFileSheet, fileSheet } = useFileSheet(projectId, ref_);

  const dirQuery = useProjectDirectory(projectId, ref_, path);
  const children = useMemo(
    () => (dirQuery.data ? directoryChildren(dirQuery.data.pages) : NO_CHILDREN),
    [dirQuery.data],
  );
  // An API older than paging cut the folder and sent no cursor.
  const dirCut = isCutDirectory(dirQuery.data?.pages ?? []);
  // A partial folder keeps the server's name order and the sort button is
  // off: a sorted subset would put the next page's rows above the ones shown.
  const dirPartial = dirQuery.hasNextPage || dirCut;

  const rows = useMemo<SandboxFile[]>(() => {
    const { dirs, files } = children;
    const cmp = (a: string, b: string) => {
      if (sortBy === 'type') {
        const t = ext(a).localeCompare(ext(b));
        if (t !== 0) return sortOrder === 'asc' ? t : -t;
      }
      const n = a.toLowerCase().localeCompare(b.toLowerCase());
      return sortOrder === 'asc' ? n : -n;
    };
    const elevated = dirs.filter((d) => ELEVATED.has(d)).sort();
    const otherDirs = dirs.filter((d) => !ELEVATED.has(d));
    const fileNodes = [...files];
    if (!dirPartial) {
      otherDirs.sort(cmp);
      fileNodes.sort((a, b) => cmp(basename(a.path), basename(b.path)));
    }
    const mk = (name: string, full: string, type: 'directory' | 'file', size?: number | null): SandboxFile => ({
      name,
      path: full,
      type,
      size: size ?? undefined,
    });
    return [
      ...elevated.map((d) => mk(d, path ? `${path}/${d}` : d, 'directory')),
      ...otherDirs.map((d) => mk(d, path ? `${path}/${d}` : d, 'directory')),
      ...fileNodes.map((f) => mk(basename(f.path), f.path, 'file', f.size)),
    ];
  }, [children, path, sortBy, sortOrder, dirPartial]);

  // Search covers the whole repository, not only this folder (COR-155): the
  // server matches filenames. A result shows its folder.
  // A keystroke updates the field first and searches after a short pause.
  // Cleared text applies at once: a folder tap and Go up clear the search,
  // and must not show the old results for a render.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);
  const query = search ? debouncedSearch : '';
  const searching = query.trim().length > 0;
  const searchQuery = useProjectFileSearch(projectId, ref_, query);
  const matches = searchQuery.data ?? NO_ENTRIES;
  const visible = useMemo<FileRow[]>(() => {
    if (!searching) return rows;
    return searchFileTree(matches, query).map((r) => ({
      name: r.name,
      path: r.path,
      type: r.type,
      size: r.size,
      parent: r.parent,
    }));
  }, [matches, rows, query, searching]);
  const folders = useMemo(() => visible.filter((r) => r.type === 'directory'), [visible]);
  const files = useMemo(() => visible.filter((r) => r.type === 'file'), [visible]);
  const listItems = useMemo(() => buildFilesListItems(folders, files, viewMode), [folders, files, viewMode]);
  const segments = path ? path.split('/').filter(Boolean) : [];

  // The list on screen: a folder level, or the search results.
  const listQuery = searching ? searchQuery : dirQuery;
  const listEnabled = Boolean(projectId && ref_ && (!searching || query.trim()));
  const listLoading =
    (listEnabled && listQuery.isPending) || (!ref_ && Boolean(projectId) && (branchesQuery.isPending || Boolean(defaultBranch)));
  // A folder over one page (500 entries) loads the rest on "Load more items".
  const moreEntries = !searching && dirQuery.hasNextPage;
  // A failed "Load more" keeps the rows on screen; the footer reports it.
  const nextPageFailed = !searching && dirQuery.isFetchNextPageError;

  // Back inside a folder goes up one folder, not to project home (Jay,
  // 2026-09-22). Active only while this screen is focused, the drawer is
  // closed, and no file preview sheet is open, so the drawer or sheet closes first.
  const goUp = useCallback(() => {
    haptics.tap();
    setPath((current) => current.split('/').filter(Boolean).slice(0, -1).join('/'));
    setSearch('');
  }, []);
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'android' || !path || openFile != null || isDrawerOpen) return undefined;
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        goUp();
        return true;
      });
      return () => subscription.remove();
    }, [path, openFile, isDrawerOpen, goUp]),
  );

  const onRowPress = useCallback((file: SandboxFile) => {
    haptics.tap();
    if (file.type === 'directory') {
      setPath(file.path);
      setSearch('');
      return;
    }
    openFileSheet(file);
  }, [openFileSheet]);

  // One FlatList item: a section title, a list row, or a grid line of tiles
  // (`buildFilesListItems`). Virtualised, so a folder of thousands of files
  // mounts only what is on screen (COR-155).
  const renderItem = useCallback<ListRenderItem<FilesListItem<FileRow>>>(
    ({ item }) => {
      const gap = item.first ? { marginTop: SECTION_GAP } : undefined;
      if (item.kind === 'title') {
        return (
          <Text variant="muted" className="mb-2 px-4" style={gap}>
            {item.label}
          </Text>
        );
      }
      if (item.kind === 'row') {
        const file = item.entry;
        return (
          <View style={gap}>
            <SettingsGroupItem index={item.index} count={item.count}>
              <SettingsRow
                leading={<EntryIcon file={file} size={22} />}
                label={file.name}
                description={searching ? searchResultLocation(file) : undefined}
                value={file.type === 'file' ? fileSizeLabel(file.size) : undefined}
                onPress={() => onRowPress(file)}
              />
            </SettingsGroupItem>
          </View>
        );
      }
      return (
        <View className="flex-row" style={[{ marginHorizontal: -4 }, gap]}>
          {item.entries.map((file) => (
            <View key={file.path} style={{ width: '50%', paddingHorizontal: 4, marginBottom: 8 }}>
              <FileTile
                file={file}
                label={file.name}
                detail={searching ? searchResultLocation(file) : undefined}
                onPress={onRowPress}
              />
            </View>
          ))}
        </View>
      );
    },
    [onRowPress, searching],
  );

  const chooseSort = (by: SortBy, order: SortOrder) => {
    haptics.selection();
    setSortBy(by);
    setSortOrder(order);
  };
  // A partial folder keeps the server's order (see `dirPartial`).
  const sortDisabled = dirPartial && !searching;

  const downloadDir = async () => {
    if (downloadingDir || !ref_) return;
    haptics.tap();
    setDownloadingDir(true);
    try {
      const name = (path ? basename(path) : 'workspace') || 'workspace';
      const request = await projectArchiveRequest(projectId, ref_, path || undefined);
      const result = await downloadToDevice(request, `${name}.zip`);
      if (result.status === 'saved') {
        haptics.success();
        toast.success(`Saved to ${result.folder}`);
      }
    } catch (e: any) {
      haptics.warning();
      toast.error(e?.message || 'Unable to download the folder. Try again.');
    } finally {
      setDownloadingDir(false);
    }
  };

  const { viewOptionsButton, viewOptionsSheet } = useFileViewOptions({
    sortBy,
    sortOrder,
    chooseSort,
    sortDisabled,
    viewMode,
    setViewMode,
    path,
    downloadingDir,
    downloadDisabled: downloadingDir || !ref_,
    downloadDir,
  });

  const [pulling, setPulling] = useState(false);
  const refetchList = listQuery.refetch;
  const refetchBranches = branchesQuery.refetch;
  const refresh = useCallback(() => {
    setPulling(true);
    void Promise.all([refetchList(), refetchBranches()]).finally(() => setPulling(false));
  }, [refetchList, refetchBranches]);
  const listContentContainerStyle = useMemo(
    () => ({ paddingTop: headerInset, paddingHorizontal: 16, paddingBottom: contentInset }),
    [headerInset, contentInset],
  );
  const refreshControl = useMemo(
    () => (
      <AppRefreshControl
        refreshing={pulling}
        onRefresh={refresh}
        progressViewOffset={headerInset}
      />
    ),
    [pulling, refresh, headerInset],
  );

  const emptyLabel = listLoading
    ? null
    : listQuery.isError && !nextPageFailed
      ? ((listQuery.error as Error)?.message ?? 'Unable to load the files')
      : visible.length === 0 && !moreEntries
        ? query
          ? noResultsLabel(query)
          : path
            ? 'This folder is empty'
            : 'No files in this version'
        : null;

  const currentVersion = ref_ ? versionLabel(ref_, branchesQuery.data?.branches) : null;
  const versionSwitcher = (
    <GlassButtons>
      <Button
        variant={glassy ? 'ghost' : 'secondary'}
        // `lg` beside the bottom search's 44pt circle; 40pt alone.
        size={bottomSearch ? 'lg' : 'default'}
        className="shrink rounded-full"
        onPress={() => {
          haptics.tap();
          versionSheetRef.current?.present();
        }}
        accessibilityLabel={`Version, ${currentVersion ?? 'none'}`}>
        <Icon as={GitBranchIcon} size={16} className="text-foreground" />
        <Text numberOfLines={1}>{currentVersion ?? '…'}</Text>
      </Button>
    </GlassButtons>
  );

  const pageTitle = path ? basename(path) : (page.label || 'Files');

  return (
    <View className="flex-1 bg-background">
      {/* Inside a folder the title is the folder's name. */}
      <CollapsibleLargeHeader
        title={pageTitle}
        scrollY={scrollY}
        onBack={onBack}
        onOpenDrawer={onBack ? undefined : onOpenDrawer}
        rightActions={viewOptionsButton}
      />

      <View className="flex-1">
        <Animated.FlatList
          ref={listRef}
          style={LIST_STYLE}
          data={listLoading || emptyLabel ? EMPTY_ITEMS : listItems}
          keyExtractor={filesListItemKey}
          renderItem={renderItem}
          initialNumToRender={10}
          windowSize={5}
          maxToRenderPerBatch={6}
          updateCellsBatchingPeriod={50}
          overScrollMode="never"
          onScroll={headerOnScroll}
          scrollEventThrottle={16}
          contentContainerStyle={listContentContainerStyle}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          refreshControl={refreshControl}
          ListHeaderComponent={
            <>
              <View style={{ marginHorizontal: -16 }}>
                <CollapsibleLargeTitle title={pageTitle} scrollY={scrollY} />
                {bottomSearch ? null : <SearchListHeader value={search} onChangeText={setSearch} placeholder="Search files" />}

                {/* Breadcrumb: chips on one 40pt line, never clipped. The current
                    folder is the last chip; every earlier chip goes back to it. */}
                {segments.length > 0 ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    style={{ flexGrow: 0 }}
                    contentContainerStyle={{ alignItems: 'center', paddingHorizontal: 16, paddingBottom: 8, gap: 4, minHeight: 40 }}>
                    <Pressable
                      onPress={() => {
                        haptics.tap();
                        setPath('');
                      }}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel="Files"
                      className="flex-row items-center gap-1.5 rounded-full px-2 py-1.5 active:bg-accent">
                      <Text variant="muted">Files</Text>
                    </Pressable>
                    {segments.map((seg, i) => {
                      const segPath = segments.slice(0, i + 1).join('/');
                      const last = i === segments.length - 1;
                      return (
                        <React.Fragment key={segPath}>
                          <Icon as={CaretRightIcon} size={14} className="text-muted-foreground" />
                          <Pressable
                            disabled={last}
                            onPress={() => {
                              haptics.tap();
                              setPath(segPath);
                            }}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={seg}
                            accessibilityState={last ? { disabled: true } : undefined}
                            className="rounded-full px-2 py-1.5 active:bg-accent">
                            <Text variant={last ? 'default' : 'muted'} numberOfLines={1}>
                              {seg}
                            </Text>
                          </Pressable>
                        </React.Fragment>
                      );
                    })}
                  </ScrollView>
                ) : null}
              </View>

              {listLoading ? (
                <View className="gap-3 pt-3">
                  <Skeleton className="h-12 w-full rounded-2xl" />
                  <Skeleton className="h-12 w-full rounded-2xl" />
                  <Skeleton className="h-12 w-full rounded-2xl" />
                </View>
              ) : emptyLabel ? (
                <View className="items-center gap-4 px-6 pt-16">
                  <Text variant="muted" className="text-center">
                    {emptyLabel}
                  </Text>
                  {listQuery.isError && !nextPageFailed ? (
                    <Button variant="secondary" size="lg" className="rounded-full" onPress={refresh}>
                      <Text>Try again</Text>
                    </Button>
                  ) : null}
                </View>
              ) : null}
            </>
          }
          ListFooterComponent={
            moreEntries && !listLoading && !emptyLabel ? (
              <View className="items-center gap-2 pt-4">
                {nextPageFailed && !dirQuery.isFetchingNextPage ? (
                  <Text variant="small" className="text-center leading-5" accessibilityRole="alert">
                    Could not load more items. Try again.
                  </Text>
                ) : null}
                <Button
                  variant="secondary"
                  size="sm"
                  className="rounded-full"
                  disabled={dirQuery.isFetchingNextPage}
                  onPress={() => {
                    haptics.tap();
                    void dirQuery.fetchNextPage();
                  }}>
                  <Text>{dirQuery.isFetchingNextPage ? 'Loading…' : 'Load more items'}</Text>
                </Button>
                <Text variant="muted" className="text-center">
                  {`Showing ${visible.length} items. Sorting applies once every item is loaded.`}
                </Text>
              </View>
            ) : !searching && dirCut && !listLoading && !emptyLabel ? (
              <View className="items-center pt-4">
                <Text variant="muted" className="text-center">
                  {`Showing the first ${visible.length} items`}
                </Text>
              </View>
            ) : undefined
          }
        />

        {/* The project drawer's pinned bar: the version switcher, bottom
            left, floating over a fade of the page. iOS 26+: Liquid Glass
            inside the button (`GlassButtons`), so a press lands on the
            glass; elsewhere the secondary fill. On iOS the bar is
            `BottomSearchBar`: the switcher is its `leading`, the search
            circle sits at the right. */}
        {bottomSearch ? (
          <BottomSearchBar
            value={search}
            onChangeText={setSearch}
            placeholder="Search files"
            trailing={versionSwitcher}
            background={pageBackground}
          />
        ) : (
          <PinnedBar controlHeight={BAR_CONTROL_HEIGHT} background={pageBackground} className="px-4">
            {versionSwitcher}
          </PinnedBar>
        )}
      </View>

      {viewOptionsSheet}

      {/* Version picker */}
      <KortixBottomSheetModal
        ref={versionSheetRef}
        title="Version"
        enableDynamicSizing
        maxDynamicContentSize={Math.floor(windowHeight * 0.85)}
        enablePanDownToClose>
        <VersionSheet
          branches={branchesQuery.data?.branches ?? []}
          defaultBranch={defaultBranch}
          value={ref_}
          isLoading={branchesQuery.isPending || branchesQuery.isFetching}
          onSelect={(r) => {
            setRef(r);
            setPath('');
            versionSheetRef.current?.dismiss();
          }}
        />
      </KortixBottomSheetModal>

      {fileSheet}
    </View>
  );
}
