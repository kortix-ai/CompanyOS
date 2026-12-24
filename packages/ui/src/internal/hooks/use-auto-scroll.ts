'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  BOTTOM_GAP_PX,
  OWN_SCROLL_MS,
  chevronVisible,
  isAtEnd,
  keyScrollIntentFor,
  prefersReducedMotion,
  roomUnderSent,
  shouldReleaseFollow,
} from './use-auto-scroll-physics';

export {
  AT_END_PX,
  BOTTOM_GAP_PX,
  CHEVRON_PX,
  OWN_SCROLL_MS,
  SENT_TOP_PX,
  chevronVisible,
  classifyScrollKey,
  isAtEnd,
  isEditableTarget,
  isSpaceActivatedTarget,
  keyScrollIntentFor,
  roomUnderSent,
  shouldReleaseFollow,
} from './use-auto-scroll-physics';
export type { ScrollKeyIntent } from './use-auto-scroll-physics';

/**
 * useAutoScroll — the session transcript, the way ChatGPT and Claude.ai move it.
 *
 * THE SEND. A message the person sends glides to the top of the viewport, and the reply fills
 * the empty page under it. The room under the content (`spacerElRef`, `roomUnderSent`) is one
 * viewport minus everything from the sent message down: as the reply grows, the room shrinks by
 * the same amount, so nothing on screen moves until the reply fills the page. Where the glide
 * lands, the view stays, the way Claude.ai keeps it: a reply longer than the page runs on below
 * and the chevron offers its end; reaching the end follows again. The room belongs to the sent
 * message, not to the agent being busy:
 * a turn start, a turn end, a folded row or a report from another agent never adds or removes
 * it (KRTX-5238), and it lasts until the next send. A session opened from the list has no sent
 * message: its content ends with the bottom gap (`BOTTOM_GAP_PX`) and opens at the end.
 *
 * THE HELD ROW. A row the reader opens or closes, and a sent message once its glide lands, stays
 * where it is on screen (`hold`, KRTX-6049). Two things would move it:
 *   - The content gets shorter and the browser clamps `scrollTop`. The floor (`floorElRef`), an
 *     absolutely positioned pixel, keeps the page under the row as long as it was, so there is
 *     nothing to clamp. The floor hangs off the row, so it never adds to itself, and it only
 *     comes up as the reader scrolls up: a floor that held a VIEW grew with every turn that
 *     changed height above it, and blank space opened under the text (KRTX-5238).
 *   - The row moves inside the content (a "Show less" under the text it closes), or the view
 *     moves without the reader. `settle` puts the row back, until the reader scrolls.
 * An opened row also ends follow, which would carry it up by the height of its body. Closing it
 * brings the end back, and follow with it.
 *
 * THE READER ABOVE THE END. The browser's own scroll anchoring keeps the text in place when a
 * turn above it changes height. It is off only for the length of a history pull
 * (`holdTurnScrollAnchor`).
 *
 * THE RULE — follow. `follow` is true when the reader is at the end. While it is true, every
 * layout change (content grew, a row folded, the viewport resized) puts the viewport back at the
 * end in the same observer callback, which runs after layout and before paint: no frame shows the
 * new content at the old offset. `follow`
 * becomes false on READER intent — a wheel, touch or keyboard scroll up — and true again when
 * the reader comes back to the end (wheel, touch, keys, the chevron) or sends. Keys are read on
 * `document`: the transcript is not focusable, so a key that scrolls it is never delivered to it.
 *
 * It also becomes false for a scroll AWAY from the end that this hook did not make and that no
 * layout change explains (`shouldReleaseFollow`): find-in-page, `scrollIntoView` and a test
 * driver move the viewport without an input event, and following through one of those puts the
 * reader straight back. Our own writes are tagged, and a scroll whose `scrollHeight` or
 * `clientHeight` changed in the same breath is a clamp, never intent.
 *
 * THE MOTION. Following is an instant write: a smooth one would lag streamed text. A send and
 * the chevron glide to the end, one `scrollTop` write per frame along an ease-out curve that
 * re-aims at the end every frame, so content that grows during the glide never stalls it or cuts
 * it short. (Native smooth scrolling restarts on every re-aim: under a streaming reply it stood
 * still, then the end of its window jumped the whole way in one frame.) A send's glide starts
 * when the sent message renders, not at the click.
 *
 * Direct DOM writes only (`el.scrollTop`) — never React state. Whether the chevron shows is a store
 * only the button reads, so scrolling and opening a row never render the chat.
 */

