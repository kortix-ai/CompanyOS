import { afterEach, describe, expect, test } from 'bun:test';
import { Activity, act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { useAutoScroll } from '@kortix/ui/internal/hooks/use-auto-scroll';
import { captureTurnScrollAnchor, holdTurnScrollAnchor } from '../../../../packages/ui/src/session/thread/session-history-scroll';

/**
 * A sent message sits at the top of the viewport with its reply filling the page under it, the
 * way ChatGPT and Claude.ai move a chat (KRTX-5238), through the real hook. The room under the
 * content belongs to the sent message, never to the agent being busy: the old hook sized a room
 * that appeared while the agent worked and vanished when it stopped, the reported jumping.
 */

const win = new Window({ width: 1000, height: 600 });
let frames: ((t: number) => void)[] = [];
/** Run the queued animation frames at each time (ms), in order. */
const runFrames = (...times: number[]) => {
  for (const t of times) {
    const due = frames;
    frames = [];
    act(() => due.forEach((cb) => cb(t)));
  }
};
/** A ResizeObserver a test fires by hand (`live().resize`), the way layout fires it. */
const observers = new Set<TestResizeObserver>();
class TestResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe() {
    observers.add(this);
  }
  unobserve() {}
  disconnect() {
    observers.delete(this);
  }
  fire() {
    this.callback();
  }
}
Object.defineProperties(globalThis, {
  window: { value: win, configurable: true },
  document: { value: win.document, configurable: true },
  // Frames run only when a test runs them (`runFrames`), at the times it names.
  requestAnimationFrame: {
    value: (cb: (t: number) => void) => frames.push(cb),
    configurable: true,
  },
  cancelAnimationFrame: { value: () => {}, configurable: true },
  ResizeObserver: { value: TestResizeObserver, configurable: true },
  MutationObserver: { value: win.MutationObserver, configurable: true },
  Element: { value: win.Element, configurable: true },
  IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
});

interface Rect {
  top: number;
  height: number;
}

const stubRect = (el: Element, rect: Rect) => {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({
      top: rect.top,
      bottom: rect.top + rect.height,
      height: rect.height,
      left: 0,
      right: 0,
      width: 0,
      x: rect.top,
      y: rect.top,
      toJSON: () => ({}),
    }),
    configurable: true,
  });
};

/** A viewport over `scrollHeight` px of content; `scrollTop` is a plain value the hook writes. */
const stubViewport = (el: Element, clientHeight: number, scrollHeight = clientHeight) => {
  let top = 0;
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = v), configurable: true });
};

/** The stubbed geometry of one fixture row. */

interface Row {
  id: string;
  top: number;
  height: number;
  /** Carries `data-turn-continues` (a compaction or the work after it). */
  continues?: boolean;
  /** What `aria-controls` names: the text over the trigger ("Show more"), or a panel under it that
   *  has no box until the row opens. */
  controls?: 'above' | 'hidden';
}

let autoRef: ReturnType<typeof useAutoScroll> | null = null;
let harnessRenders = 0;

/** One turn with a row that opens. The name inside the row opens something else, not the row. */
function HarnessTurn({ row }: { row: Row }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-turn-id={row.id} data-turn-continues={row.continues ? '' : undefined}>
      <div id={`text-${row.id}`} />
      <button
        type="button"
        aria-expanded={open}
        aria-controls={row.controls ? `text-${row.id}` : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          setOpen(!open);
        }}
      >
        <span data-test="name" onClick={(e) => e.stopPropagation()} />
      </button>
    </div>
  );
}

function Harness({ rows }: { rows: Row[] }) {
  const auto = useAutoScroll({ hasContent: true });
  // Captured in an effect, not render: the test drives the hook's public
  // methods (scrollToBottom) from outside act() via this module-level ref.
  useEffect(() => {
    autoRef = auto;
    harnessRenders += 1;
  });
  return (
    <div ref={auto.scrollRef} data-test="scroll">
      <div data-test="content">
        <div ref={auto.contentRef}>
          {rows.map((row) => (
            <HarnessTurn key={row.id} row={row} />
          ))}
        </div>
        <div ref={auto.spacerElRef} data-test="spacer" />
      </div>
      <div ref={auto.floorElRef} data-test="floor" />
    </div>
  );
}

