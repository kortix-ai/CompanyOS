'use client';

import type { Drive } from '@kortix/sdk';
import { getFileIcon, useDriveFolder } from '@kortix/ui/files';
import { useFilesStore } from '@kortix/ui/internal/stores/files-store';
import { ErrorState } from '@kortix/ui/error-state';
import { Button } from '@kortix/ui/button';
import { Home } from '@kortix/ui/internal/icons/home';
import { Skeleton } from '@kortix/ui/skeleton';
import { cn } from '@kortix/ui';
import { CaretRightIcon, FolderSimpleIcon, HardDriveIcon, HardDrivesIcon, HashIcon, UserIcon, UsersIcon, GitBranchIcon } from '@phosphor-icons/react';
import { type ComponentType, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { distinguishPeople, driveFolderTest, useHeldDrives } from './drive-explorer-source';

const USERS = '/Users';

type Glyph = ComponentType<{ className?: string }>;

/** `/a/b/c` → `['/a', '/a/b', '/a/b/c']`. */
function ancestors(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  return parts.map((_, i) => `/${parts.slice(0, i + 1).join('/')}`);
}

/** One navigation over the server-filtered Drive listings and the permitted Repo source. */
export function DriveFolderTree({
  drive,
  rootLabel,
  path,
  onOpen,
  repo,
}: {
  drive: Drive;
  rootLabel: string;
  repo?: { active: boolean; onOpen: () => void };
  path: string;
  onOpen: (path: string) => void;
}) {
  const t = useTranslations('drives');
  const tSidebar = useTranslations('sidebar');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(ancestors(path)));
  const [leaves, setLeaves] = useState<ReadonlySet<string>>(() => new Set());
  // Moving to a folder (from the grid, a link, the breadcrumb) opens its way here too.
  useEffect(() => {
    setExpanded((prev) => {
      const way = ancestors(path).slice(0, -1);
      if (way.every((p) => prev.has(p))) return prev;
      return new Set([...prev, ...way]);
    });
  }, [path]);
  const toggle = useCallback(
    (p: string) =>
      setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(p)) next.delete(p);
        else next.add(p);
        return next;
      }),
    [],
  );
  const markLeaf = useCallback(
    (p: string, leaf: boolean) =>
      setLeaves((prev) => {
        if (prev.has(p) === leaf) return prev;
        const next = new Set(prev);
        if (leaf) next.add(p);
        else next.delete(p);
        return next;
      }),
    [],
  );
  const personal = drive.personalFolder;
  const isDrive = useMemo(() => driveFolderTest(drive.sharedWithMe), [drive.sharedWithMe]);
  const tree = { drive, isDrive, current: repo?.active ? null : path, expanded, leaves, onToggle: toggle, onLeaf: markLeaf, onOpen };

  return (
    // Absolute, so the tree scrolls by itself and never sets the page's height:
    // in flow, a long tree grew the whole page past the window, and the window
    // clips it, so neither the tree nor the grid could scroll. The host draws
    // the column (`DriveTreeColumn` in files-view.tsx).
    <nav aria-label={t('folderTree')} className="absolute inset-0 space-y-4 overflow-y-auto p-2">
      {personal ? (
        <ul className="space-y-0.5">
          <PlaceRow icon={Home} label={t('myDrive')} active={!repo?.active && path === personal} onClick={() => onOpen(personal)} />
        </ul>
      ) : null}
      <ul className="space-y-0.5">
        <PlaceRow icon={HardDrivesIcon} label={rootLabel} active={!repo?.active && path === '/'} onClick={() => onOpen('/')} />
        <TreeChildren {...tree} parent="/" />
        {repo ? <PlaceRow icon={GitBranchIcon} label={tSidebar('repo')} active={repo.active} onClick={repo.onOpen} /> : null}
      </ul>
    </nav>
  );
}

/** A place people go first: one click, no caret. */
function PlaceRow({ icon: Icon, label, active, onClick }: { icon: Glyph; label: string; active: boolean; onClick: () => void }) {
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        aria-current={active ? 'location' : undefined}
        className={cn(
          'duration-fast flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors',
          active ? 'bg-active text-foreground font-medium' : 'text-foreground hover:bg-hover',
        )}
      >
        <Icon className="text-muted-foreground size-4 shrink-0" />
        <span className="truncate">{label}</span>
      </button>
    </li>
  );
}

interface TreeProps {
  drive: Drive;
  /** The folder is a drive of its own (see `driveFolderTest`). */
  isDrive: (path: string) => boolean;
  current: string | null;
  expanded: ReadonlySet<string>;
  leaves: ReadonlySet<string>;
  onToggle: (path: string) => void;
  onLeaf: (path: string, leaf: boolean) => void;
  onOpen: (path: string) => void;
}

