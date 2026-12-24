import { afterEach, describe, expect, test } from 'bun:test';
import { Activity, act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { useAutoScroll } from '@kortix/ui/internal/hooks/use-auto-scroll';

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
  HTMLElement: { value: win.HTMLElement, configurable: true },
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
}

let autoRef: ReturnType<typeof useAutoScroll> | null = null;

function Harness({ rows }: { rows: Row[] }) {
  const auto = useAutoScroll({ hasContent: true });
  // Captured in an effect, not render: the test drives the hook's public
  // methods (scrollToBottom) from outside act() via this module-level ref.
  useEffect(() => {
    autoRef = auto;
  });
  return (
    <div ref={auto.scrollRef} data-test="scroll">
      <div ref={auto.contentRef} data-test="content">
        {rows.map((row) => (
          <div
            key={row.id}
            data-turn-id={row.id}
            data-turn-continues={row.continues ? '' : undefined}
          >
            <button type="button" aria-expanded="false">
              row {row.id}
            </button>
          </div>
        ))}
        <div ref={auto.spacerElRef} data-test="spacer" />
      </div>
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
 * content plus the room, and a shorter content clamps `scrollTop` the way a browser does.
 */
function live(rows: { id: string; height: number }[], viewport = 600) {
  const heights = new Map(rows.map((row) => [row.id, row.height] as const));
  act(() => {
    root.render(<Harness rows={rows.map((row) => ({ id: row.id, top: 0, height: row.height }))} />);
  });
  const el = host.querySelector<HTMLElement>('[data-test="scroll"]')!;
  const content = host.querySelector('[data-test="content"]')!;
  const spacer = content.querySelector<HTMLElement>('[data-test="spacer"]')!;
  let top = 0;
  const contentEnd = () => [...heights.values()].reduce((sum, h) => sum + h, 0);
  const room = () => parseFloat(spacer.style.height || '0');
  const max = () => Math.max(0, contentEnd() + room() - viewport);
  stubLive(el, () => 0, () => viewport);
  Object.defineProperty(win.document, 'elementFromPoint', {
    value: (x: number, y: number) => {
      if (x < 0 || x > 800 || y < 0 || y > viewport) return null;
      const rowIndex = rows.findIndex((row) => {
        const rowTop = docTop(row.id) - top;
        return y >= rowTop && y < rowTop + (heights.get(row.id) ?? 0);
      });
      if (rowIndex >= 0) return rowEls[rowIndex] ?? null;
      const spacerTop = contentEnd() - top;
      if (y >= spacerTop && y < spacerTop + room()) return spacer;
      return content;
    },
    configurable: true,
  });
  Object.defineProperty(el, 'clientHeight', { value: viewport, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { get: () => contentEnd() + room(), configurable: true });
  const fireScroll = () => {
    act(() => {
      el.dispatchEvent(new win.Event('scroll') as unknown as Event);
    });
  };
  Object.defineProperty(el, 'scrollTop', {
    get: () => top,
    set: (v: number) => {
      const next = Math.min(Math.max(0, v), max());
      if (next === top) return;
      top = next;
      fireScroll();
    },
    configurable: true,
  });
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
    const rowEl = rowEls[i]!;
    stubLive(rowEl, () => docTop(row.id) - top, () => heights.get(row.id)!);
    const trigger = rowEl.querySelector('[aria-expanded]');
    if (trigger) stubLive(trigger, () => docTop(row.id) - top, () => 20);
  });
  stubLive(spacer, () => contentEnd() - top, room);
  return {
    el,
    room,
    /** A settle, the way the content observer drives one. */
    settle: () => act(() => autoRef?.scrollToBottom()),
    /** A row changes height: the browser clamps first, then the observer settles on the next frame. */
    resize: (id: string, height: number) => {
      heights.set(id, height);
      const clamped = Math.min(top, max());
      if (clamped !== top) {
        top = clamped;
        fireScroll();
      }
      act(() => observers.forEach((observer) => observer.fire()));
      runFrames(1000);
    },
    /** The reader scrolls: the scroll event follows the move. */
    scrollTo: (y: number) => {
      top = y;
      act(() => {
        el.dispatchEvent(new win.WheelEvent('wheel', { deltaY: -1 }) as unknown as Event);
        el.dispatchEvent(new win.Event('scroll') as unknown as Event);
      });
    },
    /** A reader click on a row's disclosure trigger (captured before its toggle lands). */
    toggle: (id: string) => {
      const i = rows.findIndex((row) => row.id === id);
      const trigger = rowEls[i]?.querySelector('[aria-expanded]');
      if (!trigger) throw new Error(`no disclosure trigger in row ${id}`);
      act(() => {
        trigger.dispatchEvent(new win.Event('click', { bubbles: true }) as unknown as Event);
      });
    },
    /** Where the reader sees a turn: its viewport top (`docTop - scrollTop`). */
    seenAt: (id: string) => docTop(id) - top,
    /** A layout pass with no height change, for the interaction settle. */
    frame: (t = 1000) => runFrames(t),
  };
}

const stubLive = (el: Element, top: () => number, height: () => number, width = 800) => {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({ top: top(), bottom: top() + height(), height: height(), left: 0, right: width, width, x: 0, y: top(), toJSON: () => ({}) }),
    configurable: true,
  });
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
    expect(page.el.scrollTop).toBe(384);
    expect(autoRef?.showScrollButton).toBe(true);
  });

  test('a pinned send keeps the sent row fixed while its reply streams (hit-test skips the spacer)', () => {
    const page = live(
      [
        { id: 'u0', height: 400 },
        { id: 'u1', height: 40 },
      ],
      900,
    );
    act(() => autoRef?.anchorTurn('u1'));
    runFrames(0, 225, 450);
    expect(page.el.scrollTop).toBe(384);
    expect(page.seenAt('u1')).toBe(16);
    // A layout pass while the send is pinned captures the reader anchor.
    page.resize('u1', 40);
    // The reply grows 160 px into the room under it. The hit test at 25% and 50% of the tall
    // viewport lands on the spacer, which is not content: the anchor must stay on the turn,
    // not walk the sent row up.
    page.resize('u1', 200);
    expect(page.el.scrollTop).toBe(384);
    expect(page.seenAt('u1')).toBe(16);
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


describe('a reader disclosure keeps the viewport still (KRTX-6049)', () => {
  test('expanding a row while following leaves the scroll offset and the clicked row fixed', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 400 },
      { id: 'u2', height: 200 },
    ]);
    page.settle();
    const beforeTop = page.el.scrollTop;
    const beforeSeen = page.seenAt('u2');
    expect(page.el.dataset.follow).toBe('true');
    page.toggle('u2');
    // The disclosure body grows 120 px. Before the fix, follow pinned the view to the new
    // end and moved the clicked row up by 120 px under the pointer.
    page.resize('u2', 320);
    expect(page.el.scrollTop).toBe(beforeTop);
    expect(page.seenAt('u2')).toBe(beforeSeen);
    expect(page.el.dataset.follow).toBe('false');
  });

  test('collapsing the row it opened returns to the original spot and resumes following', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 400 },
      { id: 'u2', height: 200 },
    ]);
    page.settle();
    const beforeTop = page.el.scrollTop;
    const beforeSeen = page.seenAt('u2');
    page.toggle('u2');
    page.resize('u2', 320);
    expect(page.el.scrollTop).toBe(beforeTop);
    expect(page.seenAt('u2')).toBe(beforeSeen);
    page.frame(1016);
    page.frame(1032);
    page.toggle('u2');
    page.resize('u2', 200);
    expect(page.el.scrollTop).toBe(beforeTop);
    expect(page.seenAt('u2')).toBe(beforeSeen);
    page.frame(1016);
    page.frame(1032);
    expect(page.el.dataset.follow).toBe('true');
  });

  test('streaming growth at the end still follows when no disclosure is open', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 200 },
    ]);
    page.settle();
    page.resize('u1', 260);
    expect(page.el.dataset.follow).toBe('true');
    expect(page.el.scrollHeight - page.el.scrollTop - page.el.clientHeight).toBe(0);
  });

  test('a reader scrolled up keeps their visible turn fixed when content above changes', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 400 },
      { id: 'u2', height: 400 },
    ]);
    page.settle();
    // Reader scrolls to the middle, looking at u1 (u0 is entirely above the viewport).
    page.scrollTo(600);
    page.frame();
    const beforeSeen = page.seenAt('u1');
    // A row above the viewport shrinks by 80 px (a settled burst folding, an older turn
    // re-measuring): without an anchor the visible turn moved up 80 px.
    page.resize('u0', 420);
    expect(page.seenAt('u1')).toBe(beforeSeen);
    expect(page.el.dataset.follow).toBe('false');
  });

  test('a history hold that was following resumes follow even when content grew mid-hold', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 200 },
    ]);
    page.settle();
    expect(page.el.dataset.follow).toBe('true');
    let hold: { apply: () => void; release: () => void } | null = null;
    act(() => {
      hold = autoRef!.holdHistoryAnchor();
    });
    expect(page.el.dataset.follow).toBe('false');
    // A streamed reply grows while the history pull owns the viewport.
    page.resize('u1', 260);
    act(() => {
      hold!.release();
    });
    expect(page.el.dataset.follow).toBe('true');
  });

  test('a history hold does not resume follow when the reader scrolls up during it', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 600 },
    ]);
    page.settle();
    expect(page.el.dataset.follow).toBe('true');
    let hold: { apply: () => void; release: () => void } | null = null;
    act(() => {
      hold = autoRef!.holdHistoryAnchor();
    });
    expect(page.el.dataset.follow).toBe('false');
    page.scrollTo(0);
    act(() => {
      hold!.release();
    });
    expect(page.el.dataset.follow).toBe('false');
    expect(page.el.scrollTop).toBe(0);
  });

  test('a disclosure click during a send glide stops the glide instead of scrolling the row away', () => {
    const page = live(
      [
        { id: 'u0', height: 500 },
        { id: 'u1', height: 400 },
      ],
      600,
    );
    act(() => autoRef?.anchorTurn('u0'));
    runFrames(0);
    runFrames(100);
    const beforeTop = page.el.scrollTop;
    const beforeSeen = page.seenAt('u0');
    expect(beforeTop).toBeGreaterThan(0);
    page.toggle('u0');
    page.resize('u0', 620);
    runFrames(1016);
    runFrames(1032);
    expect(page.el.scrollTop).toBe(beforeTop);
    expect(page.seenAt('u0')).toBe(beforeSeen);
  });

  test('collapsing an open row at the end keeps the clicked row in place instead of clamping', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 400 },
      { id: 'u2', height: 320 },
    ]);
    page.settle();
    expect(page.el.scrollTop).toBe(644);
    const beforeTop = page.el.scrollTop;
    const beforeSeen = page.seenAt('u2');
    expect(beforeSeen).toBe(256);
    page.toggle('u2');
    page.resize('u2', 200);
    // The browser clamped scrollTop to 524 before settle; the held room restores 644 instead,
    // keeping the clicked row at the same screen position.
    expect(page.el.scrollTop).toBe(beforeTop);
    expect(page.seenAt('u2')).toBe(beforeSeen);
    // The browser delivers our restoration as a scroll event on the next frame; it must not
    // re-arm follow and end the interaction mid-collapse.
    page.frame(1016);
    expect(page.el.dataset.follow).toBe('false');
    expect(page.el.scrollTop).toBe(beforeTop);
    page.frame(1032);
    expect(page.el.dataset.follow).toBe('true');
  });

  test('streamed growth fills the held room before follow moves the row again', () => {
    const page = live([
      { id: 'u0', height: 500 },
      { id: 'u1', height: 400 },
      { id: 'u2', height: 320 },
    ]);
    page.settle();
    page.toggle('u2');
    page.resize('u2', 200);
    page.frame(1016);
    page.frame(1032);
    expect(page.el.scrollTop).toBe(644);
    expect(page.seenAt('u2')).toBe(256);
    // 20 px of new content consumes 20 px of the 120 px held room: the row still does not move.
    page.resize('u2', 220);
    expect(page.el.scrollTop).toBe(644);
    expect(page.seenAt('u2')).toBe(256);
    // Growth past the held room resumes ordinary follow.
    page.resize('u2', 360);
    expect(page.el.scrollTop).toBe(684);
    expect(page.seenAt('u2')).toBe(216);
  });
});
