'use client';

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { Download } from '../../internal/icons/download';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../../primitives/context-menu';
import { errorToast, successToast } from '../../primitives/toast';
import { canReadImage, copyImage, saveImage } from './image-actions';

/** Smaller than this it is an icon or an avatar, not a picture to keep. */
const MIN_SIDE = 40;

/** The image under the pointer: the one pressed, or the one a card's cover or button holds. */
function imageAt(event: ReactMouseEvent): HTMLImageElement | null {
  const target = event.target as Element;
  // A link keeps the browser's own menu: open in a new tab, copy the address.
  if (target.closest('a[href]')) return null;
  const pressed = target.closest('img');
  const button = target.closest('button, [role="button"]');
  const near = pressed ? [pressed] : button ? [...button.querySelectorAll('img'), ...(button.parentElement?.querySelectorAll('img') ?? [])] : [];
  return (
    near.find((image) => {
      const box = image.getBoundingClientRect();
      if (box.width < MIN_SIDE || box.height < MIN_SIDE) return false;
      if (image === pressed) return true;
      return event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    }) ?? null
  );
}

interface Opened {
  src: string;
  label: string;
  x: number;
  y: number;
}

/**
 * The right-click menu of a chat's images: copy or save. A menu that already
 * answered the click keeps it, and everything else keeps the browser's own.
 *
 * A dialog needs its own area, inside the dialog: a menu drawn outside one
 * opens under it.
 */
export function ImageMenuArea({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const onContextMenu = (event: ReactMouseEvent) => {
    if (event.defaultPrevented) return;
    const image = imageAt(event);
    const src = image?.currentSrc || image?.src;
    if (!image || !src || !canReadImage(src)) return;
    event.preventDefault();
    setOpened({ src, label: image.alt, x: event.clientX, y: event.clientY });
  };

  return (
    <div className="contents" onContextMenu={onContextMenu}>
      {children}
      {opened ? <ImageMenu opened={opened} /> : null}
    </div>
  );
}

function ImageMenu({ opened }: { opened: Opened }) {
  const t = useTranslations('imageMenu');
  const trigger = useRef<HTMLSpanElement>(null);

  // The right-click is replayed on the menu's own trigger, which opens it at the pointer.
  useEffect(() => {
    trigger.current?.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: opened.x, clientY: opened.y }),
    );
  }, [opened]);

  const run = async (work: Promise<unknown>, failed: string, done?: string) => {
    try {
      await work;
      if (done) successToast(done, { compact: true });
    } catch {
      errorToast(failed);
    }
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger ref={trigger} className="hidden" />
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => void run(copyImage(opened.src), t('imageCopyFailed'), t('imageCopied'))}>
          <Copy />
          {t('copyImage')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void run(saveImage(opened.src, opened.label), t('imageSaveFailed'))}>
          <Download />
          {t('saveImage')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
