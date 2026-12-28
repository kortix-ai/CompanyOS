'use client';

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { Download } from '../../internal/icons/download';
import { copyToClipboard } from '../../internal/lib/utils/clipboard';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '../../primitives/context-menu';
import { errorToast, successToast } from '../../primitives/toast';
import { markdownToPlainText } from '../../workspace/spaces/space-timeline';
import { canReadImage, copyImage, saveImage } from './image-actions';

/** Smaller than this it is an icon or an avatar, not a picture to keep. */
const MIN_SIDE = 40;

/** The message each right-click landed on, written on the way down and read by the area on the way up. */
const clickedMessage = new WeakMap<Event, () => string>();

/** Give this to the `onContextMenuCapture` of a person's message bubble: a right-click on its words copies the message. */
export function messageMenu(text: () => string) {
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

/** The press is on selected words. A selection left somewhere else on the page does not count. */
function onSelection({ clientX, clientY }: ReactMouseEvent): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.toString()) return false;
  return [...selection.getRangeAt(0).getClientRects()].some(
    (box) => clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom,
  );
}

type Target = { kind: 'image'; src: string; label: string } | { kind: 'message'; text: string };

/** What the menu is for: the image under the pointer, else the message. Null leaves the browser's own menu. */
function targetOf(event: ReactMouseEvent, selecting: boolean): Target | null {
  const image = imageAt(event);
  const src = image?.currentSrc || image?.src;
  if (image && src) return canReadImage(src) ? { kind: 'image', src, label: image.alt } : null;
  // Selected words, a link and a text field have better answers in the browser's own menu.
  if (selecting || (event.target as Element).closest('a[href], input, textarea, [contenteditable="true"]')) return null;
  const text = clickedMessage.get(event.nativeEvent)?.().trim();
  return text ? { kind: 'message', text } : null;
}

interface Opened {
  target: Target;
  x: number;
  y: number;
}

/**
 * The right-click menu of a chat: an image copies or saves, a person's message
 * copies. A menu that already answered the click keeps it.
 *
 * A dialog needs its own area, inside the dialog: a menu drawn outside one
 * opens under it.
 */
export function ChatMenuArea({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState<Opened | null>(null);
  // Read on the press: macOS selects the word under a right-click before `contextmenu` arrives.
  const selecting = useRef(false);
  const onContextMenu = (event: ReactMouseEvent) => {
    if (event.defaultPrevented) return;
    const target = targetOf(event, selecting.current);
    if (!target) return;
    event.preventDefault();
    if (!selecting.current) window.getSelection()?.removeAllRanges();
    setOpened({ target, x: event.clientX, y: event.clientY });
  };
  return (
    <div
      className="contents"
      onMouseDownCapture={(event) => {
        selecting.current = onSelection(event);
      }}
      onContextMenu={onContextMenu}
    >
      {children}
      {opened ? <ChatMenu opened={opened} /> : null}
    </div>
  );
}

function ChatMenu({ opened }: { opened: Opened }) {
  const t = useTranslations('chatMenu');
  const trigger = useRef<HTMLSpanElement>(null);
  const { target } = opened;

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
  const copyText = async (text: string) => {
    if (await copyToClipboard(text)) successToast(t('messageCopied'), { compact: true });
    else errorToast(t('messageCopyFailed'));
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger ref={trigger} className="hidden" />
      <ContextMenuContent>
        {target.kind === 'image' ? (
          <>
            <ContextMenuItem onSelect={() => void run(copyImage(target.src), t('imageCopyFailed'), t('imageCopied'))}>
              <Copy />
              {t('copyImage')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void run(saveImage(target.src, target.label), t('imageSaveFailed'))}>
              <Download />
              {t('saveImage')}
            </ContextMenuItem>
          </>
        ) : (
          <>
            <ContextMenuItem onSelect={() => void copyText(target.text)}>
              <Copy />
              {t('copyMessage')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void copyText(markdownToPlainText(target.text))}>
              <Copy />
              {t('copyRaw')}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