// DOM values are typed through the global document (lib.dom) while the
// runtime objects are happy-dom's — the same lie every happy-dom test here
// tells (game-of-life.test.tsx). `win` is only for the runtime globals above.
const host = document.createElement('div');
document.body.appendChild(host);
const root = createRoot(host);

/** Mount the fixture and stub the geometry `sizeRoom` reads. */
function mount(rows: Row[], viewport = 600, scrollHeight = viewport) {
  act(() => {
    root.render(<Harness rows={rows} />);
  });
  const content = host.querySelector('[data-test="content"]')!;
  const scroll = host.querySelector('[data-test="scroll"]')!;
  stubViewport(scroll, viewport, scrollHeight);
  const els = Array.from(content.querySelectorAll('[data-turn-id]'));
  for (const [i, row] of rows.entries()) stubRect(els[i]!, { top: row.top, height: row.height });
  // The spacer lives at the end of the content: its top edge is the content end.
  const end = rows.reduce((max, r) => Math.max(max, r.top + r.height), 0);
  stubRect(content.querySelector('[data-test="spacer"]')!, { top: end, height: 0 });
  return { content, scroll };
}

/**
 * A live layout: each row's rect and the spacer's follow `scrollTop`, `scrollHeight` is the
 * content plus the room, or the floor when that is lower down, and a shorter page clamps
 * `scrollTop` the way a browser does. Every change of `scrollTop` sends a scroll event on the next
 * frame, whoever made it. A turn's trigger is at its top, or under the text it opens (`controls`).
 */