function TreeChildren({ parent, ...tree }: TreeProps & { parent: string }) {
  const t = useTranslations('drives');
  const { drive, onLeaf } = tree;
  const list = useDriveFolder(drive.driveId, parent);
  // People stay under Users; other holder folders give way to their named drives.
  const held = useHeldDrives(drive.driveId, parent === '/' ? list.data?.entries : undefined);
  const listed = parent === '/' ? held.entries : list.data?.entries;
  const openFileWithList = useFilesStore((s) => s.openFileWithList);
  const selectedFilePath = useFilesStore((s) => s.selectedFilePath);
  const entries = (parent === USERS ? distinguishPeople(listed ?? []) : listed ?? [])
    .filter((e) => e.type !== 'symlink' && !e.name.startsWith('.'))
    // Drives, then folders, then files: as the grid and the list order them.
    .sort(
      (a, b) =>
        Number(b.type === 'dir') - Number(a.type === 'dir') ||
        Number(tree.isDrive(b.path)) - Number(tree.isDrive(a.path)) ||
        a.name.localeCompare(b.name),
    );
  const loaded = list.isSuccess && !list.isFetching && !!listed;
  const files = entries.filter((e) => e.type !== 'dir').map((e) => e.path);
  // Loading and failed refreshes never turn an unknown folder into a leaf.
  useEffect(() => {
    if (parent !== '/') onLeaf(parent, loaded && entries.length === 0);
  }, [loaded, entries.length, parent, onLeaf]);
  if (list.isLoading || (list.isSuccess && !listed && !held.error)) {
    return (
      <li className="py-1 pl-6">
        <Skeleton className="h-5 w-3/4 rounded-sm" />
      </li>
    );
  }
  if (list.isError || held.error) {
    return (
      <li>
        <ErrorState size="sm" title={t('loadError')} action={<Button variant="outline" size="sm" onClick={() => { void list.refetch(); if (held.error) void held.retry(); }}>{t('retry')}</Button>} />
      </li>
    );
  }
  return (
    <>
      {entries.map((e) => {
        if (e.type !== 'dir') {
          return (
            <li key={e.path}>
              <button
                type="button"
                title={e.name}
                aria-current={tree.current && selectedFilePath === e.path ? 'true' : undefined}
                onClick={() => {
                  if (tree.current === null) tree.onOpen(parent);
                  openFileWithList(e.path, files, files.indexOf(e.path));
                }}
                className="text-foreground hover:bg-hover flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 pl-6 text-left text-sm"
              >
                {getFileIcon(e.name, { className: 'text-muted-foreground size-4 shrink-0' })}
                <span className="truncate">{e.name}</span>
              </button>
            </li>
          );
        }
        const mine = e.path === drive.personalFolder;
        const channel = e.name.startsWith('#');
        const icon = folderGlyph(e.path, { mine, channel, drive: tree.isDrive(e.path) });
        return (
          <TreeRow key={e.path} {...tree} path={e.path} name={e.path === USERS ? t('users') : mine ? t('treeYou', { name: e.name }) : e.name} icon={icon}>
            <TreeChildren {...tree} parent={e.path} />
          </TreeRow>
        );
      })}
    </>
  );
}

/** Your own folder, people, a channel, a person's drive, a drive, or a folder. */
function folderGlyph(path: string, is: { mine: boolean; channel: boolean; drive: boolean }): Glyph {
  if (path === USERS) return UsersIcon;
  if (is.mine) return Home;
  if (is.channel) return HashIcon;
  if (is.drive) return path.startsWith(`${USERS}/`) ? UserIcon : HardDriveIcon;
  return FolderSimpleIcon;
}

function TreeRow({
  path,
  name,
  icon: Icon,
  current,
  expanded,
  leaves,
  onToggle,
  onOpen,
  children,
}: TreeProps & { path: string; name: string; icon: Glyph; children: ReactNode }) {
  const t = useTranslations('drives');
  const leaf = leaves.has(path);
  const open = expanded.has(path) && !leaf;
  const active = current === path;
  return (
    <li>
      <div
        className={cn(
          'duration-fast flex h-7 min-w-0 items-center rounded-md transition-colors',
          active ? 'bg-active text-foreground font-medium' : 'text-foreground hover:bg-hover',
        )}
      >
        {leaf ? (
          <span aria-hidden className="size-6 shrink-0" />
        ) : (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? t('treeCollapse', { name }) : t('treeExpand', { name })}
            onClick={() => onToggle(path)}
            className="text-muted-foreground flex size-6 shrink-0 items-center justify-center"
          >
            <CaretRightIcon className={cn('duration-fast size-3 transition-transform', open && 'rotate-90')} />
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onOpen(path);
            if (!expanded.has(path)) onToggle(path);
          }}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 pr-2 text-left text-sm"
          title={name}
          aria-current={active ? 'page' : undefined}
        >
          <Icon className="text-muted-foreground size-4 shrink-0" />
          <span className="truncate">{name}</span>
        </button>
      </div>
      {/* Mounted while expanded, also for a folder still loading: its listing decides the caret. */}
      {expanded.has(path) ? (
        <ul className={cn('space-y-0.5 pl-3', leaf && 'hidden')}>
          {children}
        </ul>
      ) : null}
    </li>
  );
}
