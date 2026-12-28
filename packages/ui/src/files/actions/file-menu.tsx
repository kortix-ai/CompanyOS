'use client';

import {
  AppWindowIcon,
  ArrowSquareOutIcon,
  EyeIcon,
  FolderOpenIcon,
  LinkSimpleIcon,
  MagnifyingGlassIcon,
  ShareNetworkIcon,
} from '@phosphor-icons/react';
import { useCallback, type ComponentType, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { Download } from '../../internal/icons/download';
import { copyDesktopFilePath, desktopHasFiles, openDesktopWindow, revealDesktopFile } from '../../internal/lib/desktop';
import { isApplePlatform } from '../../internal/lib/keys';
import { track } from '../../lib/telemetry';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '../../primitives/context-menu';
import { errorToast, successToast } from '../../primitives/toast';
import { copyFile, copyTargetImage, downloadOf, downloadTarget, imageType, openInDefaultApp, quickLook, shareFile, type FileTarget } from './file-operations';
import { absoluteFilePath, relativeFilePath } from './file-paths';

/** The word this system uses for its file manager. */
export function revealKey(): 'showInFinder' | 'showInExplorer' | 'showInFolder' {
  if (isApplePlatform()) return 'showInFinder';
  return typeof navigator !== 'undefined' && /Win/.test(navigator.platform) ? 'showInExplorer' : 'showInFolder';
}

/** Run a file action; its failure is one toast that says why. */
export function useFileAction() {
  const t = useTranslations('fileActions');
  return useCallback(
    (work: () => Promise<unknown>) => {
      void work().catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : '';
        errorToast(t('failed'), reason ? { description: reason } : undefined);
      });
    },
    [t],
  );
}

type MenuItem = ComponentType<{ onClick?: () => void; children?: ReactNode }>;

/**
 * Everything one file offers, for a right-click or a ⋯ menu: open, take its
 * link or path, and take the file out of Kortix. The rows for the system's own
 * apps exist in the desktop app only.
 */
export function FileMenuRows({
  target,
  onOpen,
  Item = ContextMenuItem,
  Separator = ContextMenuSeparator,
}: {
  target: FileTarget;
  onOpen?: () => void;
  Item?: MenuItem;
  Separator?: ComponentType;
}) {
  const t = useTranslations('fileActions');
  const tImage = useTranslations('imageMenu');
  const run = useFileAction();
  const shell = desktopHasFiles();
  const mac = isApplePlatform();
  const local = downloadOf(target);
  const relative = relativeFilePath(target.path);
  const link = target.link;
  const copyText = (text: string, done: string) =>
    run(async () => {
      await navigator.clipboard.writeText(text);
      successToast(done, { compact: true });
    });
  return (
    <>
      {onOpen ? (
        <Item onClick={onOpen}>
          <EyeIcon />
          {t('open')}
        </Item>
      ) : null}
      {shell && link ? (
        <Item onClick={() => run(() => openDesktopWindow(link))}>
          <AppWindowIcon />
          {t('openInNewWindow')}
        </Item>
      ) : null}
      {shell && target.source.read ? (
        <Item onClick={() => run(() => openInDefaultApp(target))}>
          <ArrowSquareOutIcon />
          {t('openInDefaultApp')}
        </Item>
      ) : null}
      {shell && mac && target.source.read ? (
        <Item onClick={() => run(() => quickLook(target))}>
          <MagnifyingGlassIcon />
          {t('quickLook')}
        </Item>
      ) : null}
      {onOpen || shell ? <Separator /> : null}
      {link ? (
        <Item onClick={() => copyText(new URL(link, window.location.origin).href, t('linkCopied'))}>
          <LinkSimpleIcon />
          {t('copyLink')}
        </Item>
      ) : null}
      {/* A file saved to this computer: its real place here. Any other: its place on the agent's computer. */}
      <Item
        onClick={() =>
          local
            ? run(async () => {
                await copyDesktopFilePath(local.id);
                successToast(t('pathCopied'), { compact: true });
              })
            : copyText(absoluteFilePath(target.path), t('pathCopied'))
        }
      >
        <Copy />
        {t('copyAbsolutePath')}
      </Item>
      {relative ? (
        <Item onClick={() => copyText(relative, t('pathCopied'))}>
          <Copy />
          {t('copyRelativePath')}
        </Item>
      ) : null}
      {target.source.read && imageType(target.name) ? (
        <Item
          onClick={() =>
            run(async () => {
              await copyTargetImage(target);
              successToast(tImage('imageCopied'), { compact: true });
            })
          }
        >
          <Copy />
          {tImage('copyImage')}
        </Item>
      ) : null}
      {shell && mac && target.source.read ? (
        <Item
          onClick={() =>
            run(async () => {
              await copyFile(target);
              successToast(t('fileCopied'), { compact: true });
            })
          }
        >
          <Copy />
          {t('copyFile')}
        </Item>
      ) : null}
      <Separator />
      <Item
        onClick={() => {
          track('deliverable_downloaded', { scope: 'one' });
          run(() => downloadTarget(target));
        }}
      >
        <Download />
        {t('download')}
      </Item>
      {shell && target.source.read ? (
        <Item onClick={() => run(() => downloadTarget(target, { saveAs: true }))}>
          <Download />
          {t('downloadAs')}
        </Item>
      ) : null}
      {local ? (
        <Item onClick={() => run(() => revealDesktopFile(local.id))}>
          <FolderOpenIcon />
          {t(revealKey())}
        </Item>
      ) : null}
      {shell && mac && target.source.read ? (
        <Item onClick={() => run(() => shareFile(target))}>
          <ShareNetworkIcon />
          {t('share')}
        </Item>
      ) : null}
    </>
  );
}

/** A file's right-click menu, around the element that shows it. The rows mount when it opens. */
export function FileContextMenu({ target, onOpen, children }: { target: FileTarget; onOpen?: () => void; children: ReactNode }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <FileMenuRows target={target} onOpen={onOpen} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