function live(rows: Omit<Row, 'top'>[], opened = 600) {
  let viewport = opened;
  const folded = new Set<string>();
  const heights = new Map(rows.map((row) => [row.id, row.height] as const));
  act(() => {
    root.render(<Harness rows={rows.map((row) => ({ ...row, top: 0 }))} />);
  });
  const el = host.querySelector<HTMLElement>('[data-test="scroll"]')!;
  const content = host.querySelector('[data-test="content"]')!;
  const spacer = content.querySelector<HTMLElement>('[data-test="spacer"]')!;
  const floor = host.querySelector<HTMLElement>('[data-test="floor"]')!;
  let top = 0;
  const contentEnd = () => [...heights.values()].reduce((sum, h) => sum + h, 0);
  const room = () => parseFloat(spacer.style.height || '0');
  const pageEnd = () => Math.max(contentEnd() + room(), parseFloat(floor.style.top || '0') + 1);
  const max = () => Math.max(0, pageEnd() - viewport);
  const moveTo = (y: number) => {
    if (viewport === 0) return; // Hidden: no layout, no scroll.
    const next = Math.min(Math.max(0, y), max());
    if (next === top) return;
    top = next;
    frames.unshift(() => el.dispatchEvent(new win.Event('scroll') as unknown as Event));
  };
  Object.defineProperty(el, 'clientHeight', { get: () => viewport, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { get: pageEnd, configurable: true });
  // A read after a layout change sees the clamp, as a forced layout does.
  Object.defineProperty(el, 'scrollTop', { get: () => (moveTo(top), top), set: moveTo, configurable: true });
  const rowEls = Array.from(content.querySelectorAll('[data-turn-id]'));
  const docTop = (id: string) => {
    let y = 0;
    for (const [rowId, h] of heights) {
      if (rowId === id) return y;
      y += h;
    }
    return y;
  };
  rows.forEach((row, i) => {
    const height = () => heights.get(row.id)!;
    stubLive(rowEls[i]!, () => docTop(row.id) - el.scrollTop, height);
    const trigger = rowEls[i]!.querySelector('button')!;
    const above = row.controls === 'above';
    const noBox = () => row.controls === 'hidden' && trigger.getAttribute('aria-expanded') === 'false';
    stubLive(rowEls[i]!.querySelector('div')!, () => (noBox() ? 0 : docTop(row.id) - el.scrollTop), () => (noBox() ? 0 : height()));
    const triggerTop = () => docTop(row.id) + (above ? height() - 20 : 0) - el.scrollTop;
    const unseen = () => viewport === 0 || folded.has(row.id);
    stubLive(trigger, () => (unseen() ? 0 : triggerTop()), () => (unseen() ? 0 : 20));
  });
  const triggerOf = (id: string) => rowEls[rows.findIndex((row) => row.id === id)]!.querySelector<HTMLElement>('button')!;
  stubLive(spacer, () => contentEnd() - el.scrollTop, room);
  const lay = (id: string, height: number) => {
    heights.set(id, height);
    moveTo(top);
  };
  return {
    el,
    room,
    /** A settle, the way the content observer drives one. */
    settle: () => act(() => autoRef?.scrollToBottom()),
    /** A row changes height: the browser clamps, then the observer settles. What follows is painted. */
    resize: (id: string, height: number) => {
      lay(id, height);
      act(() => observers.forEach((observer) => observer.fire()));
    },
    /** The same, read in the commit that made it: a layout effect runs before the observer. */
    lay,
    /** A turn's work is folded away: its row stays mounted with no box (`display: none`). */
    fold: (id: string) => folded.add(id),
    /** The viewport gets another height: a tall draft, or 0 while the chat is hidden. */
    view: (height: number) => {
      viewport = height;
      moveTo(top);
      act(() => observers.forEach((observer) => observer.fire()));
    },
    /** The reader clicks a row's trigger. */
    toggle: (id: string) => {
      act(() => triggerOf(id).click());
      runFrames(1000);
    },
    /** Where the reader sees the trigger of a row. */
    seen: (id: string) => triggerOf(id).getBoundingClientRect().top,
    triggerOf,
    /** The reader scrolls: the scroll event follows the move. */
    scrollTo: (y: number) => {
      top = y;
      act(() => {
        el.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -1 }) as unknown as Event);
        el.dispatchEvent(new win.Event('scroll') as unknown as Event);
      });
    },
  };
}

const stubLive = (el: Element, top: () => number, height: () => number) => {
  const rect = () => ({ top: top(), bottom: top() + height(), height: height(), left: 0, right: 0, width: 0, x: 0, y: top(), toJSON: () => ({}) });
  Object.defineProperty(el, 'getBoundingClientRect', { value: rect, configurable: true });
  // No box: out of the document, or `display: none`.
  Object.defineProperty(el, 'getClientRects', { value: () => (el.isConnected && height() > 0 ? [rect()] : []), configurable: true });
};

/** The spacer height after a settle (`scrollToBottom` drives one). */
function spacerHeight(): string | null {
  const spacer = host.querySelector<HTMLElement>('[data-test="spacer"]');
  act(() => autoRef?.scrollToBottom());
  return spacer?.style.height ?? null;
}

afterEach(async () => {
  await act(async () => root.render(null));
  autoRef = null;
  frames = [];
});