/** How long a glide to the end takes (a send, the chevron). */
const GLIDE_MS = 450;
/** A sent message that never renders (a failed paint) does not hold its glide longer than this. */
const SENT_WAIT_MS = 1000;
/** What a reader clicks to open or close a row. A menu's trigger opens a layer, not a row. */
const ROW_TRIGGER = '[aria-expanded]:not([aria-haspopup]), summary';

interface UseAutoScrollOptions {
  /** True once the scroll area is mounted with content — the refs are null until then (the
   *  area is conditionally rendered), so the observers and listeners attach on this edge. */
  hasContent?: boolean;
}

interface UseAutoScrollReturn {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  /** The room under the last turn: one page under a sent message, else the bottom gap. */
  spacerElRef: React.RefObject<HTMLDivElement | null>;
  /** The pixel that keeps the page under a held row as long as it was (THE HELD ROW). */
  floorElRef: React.RefObject<HTMLDivElement | null>;
  /** Is the chevron on offer? A store: the button reads it, the chat never renders for it. */
  scrollButtonStore: StoreApi<boolean>;
  /** Go to the end now (instant) and follow from here. */
  scrollToBottom: () => void;
  /** The chevron: glide to the end and follow from here. */
  smoothScrollToAbsoluteBottom: () => void;
  /** A send: the message glides to the top of the viewport, its reply fills the page under it,
   *  and the view stays where the glide lands. */
  anchorTurn: (turnId: string) => void;
  /** Open at the TOP and stay there (a sub-session viewed from its start): follow is off until
   *  the reader comes to the end themselves. */
  startAtTop: () => void;
  /** Does `settle` keep a row in place now (THE HELD ROW)? A history pull then leaves the view to it. */
  isRowHeld: () => boolean;
}

