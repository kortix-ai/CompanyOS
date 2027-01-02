/** The Files page's View options: Sort, View and Download. */
import { useRef } from 'react';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';

import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { NATIVE_MENU_AVAILABLE, NativeMenuButton } from '@/components/kortix/native-menu-button';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal, useContentSheetBottomInset } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { DownloadSimpleIcon, ListIcon, SlidersHorizontalIcon, SquaresFourIcon } from '@/lib/icons';

export type SortBy = 'name' | 'type';
export type SortOrder = 'asc' | 'desc';
export type ViewMode = 'list' | 'grid';

/** The View options sheet's Sort rows, in the order the old sort button cycled them. */
const SORT_OPTIONS: ReadonlyArray<{ by: SortBy; order: SortOrder; label: string }> = [
  { by: 'name', order: 'asc', label: 'Name, A to Z' },
  { by: 'name', order: 'desc', label: 'Name, Z to A' },
  { by: 'type', order: 'asc', label: 'Type, A to Z' },
  { by: 'type', order: 'desc', label: 'Type, Z to A' },
];
const VIEW_OPTIONS: ReadonlyArray<{ mode: ViewMode; label: string; icon: typeof ListIcon }> = [
  { mode: 'grid', label: 'Grid', icon: SquaresFourIcon },
  { mode: 'list', label: 'List', icon: ListIcon },
];
/** Space between the View options sheet's groups (the settings screens' gap). */
const OPTIONS_GROUP_GAP = 18;

/** The header's right button and the sheet it opens where there is no system menu. */
export function useFileViewOptions({
  sortBy,
  sortOrder,
  chooseSort,
  sortDisabled,
  viewMode,
  setViewMode,
  path,
  downloadingDir,
  downloadDisabled,
  downloadDir,
}: {
  sortBy: SortBy;
  sortOrder: SortOrder;
  chooseSort: (by: SortBy, order: SortOrder) => void;
  sortDisabled: boolean;
  viewMode: ViewMode;
  setViewMode: (mode: ViewMode) => void;
  /** The open folder, '' at the top. */
  path: string;
  downloadingDir: boolean;
  downloadDisabled: boolean;
  downloadDir: () => Promise<void>;
}) {
  const sheetBottomInset = useContentSheetBottomInset();
  const optionsSheetRef = useRef<BottomSheetModal>(null);

  const viewOptionsButton = NATIVE_MENU_AVAILABLE ? (
    // iOS: the system pull-down menu (Jay, 2026-11-11), Sort and View as
    // submenus with the active choice checked, then Download.
    <NativeMenuButton
      systemImage="slider.horizontal.3"
      accessibilityLabel="View options"
      items={[
        {
          type: 'submenu',
          title: 'Sort',
          systemImage: 'arrow.up.arrow.down',
          disabled: sortDisabled,
          items: SORT_OPTIONS.map((option) => ({
            type: 'action' as const,
            title: option.label,
            checked: option.by === sortBy && option.order === sortOrder,
            onPress: () => chooseSort(option.by, option.order),
          })),
        },
        {
          type: 'submenu',
          title: 'View',
          systemImage: viewMode === 'grid' ? 'square.grid.2x2' : 'list.bullet',
          items: VIEW_OPTIONS.map((option) => ({
            type: 'action' as const,
            title: option.label,
            systemImage: option.mode === 'grid' ? 'square.grid.2x2' : 'list.bullet',
            checked: viewMode === option.mode,
            onPress: () => {
              haptics.selection();
              setViewMode(option.mode);
            },
          })),
        },
        {
          type: 'action',
          title: downloadingDir ? 'Downloading…' : path ? 'Download this folder' : 'Download all files',
          systemImage: 'arrow.down.circle',
          disabled: downloadDisabled,
          onPress: () => void downloadDir(),
        },
      ]}
    />
  ) : (
    <Button
      variant="ghost"
      size={HEADER_BUTTON_SIZE}
      className="rounded-full"
      onPress={() => {
        haptics.tap();
        optionsSheetRef.current?.present();
      }}
      accessibilityLabel="View options"
      accessibilityHint="Sort, grid or list, and download"
      hitSlop={{ top: 10, bottom: 10 }}>
      <Icon as={SlidersHorizontalIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
    </Button>
  );

  // View options: Sort · View · Download (the header's sliders button).
  // Sort and View apply at once and keep the sheet open; Download
  // closes it first, so the result toast is not under the sheet.
  const viewOptionsSheet = (
    <KortixBottomSheetModal ref={optionsSheetRef} title="View options" enableDynamicSizing enablePanDownToClose>
      {/* A sheet scroll view, not a plain View: gorhom's dynamic sizing
          needs its measured content height, and in landscape or at large
          text the seven rows outgrow the capped sheet, so they must scroll. */}
      <SheetScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: Math.max(sheetBottomInset, 16) + 8, gap: OPTIONS_GROUP_GAP }}>
        <SettingsGroup title="Sort">
          {SORT_OPTIONS.map((option) => (
            <SettingsRow
              key={`${option.by}-${option.order}`}
              label={option.label}
              checked={option.by === sortBy && option.order === sortOrder}
              right={null}
              disabled={sortDisabled}
              onPress={() => chooseSort(option.by, option.order)}
            />
          ))}
        </SettingsGroup>
        {sortDisabled ? (
          <Text variant="muted" className="-mt-2 px-2">
            Sorting applies once every item is loaded.
          </Text>
        ) : null}
        <SettingsGroup title="View">
          {VIEW_OPTIONS.map((option) => (
            <SettingsRow
              key={option.mode}
              icon={option.icon}
              label={option.label}
              checked={viewMode === option.mode}
              right={null}
              onPress={() => {
                haptics.selection();
                setViewMode(option.mode);
              }}
            />
          ))}
        </SettingsGroup>
        <SettingsGroup>
          <SettingsRow
            icon={DownloadSimpleIcon}
            label={path ? 'Download this folder' : 'Download all files'}
            value={downloadingDir ? 'Downloading…' : undefined}
            disabled={downloadDisabled}
            right={null}
            onPress={() => {
              optionsSheetRef.current?.dismiss();
              void downloadDir();
            }}
          />
        </SettingsGroup>
      </SheetScrollView>
    </KortixBottomSheetModal>
  );

  return { viewOptionsButton, viewOptionsSheet };
}