describe('a sent message sits at the top, its reply fills the page under it', () => {
  test('a session opened from the list ends with the 24 px gap only', () => {
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ]);
    expect(spacerHeight()).toBe('24px');
  });

  test('a send leaves one page under the sent message: 600 − 16 − 40 = 544 px', () => {
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ]);
    act(() => autoRef?.anchorTurn('u1'));
    expect(spacerHeight()).toBe('544px');
  });

  test('the room shrinks as the reply grows, so the content height and the screen stay put', () => {
    const rows = [
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 40 },
    ];
    mount(rows);
    act(() => autoRef?.anchorTurn('u1'));
    expect(spacerHeight()).toBe('544px');
    // The reply streamed 200 px, the turn ended, another agent's report folded in under it.
    mount([
      { id: 'u0', top: 0, height: 400 },
      { id: 'u1', top: 400, height: 240 },
      { id: 'report', top: 640, height: 20, continues: true },
    ]);
    expect(spacerHeight()).toBe('324px');
  });

  test('a turn above the view that shrinks never opens blank space under the content', () => {
    // A live layout: rects follow scrollTop, scrollHeight is the content plus the room.
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 900 }]);
    act(() => autoRef?.anchorTurn('u1'));
    page.settle();
    // 900 px of reply: more than the page, so only the gap, and the view at the end (1324 − 600).
    expect(page.room()).toBe(24);
    expect(page.el.scrollTop).toBe(724);
    // The turn above scrolls out and stands in 80 px shorter, three times: the browser clamps
    // the view, so the lines on screen stay put and the end stays the end.
    for (const height of [320, 240, 160]) {
      page.resize('u0', height);
      expect(page.room()).toBe(24);
      expect(page.el.scrollHeight - page.el.scrollTop - page.el.clientHeight).toBe(0);
    }
    expect(page.el.scrollTop).toBe(484);
  });

  test('the sent message stays where the glide lands: a long reply runs on below, the chevron offers its end', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450);
    // At the top: 400 px above it, then the page of room under it (600 − 16 − 40).
    expect(page.el.scrollTop).toBe(384);
    expect(page.el.dataset.follow).toBe('false');
    // The reply streams 1500 px: the view does not follow it.
    page.resize('u1', 1540);
    runFrames(1000);
    expect(page.el.scrollTop).toBe(384);
    expect(autoRef?.scrollButtonStore.getState()).toBe(true);
  });

  test('a reply longer than the page leaves only the gap, and the viewport glides to the end', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    act(() => autoRef?.anchorTurn('u0'));
    expect(spacerHeight()).toBe('24px');
    expect((scroll as HTMLElement).dataset.follow).toBe('true');
    runFrames(0, 225, 450);
    expect((scroll as HTMLElement).scrollTop).toBe(1400);
  });

  test('the send glide eases toward the end and re-aims when the end moves mid-glide', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    const el = scroll as HTMLElement;
    act(() => autoRef?.anchorTurn('u0'));
    runFrames(0, 225);
    // Halfway in time is 87.5% of the way on the ease-out curve: 1400 × 0.875.
    expect(el.scrollTop).toBe(1225);
    // The reply grew 300 px during the glide: it lands on the new end, not the old one.
    Object.defineProperty(scroll, 'scrollHeight', { value: 2300, configurable: true });
    runFrames(450);
    expect(el.scrollTop).toBe(1700);
  });

  test('the send glide waits for the sent message to render', () => {
    const { scroll } = mount([{ id: 'u0', top: 0, height: 2000 }], 600, 2000);
    act(() => autoRef?.anchorTurn('later'));
    runFrames(0, 450);
    expect((scroll as HTMLElement).scrollTop).toBe(0);
  });
});

/**
 * A session view kept mounted behind the visible one (KRTX-5860) is hidden by its `<Activity>`:
 * `display: none` drops the scroll offset, and showing it again runs the layout effects anew.
 */
function keptView(heights: number[], viewport = 600) {
  const rows = heights.map((height, i) => ({ id: `u${i}`, top: 0, height }));
  const show = (mode: 'visible' | 'hidden') =>
    act(() => {
      root.render(
        <Activity mode={mode}>
          <Harness rows={rows} />
        </Activity>,
      );
    });
  show('visible');
  const el = host.querySelector<HTMLElement>('[data-test="scroll"]')!;
  const spacer = host.querySelector<HTMLElement>('[data-test="spacer"]')!;
  let shown = true;
  let top = 0;
  const contentEnd = heights.reduce((sum, h) => sum + h, 0);
  const room = () => parseFloat(spacer.style.height || '0');
  const max = () => Math.max(0, contentEnd + room() - viewport);
  Object.defineProperty(el, 'clientHeight', { get: () => (shown ? viewport : 0), configurable: true });
  Object.defineProperty(el, 'scrollHeight', { get: () => (shown ? contentEnd + room() : 0), configurable: true });
  Object.defineProperty(el, 'scrollTop', {
    get: () => (shown ? top : 0),
    set: (v: number) => {
      if (shown) top = Math.min(Math.max(0, v), max());
    },
    configurable: true,
  });
  stubRect(spacer, { top: contentEnd, height: 0 });
  // The first settle, the way the content observer drives one once layout exists.
  act(() => autoRef?.scrollToBottom());
  return {
    el,
    end: () => max(),
    /** The reader scrolls up to `y`: the wheel says why, the scroll event follows the move. */
    readTo: (y: number) => {
      act(() => el.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -1 })));
      top = y;
      act(() => el.dispatchEvent(new window.Event('scroll')));
      runFrames(100);
    },
    hide: () => {
      show('hidden');
      shown = false;
      top = 0;
      runFrames(200);
    },
    show: () => {
      shown = true;
      show('visible');
    },
  };
}

