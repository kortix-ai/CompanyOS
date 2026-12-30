/**
 * The page a drawer row is opening, while the Android drawer still slides away.
 * `NextPageCover` draws its header; `PageBody` skips its own header-first step
 * while the cover does that job.
 */
import { create } from 'zustand';

export interface NextPage {
  /** `page`: a drawer page's large title. `thread`: a session's header. `sheet`: Settings. */
  kind: 'page' | 'thread' | 'sheet';
  title: string;
}

/** Frames until a page that has just mounted has drawn its own header. */
const FRAMES_UNTIL_DRAWN = 2;

/** A page that was already open mounts nothing: the cover then comes down after this long. */
const ALREADY_OPEN_MS = 300;

/** Settings is its own screen on top of the project page: the cover stays under it until that screen is up. */
const SHEET_UP_MS = 500;

export const useNextPage = create<{ page: NextPage | null }>(() => ({ page: null }));

export function coverWithNextPage(page: NextPage): void {
  useNextPage.setState({ page });
}

/** The opened page calls this once it has mounted: the cover comes down when it has drawn. */
export function uncoverNextPage(): void {
  const shown = useNextPage.getState().page;
  if (!shown) return;
  let frames = FRAMES_UNTIL_DRAWN;
  const tick = () => {
    // Another tap put its own cover up: that one takes it down.
    if (useNextPage.getState().page !== shown) return;
    frames -= 1;
    if (frames <= 0) useNextPage.setState({ page: null });
    else requestAnimationFrame(tick);
  };
  if (shown.kind === 'sheet') setTimeout(tick, SHEET_UP_MS);
  else requestAnimationFrame(tick);
}

/**
 * Right after navigating: the cover comes down even when no page mounts. A timer,
 * not frames: a page still being built holds the JS thread, and the timer with it.
 */
export function uncoverIfAlreadyOpen(): void {
  const shown = useNextPage.getState().page;
  setTimeout(() => {
    if (useNextPage.getState().page === shown) uncoverNextPage();
  }, ALREADY_OPEN_MS);
}
