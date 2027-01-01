'use client';

import { DotsThreeIcon, FolderSimpleIcon, HardDriveIcon } from '@phosphor-icons/react';
import { type KeyboardEvent, memo, type RefObject, useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import type { FileNode } from '../../../internal/files/types';
import { timeAgo } from '../../../internal/lib/relative-time';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '../../../primitives/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../../primitives/dropdown-menu';
import Loading from '../../../primitives/loading';
import { Skeleton } from '../../../primitives/skeleton';
import { formatStorageBytes } from '../../drives/drive-storage';
import { FileDriveMenuItems, FolderDriveMenuItems } from './drive-grid-view';
import { DriveRowThumbnail } from './drive-row-thumbnail';
import { useItemSelection } from './drive-selection';
import { SelectionCheck, SelectMenuItem } from './drive-selection-ui';
import { type DriveListingProps, itemHandlers, listingWriteHandlers } from './explorer-listing';
import { FileName } from './file-name';
import { ListedMark } from './listed-item';
import { ManifestIssueMark } from './manifest-issue-mark';
import { useDriveRowInteractions } from './use-drive-row-interactions';

/** The rows of every list in a panel beside a chat (`PanelRow`): a name over one quiet line. */
const LIST = 'px-1.5 py-1.5';
const ROW = 'flex h-13 w-full items-center gap-3 rounded-lg px-3 text-left';
const WIDTHS = ['w-2/5', 'w-3/5', 'w-1/3', 'w-1/2'];

type RowHandlers = Partial<
  Pick<DriveListingProps, 'onRename' | 'onDelete' | 'onCopy' | 'onCut' | 'onDropMove' | 'onDropUpload' | 'onShare' | 'onRequestAccess' | 'onHistory' | 'onDownload'>
>;

interface DriveRowProps extends RowHandlers {
  node: FileNode;
  displayName?: string;
  onOpen: (node: FileNode) => void;
  drive?: boolean;
  isZipping?: boolean;
  marked?: 'cut' | 'copied';
  uploading?: boolean;
}

const noInput = () => {};

const DriveRow = memo(function DriveRow({ node, displayName, onOpen, drive, isZipping, marked, uploading, ...handlers }: DriveRowProps) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tDrives = useTranslations('drives');
  const locale = useLocale();
  const [contextOpen, setContextOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const isDir = node.type === 'directory';
  const { onRename, onDropMove, onDropUpload, onDownload, onHistory, ...shared } = handlers;
  const row = useDriveRowInteractions({ node, onRename, onDropMove, onDropUpload, selectRenameInput: noInput });
  const open = () => onOpen(node);
  const { selection, selected, selectMode, onClick } = useItemSelection(node, open);

  const menu = { node, onClick: open, onDownload, onRename, startRenaming: row.startRenaming, ...shared };
  const items = (Item: typeof DropdownMenuItem | typeof ContextMenuItem, Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator) =>
    isDir ? (
      <FolderDriveMenuItems
        Item={Item}
        Separator={Separator}
        {...menu}
        isDownloadingItem={isZipping}
        openFolderLabel={drive ? tDrives('open') : tHardcodedUi.raw('featuresProjectFilesComponentsDriveGridView.line209JsxTextOpenFolder')}
      />
    ) : (
      <FileDriveMenuItems
        Item={Item}
        Separator={Separator}
        {...menu}
        onHistory={onHistory}
        checkpointHistoryLabel={tHardcodedUi.raw('featuresProjectFilesComponentsDriveGridView.line402JsxTextCheckpointHistory')}
      />
    );

  const facts = [
    isDir || node.size === undefined ? null : formatStorageBytes(node.size, locale),
    node.modifiedAt ? timeAgo(node.modifiedAt, locale) : null,
  ].filter(Boolean);
  const Glyph = drive ? HardDriveIcon : FolderSimpleIcon;

  return (
    <ContextMenu onOpenChange={setContextOpen}>
      <ContextMenuTrigger asChild>
        <li
          draggable={!node.listOnly}
          onDragStart={row.handleDragStart}
          onDragEnd={row.handleDragEnd}
          onDragOver={row.handleDragOver}
          onDragEnter={row.handleDragEnter}
          onDragLeave={row.handleDragLeave}
          onDrop={row.handleDrop}
          data-drive-item={node.path}
          className={cn('group/row relative select-none', marked === 'cut' && 'opacity-60', row.isDragging && 'opacity-30')}
        >
          <button
            type="button"
            data-drive-open=""
            aria-pressed={selectMode ? selected : undefined}
            onClick={onClick}
            className={cn(
              ROW,
              'hover:bg-hover duration-fast focus-visible:ring-ring transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset',
              (contextOpen || menuOpen) && 'bg-hover',
              (marked || selected) && 'bg-ring/15 ring-ring ring-1 ring-inset',
              row.isDragOver && 'bg-ring/15 ring-ring ring-2 ring-inset',
            )}
          >
            {selectMode ? (
              <span className="flex size-9 shrink-0 items-center justify-center">
                <SelectionCheck selected={selected} />
              </span>
            ) : isDir ? (
              <span className="flex size-9 shrink-0 items-center justify-center">
                <Glyph aria-hidden className="text-muted-foreground size-5" />
              </span>
            ) : (
              <DriveRowThumbnail node={node} uploading={uploading} />
            )}
            {/* The menu button's place is kept, so the name never moves under the pointer. */}
            <span className="flex min-w-0 flex-1 flex-col pr-7">
              <span className={cn('text-foreground flex min-w-0 items-center gap-1.5 text-sm leading-5', node.ignored && 'text-muted-foreground')}>
                <FileName name={displayName ?? node.name} />
                <ListedMark node={node} />
                {isDir ? null : <ManifestIssueMark path={node.path} name={node.name} />}
              </span>
              {uploading ? (
                <span role="status" aria-label={tDrives('uploadingFile', { name: node.name })} className="text-muted-foreground flex h-5 items-center">
                  <Loading variant="spokes" className="size-3" />
                </span>
              ) : facts.length > 0 ? (
                <span className="text-muted-foreground truncate text-xs leading-5 tabular-nums">{facts.join(' · ')}</span>
              ) : null}
            </span>
          </button>
          {selectMode || uploading ? null : (
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={tHardcodedUi.raw('i18nComplete.textf8d46c2570e7')}
                  className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2.5 -translate-y-1/2 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
                >
                  <DotsThreeIcon weight="bold" />
                </Button>
              </DropdownMenuTrigger>
              {menuOpen ? <DropdownMenuContent align="end">{items(DropdownMenuItem, DropdownMenuSeparator)}</DropdownMenuContent> : null}
            </DropdownMenu>
          )}
        </li>
      </ContextMenuTrigger>
      {contextOpen ? (
        <ContextMenuContent className="w-48">
          {selection?.selectionMenu(node, ContextMenuItem, ContextMenuSeparator) ?? (
            <>
              <SelectMenuItem selection={selection} node={node} Item={ContextMenuItem} Separator={ContextMenuSeparator} />
              {items(ContextMenuItem, ContextMenuSeparator)}
            </>
          )}
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
});

/** Where an arrow key moves the focus in `count` rows, from row `at`. Null: the key is not ours. Pure. */
export function nextRow(key: string, at: number, count: number): number | null {
  if (key === 'ArrowDown') return Math.min(at + 1, count - 1);
  if (key === 'ArrowUp') return Math.max(at - 1, 0);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

/**
 * A folder in a panel beside a chat: one row an item, folders first. A narrow
 * panel fits one card a line, so cards would show three files where rows show
 * ten.
 */
export function DriveRowsView(props: DriveListingProps & { /** Set when the keyboard opened this folder: its first row takes the focus. */ focusFirst: RefObject<boolean> }) {
  const { dirs, files, focusFirst, onNavigateToDir, onOpenFile, onDownload, onDownloadDir, onHistory, onShare, canShare, onRequestAccess, isFixed, isDrive, pathLabel } = props;
  const write = listingWriteHandlers(props);
  const list = useRef<HTMLUListElement>(null);
  const first = (dirs[0] ?? files[0])?.path;
  useEffect(() => {
    if (!first || !focusFirst.current) return;
    focusFirst.current = false;
    list.current?.querySelector<HTMLElement>('[data-drive-open]')?.focus();
  }, [first, focusFirst]);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('[data-drive-open]') ?? [])];
    const at = rows.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    if (event.key === 'Enter') focusFirst.current = at < dirs.length;
    const next = nextRow(event.key, at, rows.length);
    if (next === null) return;
    event.preventDefault();
    rows[next]?.focus();
  };

  // Drives first, then folders, as the Drive page lists them.
  const folders = isDrive ? [...dirs.filter((node) => isDrive(node.path)), ...dirs.filter((node) => !isDrive(node.path))] : dirs;
  const mark = (node: FileNode) => (props.clipboardPath !== node.path ? undefined : props.clipboardOperation === 'cut' ? 'cut' : 'copied');
  const share = (node: FileNode) => (canShare?.(node.path) ? onShare : undefined);

  return (
    <ul ref={list} onKeyDown={onKeyDown} className={LIST}>
      {folders.map((node) => {
        const fixed = isFixed?.(node.path);
        return (
          <DriveRow
            key={node.path}
            node={node}
            displayName={pathLabel?.(node.path)}
            drive={isDrive?.(node.path)}
            onOpen={onNavigateToDir}
            {...itemHandlers(node, {
              ...write,
              onDownload: onDownloadDir,
              onShare: share(node),
              onRename: fixed ? undefined : write.onRename,
              onDelete: fixed ? undefined : write.onDelete,
              onCut: fixed ? undefined : write.onCut,
            })}
            onRequestAccess={onRequestAccess}
            isZipping={props.isDirDownloading(node.path)}
            marked={mark(node)}
          />
        );
      })}
      {files.map((node) => (
        <DriveRow
          key={node.path}
          node={node}
          onOpen={onOpenFile}
          {...itemHandlers(node, { ...write, onDownload, onHistory, onShare: share(node) })}
          onRequestAccess={onRequestAccess}
          marked={mark(node)}
          uploading={props.uploadingPaths?.has(node.path)}
        />
      ))}
    </ul>
  );
}

/** The rows before the folder answers, in their own shape. */
export function DriveRowsSkeleton() {
  return (
    <ul aria-busy className={LIST}>
      {WIDTHS.map((width) => (
        <li key={width} aria-hidden className={ROW}>
          <Skeleton className="size-9 shrink-0 rounded-md py-0" />
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className={cn('h-3 rounded-full py-0', width)} />
            <Skeleton className="h-2.5 w-1/4 rounded-full py-0" />
          </span>
        </li>
      ))}
    </ul>
  );
}