describe('a session view shown again after its <Activity> hid it (KRTX-5860)', () => {
  test('a reader above the end is put back where they were', () => {
    const view = keptView([600, 600, 600]);
    view.readTo(300);
    expect(view.el.dataset.follow).toBe('false');
    view.hide();
    view.show();
    expect(view.el.scrollTop).toBe(300);
    expect(view.el.dataset.follow).toBe('false');
  });

  test('a reader at the end comes back at the end, still following', () => {
    const view = keptView([600, 600, 600]);
    expect(view.el.scrollTop).toBe(view.end());
    view.hide();
    view.show();
    expect(view.el.scrollTop).toBe(view.end());
    expect(view.el.dataset.follow).toBe('true');
  });
});

/** Three turns, the last one 200 px tall, the view at the end: 1100 + 24 - 600 = 524. */
const threeTurns = () => {
  const page = live([{ id: 'u0', height: 500 }, { id: 'u1', height: 400 }, { id: 'u2', height: 200 }]);
  page.settle();
  runFrames(0, 16);
  expect(page.el.scrollTop).toBe(524);
  expect(page.el.dataset.follow).toBe('true');
  return page;
};

/** A height animation: every step is a layout pass, a settle, and the next frame's events. */
const animate = (page: ReturnType<typeof live>, id: string, heights: number[], check: () => void) => {
  for (const height of heights) {
    page.resize(id, height);
    check();
    runFrames(1000);
    check();
  }
};