function distanceFromEnd(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

/** Where the reader sees `row`: its top, from the top of the viewport. */
function seenTop(el: HTMLElement, row: HTMLElement): number {
  return row.getBoundingClientRect().top - el.getBoundingClientRect().top;
}

/** THE HELD ROW: the page from its top down is at least `below` px long. `seen` is where it stays
 *  on screen, null once the reader scrolled, and `top` the `scrollTop` that puts it there. */
interface HeldRow {
  row: HTMLElement;
  below: number;
  seen: number | null;
  top: number;
}

/** `row`, to hold where the reader sees it now. */
function placeOf(el: HTMLElement, row: HTMLElement) {
  const seen = seenTop(el, row);
  return { row, seen, below: el.clientHeight - seen, top: el.scrollTop };
}

/** Is `row` laid out? Not once it left the chat, nor inside work that is folded away. */
function hasBox(row: HTMLElement): boolean {
  return row.getClientRects().length > 0;
}

/** What opening a row leaves in place. A "Show more" sits under the text it opens and goes down with
 *  its end: that text, when it is on screen already. Else the trigger. */
function opensUnder(trigger: HTMLElement): HTMLElement {
  const text = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
  return text && hasBox(text) ? text : trigger;
}

function isRowOpen(trigger: Element): boolean {
  return trigger.getAttribute('aria-expanded') === 'true' || !!trigger.closest('details')?.open;
}

export function useAutoScroll({ hasContent = false }: UseAutoScrollOptions = {}): UseAutoScrollReturn {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const spacerElRef = useRef<HTMLDivElement>(null);
  const floorElRef = useRef<HTMLDivElement>(null);
  const [scrollButtonStore] = useState(() => createStore<boolean>(() => false));
  const setShowScrollButton = useCallback((show: boolean) => scrollButtonStore.setState(show, true), [scrollButtonStore]);

  /** THE RULE's one bit. Starts true: a session opens at its end. */
  const followRef = useRef(true);
  const heldRef = useRef<HeldRow | null>(null);
  /** A row the reader opened took follow away: closing it gives follow back at the end. */
  const openedRef = useRef<'open' | 'closing' | null>(null);
  /** The message sent from here: the room under the content keeps it at the top. Found by its
   *  `data-turn-id` once it renders, then held by element, so a re-minted id keeps it. */
  const sentIdRef = useRef<string | null>(null);
  const sentElRef = useRef<HTMLElement | null>(null);
  /** The glide in flight: where it started and when (the first frame's time), or null. */
  const glideRef = useRef<{ from: number; start: number | null } | null>(null);
  const glideFrameRef = useRef(0);
  /** A send waits to glide until its message renders: since when, or null. */
  const sendWaitRef = useRef<number | null>(null);
  /** Until when a `scroll` event is OUR OWN write rather than something that moved the viewport
   *  out from under us (`shouldReleaseFollow`). A window, not a boolean: a `scrollTop` write is
   *  delivered as an event on a later frame. */
  const ownScrollUntilRef = useRef(0);
  const markOwnScroll = useCallback((ms: number) => {
    ownScrollUntilRef.current = Math.max(ownScrollUntilRef.current, performance.now() + ms);
  }, []);

  /** Cached height last written to `spacerElRef` — avoids forcing layout with `spacer.offsetHeight` after writes. */
  const spacerHeightRef = useRef(BOTTOM_GAP_PX);
  const spacerMeasuredRef = useRef(false);
  /** The last `scrollTop` the scroll listener saw: a session view hidden in an `<Activity>` loses its
   *  scroll offset to `display: none`, and gets it back from here when it is shown again. */
  const lastTopRef = useRef(0);
  /** The one bit, with its reason, mirrored onto the scroll element as `data-follow` /
   *  `data-follow-why`, so "why did it stop following?" is never a guess. */
  const setFollow = useCallback((next: boolean, why: string) => {
    followRef.current = next;
    openedRef.current = null;
    const el = scrollRef.current;
    if (el) {
      el.dataset.follow = String(next);
      el.dataset.followWhy = why;
    }
  }, []);

  /** Keep the scrollable page at least `bottom` px long. */
  const placeFloor = useCallback((bottom: number) => {
    if (floorElRef.current) floorElRef.current.style.top = `${bottom - 1}px`;
  }, []);

  /** Hold a row where the reader sees it (`placeOf`), or (null) nothing. */
  const hold = useCallback((held: HeldRow | null) => {
    heldRef.current = held;
    placeFloor(held?.seen == null ? 1 : held.top + held.seen + held.below);
  }, [placeFloor]);
  const isRowHeld = useCallback(() => {
    const held = heldRef.current;
    return !followRef.current && held !== null && held.seen !== null && hasBox(held.row);
  }, []);

  /** The sent message's element, or null when none is on screen. */
  const sentElement = useCallback((): HTMLElement | null => {
    const held = sentElRef.current;
    if (held?.isConnected) return held;
    const id = sentIdRef.current;
    const turns = id ? contentRef.current?.querySelectorAll<HTMLElement>('[data-turn-id]') : undefined;
    sentElRef.current = Array.from(turns ?? []).find((turn) => turn.dataset.turnId === id) ?? null;
    return sentElRef.current;
  }, []);

  /** Compute the next spacer height (READ-ONLY — no DOM writes). */
  const readSpacerPlan = useCallback((el: HTMLElement | null) => {
    const spacer = spacerElRef.current;
    if (!spacer) return null;
    if (!spacerMeasuredRef.current) {
      spacerHeightRef.current = spacer.offsetHeight || BOTTOM_GAP_PX;
      spacerMeasuredRef.current = true;
    }
    const prevRoom = spacerHeightRef.current;
    const sent = el ? sentElement() : null;
    const tail = sent ? spacer.getBoundingClientRect().top - sent.getBoundingClientRect().top : null;
    const room = roomUnderSent({ viewport: el?.clientHeight ?? 0, tail });
    return { spacer, prevRoom, room };
  }, [sentElement]);

  /** Apply a precomputed spacer plan (WRITE-ONLY — no DOM reads). */
  const applySpacerPlan = useCallback((plan: { spacer: HTMLElement; prevRoom: number; room: number } | null) => {
    if (!plan) return;
    if (plan.room !== plan.prevRoom || plan.spacer.style.height !== `${plan.room}px`) {
      plan.spacer.style.height = `${plan.room}px`;
      spacerHeightRef.current = plan.room;
    }
  }, []);

  const stopGlide = useCallback(() => {
    glideRef.current = null;
    sendWaitRef.current = null;
    if (glideFrameRef.current) cancelAnimationFrame(glideFrameRef.current);
    glideFrameRef.current = 0;
  }, []);

  /** A send's glide landed: the view stops following, and the message stays where it is. */
  const land = useCallback(() => {
    setFollow(false, 'sent');
    const el = scrollRef.current;
    const sent = sentElement();
    if (el && sent) hold(placeOf(el, sent));
  }, [setFollow, sentElement, hold]);

  /** Glide to the end over `GLIDE_MS`, re-aiming every frame; reduced motion goes at once. A
   *  send's glide (`pin`) leaves the sent message where it lands: the view stops following. */
  const glide = useCallback((pin = false) => {
    const el = scrollRef.current;
    stopGlide();
    if (!el) return;
    if (prefersReducedMotion()) {
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = el.scrollHeight - el.clientHeight;
      if (pin) land();
      return;
    }
    const current = { from: el.scrollTop, start: null as number | null };
    glideRef.current = current;
    const step = (now: number) => {
      if (glideRef.current !== current) return;
      current.start ??= now;
      const progress = Math.min(1, (now - current.start) / GLIDE_MS);
      const eased = 1 - (1 - progress) ** 3;
      const end = el.scrollHeight - el.clientHeight;
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = current.from + (end - current.from) * eased;
      if (progress < 1) glideFrameRef.current = requestAnimationFrame(step);
      else {
        glideRef.current = null;
        if (pin) land();
      }
    };
    glideFrameRef.current = requestAnimationFrame(step);
  }, [stopGlide, markOwnScroll, land]);

  /** Size the room and the floor, then put the viewport where it belongs (strict Read -> Write phase separation). */
  const settle = useCallback(() => {
    const el = scrollRef.current;
    // ── READ PHASE ────────────────────────────────────────────────────────
    const plan = readSpacerPlan(el);
    if (!el) {
      applySpacerPlan(plan);
      return;
    }
    const clientHeight = el.clientHeight;
    const scrollHeight = el.scrollHeight;
    const scrollTop = el.scrollTop;
    const room = plan ? plan.room : spacerHeightRef.current;
    const roomDelta = plan ? plan.room - plan.prevRoom : 0;
    const expectedScrollHeight = scrollHeight + roomDelta;
    const hasSentEl = sendWaitRef.current !== null ? Boolean(sentElement()) : false;
    // In a hidden chat nothing has a box, and the row comes back with it.
    if (heldRef.current && clientHeight > 0 && !hasBox(heldRef.current.row)) hold(null);
    const held = heldRef.current;
    const seen = held ? seenTop(el, held.row) : 0;

    // ── WRITE PHASE (the offset last: both heights bound it) ──────────────
    applySpacerPlan(plan);
    if (held) placeFloor(scrollTop + seen + held.below);
    if (!followRef.current) {
      const moved = held && held.seen !== null ? seen - held.seen : 0;
      if (held) held.top = scrollTop;
      if (held && Math.abs(moved) >= 1) {
        markOwnScroll(OWN_SCROLL_MS);
        el.scrollTop = scrollTop + moved;
        held.top = el.scrollTop;
      }
      if (openedRef.current === 'closing' && isAtEnd(distanceFromEnd(el))) {
        setFollow(true, 'row-closed');
        setShowScrollButton(false);
        return;
      }
      // A view that does not follow (a pinned send, a reader above the end) is offered the end.
      setShowScrollButton(chevronVisible(expectedScrollHeight - scrollTop - clientHeight - room));
      return;
    }
    // A send glides once its message renders, and then stays where it lands.
    const waitedSince = sendWaitRef.current;
    if (waitedSince !== null) {
      if (hasSentEl || performance.now() - waitedSince > SENT_WAIT_MS) {
        // The room under the new message is the page now, not the one an earlier row left.
        hold(null);
        glide(true);
      }
      return;
    }
    // A glide in flight re-aims at the end on its next frame.
    if (glideRef.current) return;
    const end = el.scrollHeight - clientHeight;
    if (Math.abs(el.scrollTop - end) <= 0.5) return;
    markOwnScroll(OWN_SCROLL_MS);
    el.scrollTop = end;
  }, [readSpacerPlan, applySpacerPlan, sentElement, glide, markOwnScroll, hold, placeFloor, setFollow, setShowScrollButton]);

  const goToEnd = useCallback(
    (behavior: ScrollBehavior, why: string) => {
      const el = scrollRef.current;
      setFollow(true, why);
      setShowScrollButton(false);
      hold(null);
      if (!el) return;
      // Read before writing spacer height so we never force a synchronous reflow.
      const plan = readSpacerPlan(el);
      const clientHeight = el.clientHeight;
      const scrollHeight = el.scrollHeight;
      const roomDelta = plan ? plan.room - plan.prevRoom : 0;
      applySpacerPlan(plan);
      if (behavior === 'smooth') {
        glide();
        return;
      }
      stopGlide();
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = scrollHeight + roomDelta - clientHeight;
    },
    [setFollow, setShowScrollButton, hold, markOwnScroll, readSpacerPlan, applySpacerPlan, glide, stopGlide],
  );

  const scrollToBottom = useCallback(() => goToEnd('auto', 'end'), [goToEnd]);
  const smoothScrollToAbsoluteBottom = useCallback(() => goToEnd('smooth', 'chevron'), [goToEnd]);
  const anchorTurn = useCallback(
    (turnId: string) => {
      sentIdRef.current = turnId;
      sentElRef.current = null;
      stopGlide();
      setFollow(true, 'send');
      setShowScrollButton(false);
      sendWaitRef.current = performance.now();
      // Already rendered (a retry of a bubble on screen): glide now.
      settle();
    },
    [stopGlide, setFollow, setShowScrollButton, settle],
  );
  const startAtTop = useCallback(() => {
    const el = scrollRef.current;
    setFollow(false, 'start-at-top');
    hold(null);
    if (el) {
      stopGlide();
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = 0;
    }
  }, [setFollow, hold, markOwnScroll, stopGlide]);

  useEffect(() => stopGlide, [stopGlide]);

  // ── Layout observers: content + viewport → settle ─────────────────────
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    // ResizeObserver runs after layout and before paint, once per frame for both targets: the
    // content box (text streamed, a row appeared or folded, an image loaded) and the viewport
    // (panel resized, composer grew). Settling here and not in the next animation frame is what
    // keeps a frame with the new layout at the old offset off the screen. The room and the floor
    // are outside `content`, so a settle never observes its own writes.
    const ro = new ResizeObserver(settle);
    ro.observe(content);
    ro.observe(el);
    // Shown again after a hidden `<Activity>` (a kept session view): a reader above the end is put
    // back where they were; a following view settles at the end below.
    if (!followRef.current && el.scrollTop === 0 && lastTopRef.current > 0) {
      markOwnScroll(OWN_SCROLL_MS);
      el.scrollTop = lastTopRef.current;
    }
    settle();
    return () => ro.disconnect();
  }, [settle, hasContent, markOwnScroll]);

  // ── Reader intent ─────────────────────────────────────────────────────
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const leaveEnd = (why: string) => {
      openedRef.current = null;
      if (!followRef.current) return;
      stopGlide();
      setFollow(false, why);
    };
    /** The reader moves the view: the held row goes with the content from here. */
    const letGo = () => {
      if (heldRef.current) heldRef.current.seen = null;
    };
    const updateChevron = (dist?: number) => {
      if (followRef.current) {
        setShowScrollButton(false);
        return;
      }
      const d = dist ?? distanceFromEnd(el);
      setShowScrollButton(chevronVisible(d - spacerHeightRef.current));
    };
    const maybeResume = (why: string) => {
      if (isAtEnd(distanceFromEnd(el))) {
        setFollow(true, why);
        setShowScrollButton(false);
      }
    };

    // Wheel: up = intent to leave; down = intent, and resumes at the end.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY !== 0) letGo();
      if (e.deltaY < 0) leaveEnd('wheel-up');
      requestAnimationFrame(() => {
        if (e.deltaY > 0) maybeResume('wheel-down');
        updateChevron();
      });
    };
    // Touch: any move is intent; a downward swipe that reaches the end resumes.
    let touchStartY = 0;
    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const dy = touchStartY - (e.touches[0]?.clientY ?? 0);
      letGo();
      if (dy < -6) leaveEnd('touch-up');
      requestAnimationFrame(() => {
        if (dy > 6) maybeResume('touch-down');
        updateChevron();
      });
    };
    // Keyboard scrolling, on `document` in the capture phase: the transcript carries no
    // tabindex, so the browser delivers the key to <body> or to whatever holds focus.
    const onKeyDown = (e: KeyboardEvent) => {
      // A session tab kept mounted but off-screen (`hidden`) must not react to a key aimed at
      // the visible transcript.
      if (el.clientHeight === 0) return;
      const intent = keyScrollIntentFor(e);
      if (!intent) return;
      if (intent === 'end') {
        // "Go to the end": a transcript that is still growing moves the end away from the
        // browser's own animation, so the reader would press End and never get follow back.
        goToEnd('auto', 'key-end');
        return;
      }
      letGo();
      if (intent === 'up') leaveEnd('key-up');
      requestAnimationFrame(() => {
        if (intent === 'down') maybeResume('key-down');
        updateChevron();
      });
    };
    // A row toggle, read in the capture phase: before its handler changes any layout.
    const onRowToggle = (e: Event) => {
      const trigger = e.target instanceof Element ? e.target.closest<HTMLElement>(ROW_TRIGGER) : null;
      if (!trigger) return;
      // A glide would carry the row away from the pointer.
      if (glideRef.current || sendWaitRef.current !== null) {
        stopGlide();
        setFollow(false, 'row-toggle');
      }
      const wasOpen = isRowOpen(trigger);
      const place = placeOf(el, wasOpen ? trigger : opensUnder(trigger));
      // Before the next layout, and only when the row did open or close: a click on a file name
      // inside the row opens the file instead.
      requestAnimationFrame(() => {
        if (trigger.isConnected && isRowOpen(trigger) === wasOpen) return;
        hold(place);
        if (wasOpen) {
          if (openedRef.current) openedRef.current = 'closing';
          return;
        }
        const givesBack = followRef.current || openedRef.current !== null;
        setFollow(false, 'row-opened');
        openedRef.current = givesBack ? 'open' : null;
      });
    };
    const onRowKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') onRowToggle(e);
    };
    // Scroll: NOT an intent signal. The transcript hides its scrollbar, so every reader scroll
    // arrives as wheel, touch or keys above; what reaches this listener is our own writes, the
    // browser clamping `scrollTop` when content shrinks, and tools that move the viewport.
    let lastTop = el.scrollTop;
    let lastScrollHeight = el.scrollHeight;
    let lastClientHeight = el.clientHeight;
    let scrollRaf = 0;
    const flushScroll = () => {
      scrollRaf = 0;
      // Hidden (`display: none`): the offset reads 0 and says nothing about the reader.
      if (el.clientHeight === 0) return;
      const top = el.scrollTop;
      const scrollHeight = el.scrollHeight;
      const clientHeight = el.clientHeight;
      const dist = scrollHeight - top - clientHeight;
      const movedTowardEnd = top >= lastTop;
      const geometryChanged = scrollHeight !== lastScrollHeight || clientHeight !== lastClientHeight;
      lastTop = top;
      lastTopRef.current = top;
      lastScrollHeight = scrollHeight;
      lastClientHeight = clientHeight;
      // Never fight a scroll we did not make. See `shouldReleaseFollow`.
      if (
        shouldReleaseFollow({
          following: followRef.current,
          // A glide writes every frame, and a busy main thread can deliver one of its scroll
          // events after the write's window: the glide's frames are ours while it runs.
          ours: performance.now() < ownScrollUntilRef.current || glideRef.current !== null || sendWaitRef.current !== null,
          geometryChanged,
          distanceFromEnd: dist,
        })
      ) {
        setFollow(false, 'scroll-away');
      }
      const held = heldRef.current;
      if (held) {
        const seen = seenTop(el, held.row);
        // Something else scrolled the view off the held row (a jump, find-in-page). A layout change
        // that waits for its settle moves the row too, but not the offset; a clamp ends at the end,
        // and the browser's own anchoring keeps the row where it is.
        const scrolled = Math.abs(top - held.top) >= 1 && (movedTowardEnd || !isAtEnd(dist));
        if (scrolled && held.seen !== null && Math.abs(seen - held.seen) >= 1) letGo();
        if (held.seen === null) {
          // Blank page the reader scrolled off the screen is gone; with none on screen, so is the hold.
          const contentEnd = (spacerElRef.current?.getBoundingClientRect().bottom ?? 0) - el.getBoundingClientRect().top;
          held.below = Math.min(held.below, clientHeight - seen);
          if (contentEnd >= clientHeight) hold(null);
          else placeFloor(top + seen + held.below);
        }
      }
      // Re-arm only when the viewport ARRIVED at the end moving toward it: the first frame of a
      // keyboard scroll up is 2-3px off the end, inside AT_END_PX. A view held in place did not move.
      if (!followRef.current && heldRef.current?.seen == null && movedTowardEnd && isAtEnd(dist)) {
        setFollow(true, 'scroll-to-end');
      }
      updateChevron(dist);
    };
    const onScroll = () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(flushScroll);
    };
    el.dataset.follow = String(followRef.current);

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('click', onRowToggle, { capture: true });
    el.addEventListener('keydown', onRowKey, { capture: true });
    document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('click', onRowToggle, { capture: true });
      el.removeEventListener('keydown', onRowKey, { capture: true });
      document.removeEventListener('keydown', onKeyDown, { capture: true });
      el.removeEventListener('scroll', onScroll);
    };
  }, [goToEnd, hasContent, setFollow, setShowScrollButton, stopGlide, hold, placeFloor]);

  return {
    scrollRef,
    contentRef,
    spacerElRef,
    floorElRef,
    scrollButtonStore,
    scrollToBottom,
    smoothScrollToAbsoluteBottom,
    anchorTurn,
    startAtTop,
    isRowHeld,
  };
}
