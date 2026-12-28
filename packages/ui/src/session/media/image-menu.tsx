'use client';

import { MarkdownLogoIcon, TextTIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { Download } from '../../internal/icons/download';
import { copyToClipboard } from '../../internal/lib/utils/clipboard';
import { genuiCopyText } from '../../markdown/genui/to-markdown';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '../../primitives/context-menu';
import { errorToast, successToast } from '../../primitives/toast';
import { markdownToPlainText } from '../../workspace/spaces/space-timeline';
import { canReadImage, copyImage, saveImage } from './image-actions';

/** Smaller than this it is an icon or an avatar, not a picture to keep. */
const MIN_SIDE = 40;

/** The message each right-click happened in, written on the way down and read by the area on the way up. */
const clickedMessage = new WeakMap<Event, () => string>();

/**
 * Give this to a message's `onContextMenuCapture`: the menu of an image inside
 * it then also copies the message. The nearest message wins, and it reaches the
 * message's full-screen viewer too, because events follow React's tree.
 */
export function messageOfImage(text: () => string) {
  return (event: ReactMouseEvent) => {
    clickedMessage.set(event.nativeEvent, text);
  };
}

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
  message: string;
  x: number;
  y: number;
}

/**
 * The right-click menu of every image inside it: copy or save the image, and
 * copy the message it belongs to. A menu that already answered the click keeps
 * it, and an image the page cannot read keeps the browser's own menu.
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
    setOpened({
      src,
      label: image.alt,
      message: clickedMessage.get(event.nativeEvent)?.().trim() ?? '',
      x: event.clientX,
      y: event.clientY,
    });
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
  const { src, label, message } = opened;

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
  const copyText = async (text: Promise<string>) => {
    if (await copyToClipboard(text)) successToast(t('messageCopied'), { compact: true });
    else errorToast(t('messageCopyFailed'));
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger ref={trigger} className="hidden" />
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => void run(copyImage(src), t('imageCopyFailed'), t('imageCopied'))}>
          <Copy />
          {t('copyImage')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void run(saveImage(src, label), t('imageSaveFailed'))}>
          <Download />
          {t('saveImage')}
        </ContextMenuItem>
        {message ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => void copyText(genuiCopyText(message))}>
              <MarkdownLogoIcon />
              {t('copyMarkdown')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void copyText(genuiCopyText(message).then(markdownToPlainText))}>
              <TextTIcon />
              {t('copyRaw')}
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