describe('a row the reader opens or closes stays where it is on screen (KRTX-6049)', () => {
  test('opening the last row while the view follows moves nothing, and more text does not either', () => {
    const page = threeTurns();
    const at = page.seen('u2');
    page.toggle('u2');
    animate(page, 'u2', [203, 260, 320, 900], () => {
      expect(page.seen('u2')).toBe(at);
      expect(page.el.scrollTop).toBe(524);
    });
    expect(page.el.dataset.follow).toBe('false');
    expect(autoRef?.scrollButtonStore.getState()).toBe(true);
  });

  test('closing it again moves nothing and gives follow back', () => {
    const page = threeTurns();
    const at = page.seen('u2');
    page.toggle('u2');
    animate(page, 'u2', [260, 320], () => {});
    page.toggle('u2');
    animate(page, 'u2', [280, 230, 200], () => expect(page.seen('u2')).toBe(at));
    expect(page.el.dataset.follow).toBe('true');
    expect(autoRef?.scrollButtonStore.getState()).toBe(false);
  });

  test('closing an open row at the end leaves the page under it: nothing clamps the view', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.settle(); // The reader goes to the end of the open row.
    runFrames(1000, 1016);
    expect(page.el.scrollTop).toBe(644);
    const at = page.seen('u2');
    page.toggle('u2');
    animate(page, 'u2', [280, 230, 200], () => {
      expect(page.seen('u2')).toBe(at);
      expect(page.el.scrollTop).toBe(644);
    });
    // The next reply fills the 120 px that are left before the view follows it.
    page.resize('u2', 320);
    expect(page.el.scrollTop).toBe(644);
    page.resize('u2', 340);
    expect(page.el.scrollTop).toBe(664);
  });

  test('the page left under a closed row goes as the reader scrolls it off the screen', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.settle();
    page.toggle('u2');
    animate(page, 'u2', [200], () => {});
    expect(page.el.scrollHeight).toBe(1244);
    page.scrollTo(600);
    runFrames(1000, 1016);
    expect(page.el.scrollHeight).toBe(1200);
    page.scrollTo(400);
    runFrames(1000, 1016);
    expect(page.el.scrollHeight).toBe(1124);
  });

  test('a "Show less" under the text it closes stays under the pointer', () => {
    const page = live([{ id: 'u0', height: 900 }, { id: 'u1', height: 60, controls: 'above' }, { id: 'u2', height: 900 }]);
    page.scrollTo(600);
    page.toggle('u1');
    animate(page, 'u1', [500, 1000], () => expect(page.el.scrollTop).toBe(600));
    page.scrollTo(1500);
    runFrames(1000, 1016);
    const at = page.seen('u1');
    page.toggle('u1');
    animate(page, 'u1', [700, 300, 60], () => expect(page.seen('u1')).toBe(at));
    expect(page.el.scrollTop).toBe(560);
  });

  test('a click in the middle of a send glide stops it: the row does not leave the pointer', () => {
    const page = live([{ id: 'u0', height: 900 }, { id: 'u1', height: 300 }, { id: 'u2', height: 40 }]);
    act(() => autoRef?.anchorTurn('u2'));
    runFrames(0, 100);
    const at = page.seen('u1');
    act(() => page.triggerOf('u1').click());
    for (const time of [116, 200, 300, 500]) {
      runFrames(time);
      expect(page.seen('u1')).toBe(at);
    }
    animate(page, 'u1', [360, 420], () => expect(page.seen('u1')).toBe(at));
  });

  test('a panel that has no box until its row opens is not what stays in place', () => {
    const page = live([{ id: 'u0', height: 900 }, { id: 'u1', height: 60, controls: 'hidden' }, { id: 'u2', height: 900 }]);
    page.scrollTo(600);
    runFrames(1000, 1016);
    page.toggle('u1');
    animate(page, 'u1', [160, 300], () => expect(page.el.scrollTop).toBe(600));
  });

  test('a click that opens something else than the row leaves the view following', () => {
    const page = threeTurns();
    act(() => page.triggerOf('u2').querySelector<HTMLElement>('[data-test="name"]')!.click());
    runFrames(1000);
    expect(page.el.dataset.follow).toBe('true');
    page.resize('u2', 300);
    expect(page.el.scrollTop).toBe(624);
    // It holds no page either: text that goes away leaves no blank under the end.
    page.resize('u2', 100);
    expect(page.el.scrollHeight).toBe(1024);
  });

  test('a click on a name inside an open row holds nothing either', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.settle();
    runFrames(1000, 1016);
    act(() => page.triggerOf('u2').querySelector<HTMLElement>('[data-test="name"]')!.click());
    runFrames(1000);
    page.resize('u2', 200);
    expect(page.el.scrollHeight).toBe(1124);
  });

  test('an open row that is folded away with its turn\'s work does not move the view', () => {
    const page = live([{ id: 'u0', height: 900 }, { id: 'u1', height: 300 }, { id: 'u2', height: 900 }]);
    page.scrollTo(700);
    runFrames(1000, 1016);
    page.toggle('u1');
    animate(page, 'u1', [400], () => {});
    page.fold('u1');
    page.resize('u1', 40);
    for (const height of [950, 1000, 1050]) page.resize('u2', height);
    expect(page.el.scrollTop).toBe(700);
  });

  test('a sideways wheel is not the reader leaving the row', () => {
    const page = live([{ id: 'u0', height: 900 }, { id: 'u1', height: 1000, controls: 'above' }, { id: 'u2', height: 900 }]);
    page.scrollTo(1500);
    act(() => page.triggerOf('u1').click());
    runFrames(1000, 1016);
    const at = page.seen('u1');
    page.toggle('u1');
    act(() => page.el.dispatchEvent(new win.WheelEvent('wheel', { deltaX: 40, deltaY: 0 }) as unknown as Event));
    animate(page, 'u1', [700, 300, 60], () => expect(page.seen('u1')).toBe(at));
  });

  test('a closed row that leaves the chat leaves no blank page behind', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.settle();
    page.toggle('u2');
    animate(page, 'u2', [200], () => {});
    expect(page.el.scrollHeight).toBe(1244);
    page.triggerOf('u2').remove();
    page.resize('u2', 100);
    expect(page.el.scrollHeight).toBe(1024);
  });

  test('a layout pass while the chat is hidden does not lose the page under a closed row', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.settle();
    page.toggle('u2');
    animate(page, 'u2', [200], () => {});
    page.view(0);
    page.view(600);
    expect(page.el.scrollHeight).toBe(1244);
    expect(page.el.scrollTop).toBe(644);
  });

  test('Enter on a row holds it like a click', () => {
    const page = threeTurns();
    // A row that is no native button handles the key itself, and no click follows.
    act(() => page.triggerOf('u2').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }) as unknown as Event));
    runFrames(1000);
    expect(page.triggerOf('u2').getAttribute('aria-expanded')).toBe('true');
    page.resize('u2', 320);
    expect(page.el.scrollTop).toBe(524);
  });

  test('the reader leaves the end with a row open: closing it does not take them back', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.scrollTo(500);
    runFrames(1000, 1016);
    page.toggle('u2');
    // It gets shorter than it was, so the end comes up to where the reader is.
    animate(page, 'u2', [200, 150], () => expect(page.el.scrollTop).toBe(500));
    expect(page.el.dataset.follow).toBe('false');
  });

  test('the smallest scroll up is the reader\'s: the next text does not undo it', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.settle();
    page.toggle('u2');
    animate(page, 'u2', [200], () => {});
    page.scrollTo(641);
    runFrames(1000, 1016);
    page.resize('u2', 230);
    expect(page.el.scrollTop).toBe(641);
  });

  test('the button to the end shows without a render of the chat', () => {
    const page = threeTurns();
    const renders = harnessRenders;
    page.toggle('u2');
    animate(page, 'u2', [900], () => {});
    expect(autoRef?.scrollButtonStore.getState()).toBe(true);
    expect(harnessRenders).toBe(renders);
  });
});

describe('a layout change is settled before it is painted (KRTX-6049)', () => {
  test('streamed text is on screen in the frame it is laid out in', () => {
    const page = threeTurns();
    page.resize('u2', 260);
    // No animation frame has run since the layout: this is what the browser paints.
    expect(page.el.scrollTop).toBe(584);
  });

  test('a sent message stays put when its reply gets shorter', () => {
    const page = live([{ id: 'u0', height: 400 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450, 466);
    expect(page.seen('u1')).toBe(16);
    // The reply grows 200 px, a step folds and takes 80 px back, the reply runs past the page.
    animate(page, 'u1', [240, 160, 700, 1500], () => expect(page.seen('u1')).toBe(16));
    expect(page.el.dataset.follow).toBe('false');
  });

  test('a send after a closed row lands at the top, also when the viewport got shorter', () => {
    const page = threeTurns();
    page.toggle('u2');
    animate(page, 'u2', [320], () => {});
    page.settle();
    page.toggle('u2');
    animate(page, 'u2', [200], () => {});
    // A tall draft takes 300 px of the viewport.
    page.view(300);
    act(() => autoRef?.anchorTurn('u2'));
    runFrames(2000, 2225, 2450, 2466);
    expect(page.seen('u2')).toBe(16);
  });

  test('a jump away from the sent message is not pulled back by the reply', () => {
    const page = live([{ id: 'u0', height: 900 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450, 466);
    page.el.scrollTop = 100;
    runFrames(1000, 1016);
    page.resize('u1', 300);
    expect(page.el.scrollTop).toBe(100);
  });
});

describe('a history pull holds its own anchor (KRTX-6049)', () => {
  const pull = (page: ReturnType<typeof live>) => {
    const content = autoRef!.contentRef.current!;
    return holdTurnScrollAnchor(page.el, content, captureTurnScrollAnchor(page.el), autoRef!.isRowHeld);
  };

  test('a view at the end keeps following when the reply grows during the pull', () => {
    const page = threeTurns();
    const hold = pull(page);
    page.resize('u2', 260);
    act(() => hold.release());
    expect(page.el.dataset.follow).toBe('true');
    expect(page.el.scrollTop).toBe(584);
  });

  test('a reader who scrolls up during the pull is not taken back to the end', () => {
    const page = threeTurns();
    const hold = pull(page);
    page.scrollTo(300);
    runFrames(1000, 1016);
    page.resize('u2', 260);
    act(() => hold.release());
    expect(page.el.dataset.follow).toBe('false');
    expect(page.el.scrollTop).toBe(300);
  });

  test('older turns that land above a sent message move it once, not twice', () => {
    const page = live([{ id: 'older', height: 0 }, { id: 'u0', height: 400 }, { id: 'u1', height: 40 }]);
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450, 466);
    // The reply runs far past the page: a second correction would have room to move the view.
    page.resize('u1', 2000);
    const hold = pull(page);
    page.resize('older', 500);
    expect(page.el.scrollTop).toBe(884);
    expect(page.seen('u1')).toBe(16);
    act(() => hold.release());
    page.resize('u1', 2100);
    expect(page.seen('u1')).toBe(16);
  });

  test('a row closed during the pull stays in place, then and after it', () => {
    const page = live([{ id: 'older', height: 0 }, { id: 'u0', height: 900 }, { id: 'u1', height: 1000, controls: 'above' }, { id: 'u2', height: 900 }]);
    page.scrollTo(1500);
    runFrames(1000, 1016);
    act(() => page.triggerOf('u1').click()); // Open: its text is on screen.
    const hold = pull(page);
    const at = page.seen('u1');
    page.toggle('u1');
    animate(page, 'u1', [700, 300, 60], () => expect(page.seen('u1')).toBe(at));
    page.resize('older', 400);
    expect(page.seen('u1')).toBe(at);
    act(() => hold.release());
    page.resize('u2', 950);
    expect(page.seen('u1')).toBe(at);
  });

  test('a reader who scrolls during the pull takes the view with them, held row or not', () => {
    const page = live([{ id: 'older', height: 0 }, { id: 'u0', height: 900 }, { id: 'u1', height: 200 }, { id: 'u2', height: 900 }]);
    page.scrollTo(700);
    runFrames(1000, 1016);
    page.toggle('u1');
    const hold = pull(page);
    page.resize('older', 400);
    expect(page.el.scrollTop).toBe(1100);
    page.scrollTo(900);
    runFrames(1000, 1016);
    page.resize('u2', 950);
    act(() => hold.release());
    expect(page.el.scrollTop).toBe(900);
  });

  test('a held row that goes away with the end of the pull leaves the correction to the pull', () => {
    const page = live([{ id: 'older', height: 0 }, { id: 'u0', height: 900 }, { id: 'u1', height: 200 }, { id: 'u2', height: 900 }]);
    page.scrollTo(500);
    runFrames(1000, 1016);
    page.toggle('u1');
    const hold = pull(page);
    page.fold('u1');
    page.lay('older', 400);
    act(() => hold.release());
    expect(page.el.scrollTop).toBe(900);
  });

  test('the browser anchors nothing during the pull, and the turns again after it', () => {
    const page = threeTurns();
    const hold = pull(page);
    expect(autoRef?.contentRef.current?.style.overflowAnchor).toBe('none');
    act(() => hold.release());
    expect(autoRef?.contentRef.current?.style.overflowAnchor).toBe('');
    expect(page.el.scrollTop).toBe(524);
  });
});
