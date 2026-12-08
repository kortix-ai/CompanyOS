"use client";

import { CaretDownIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";

import { useTranslations } from "../../i18n";
import { cn } from "../../lib/utils";
import { Button } from "../../primitives/button";
import { SessionDotMatrix } from "../../primitives/dot-matrix/session-dot-matrix";
import { STATUS_BG } from "../../primitives/status";

/**
 * What is waiting below the fold when the reader has scrolled up.
 *
 * - `idle`: nothing new; the button is the plain caret.
 * - `working`: the agent is still writing below. The caret becomes the
 *   session's own dot matrix, the same glyph as the transcript's busy row.
 * - `question` / `decision`: the run stopped for the person. The button
 *   opens into an amber pill that names the action, so a reader who
 *   scrolled up still sees that the agent waits on them.
 */
export type ScrollToLatestStatus = "idle" | "working" | "question" | "decision";

type ScrollToLatestButtonProps = {
  visible: boolean;
  status: ScrollToLatestStatus;
  /** Questions in the pending ask; sets the plural of the pill label. */
  questionCount?: number;
  sessionId?: string;
  onClick: () => void;
};

// One curve for the morph and the glyph swap: strong ease-out, the
// UI workhorse. Enter `duration-normal` (150ms), leave `duration-fast` (100ms).
const EASE = "ease-[cubic-bezier(0.23,1,0.32,1)]";

export function ScrollToLatestButton({
  visible,
  status,
  questionCount = 1,
  sessionId,
  onClick,
}: ScrollToLatestButtonProps) {
  const t = useTranslations("threads");
  const needsYou = status === "question" || status === "decision";
  const label =
    status === "question"
      ? t("scrollToLatestAnswer", { count: questionCount })
      : status === "decision"
        ? t("scrollToLatestReview")
        : null;
  const ariaLabel =
    label ??
    (status === "working" ? t("scrollToLatestWorking") : t("scrollToBottom"));
  // The label column collapses over `duration-normal`; keep the last words in it so the
  // text slides out with the pill instead of vanishing on the first frame.
  const [lastLabel, setLastLabel] = useState(label);
  if (label && label !== lastLabel) setLastLabel(label);
  const shownLabel = label ?? lastLabel;

  return (
    <Button
      variant="outline"
      size="icon-md"
      aria-label={ariaLabel}
      aria-hidden={!visible}
      tabIndex={visible ? undefined : -1}
      data-status={status}
      onClick={onClick}
      className={cn(
        // The outline icon button, fully round. Width follows the label.
        "hit-area-2 bg-background hover:bg-muted relative h-9 w-auto min-w-9 gap-0 rounded-full",
        "transition-[opacity,scale,border-color,padding] active:scale-[0.96] motion-reduce:scale-100 motion-reduce:transition-opacity",
        EASE,
        needsYou ? "border-kortix-orange/40 px-3" : "px-0",
        visible
          ? "duration-normal pointer-events-auto scale-100 opacity-100"
          : "duration-fast pointer-events-none scale-[0.97] opacity-0",
      )}
    >
      {/* The amber wash sits on an opaque base, so text behind the pill never shows through. */}
      <span
        aria-hidden="true"
        className={cn(
          STATUS_BG.warning,
          "pointer-events-none absolute inset-0 rounded-full transition-opacity",
          needsYou ? "duration-normal" : "duration-fast",
          EASE,
          needsYou ? "opacity-100" : "opacity-0",
        )}
      />

      {/* Glyph slot: the three glyphs share one 16px box and cross-fade, so the pill's left edge never jumps. */}
      <span
        aria-hidden="true"
        className="relative grid size-4 shrink-0 place-items-center"
      >
        <Glyph shown={visible && status === "idle"}>
          <CaretDownIcon className="size-4" />
        </Glyph>
        <Glyph shown={visible && status === "working"} lazy>
          <SessionDotMatrix sessionId={sessionId} size={14} />
        </Glyph>
        <Glyph shown={visible && needsYou} lazy className="text-kortix-orange">
          <SessionDotMatrix size={12} />
        </Glyph>
      </span>

      {/* Label: a 0fr → 1fr column, so the pill widens to exactly the text it holds. */}
      <span
        className={cn(
          "relative grid transition-[grid-template-columns,opacity] motion-reduce:transition-opacity",
          label ? "duration-normal" : "duration-fast",
          EASE,
          label ? "grid-cols-[1fr] opacity-100" : "grid-cols-[0fr] opacity-0",
        )}
      >
        <span className="overflow-hidden">
          <span className="block ps-2 text-xs font-medium whitespace-nowrap">
            {shownLabel}
          </span>
        </span>
      </span>
    </Button>
  );
}

/**
 * One glyph of the slot. A `lazy` glyph (the animated dot matrices) mounts
 * when it shows and unmounts after its fade-out (`duration-fast`, 100ms),
 * so a hidden matrix never keeps animating and the outgoing one still
 * cross-fades. A timer, not `transitionend`: a cancelled transition (a
 * hidden tab, a quick flip back) never fires that event.
 */
function Glyph({
  shown,
  lazy = false,
  className,
  children,
}: {
  shown: boolean;
  lazy?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const [mounted, setMounted] = useState(shown);
  if (shown && !mounted) setMounted(true);
  useEffect(() => {
    if (shown || !lazy) return;
    const timer = setTimeout(() => setMounted(false), 200);
    return () => clearTimeout(timer);
  }, [shown, lazy]);
  return (
    <span
      className={cn(
        "col-start-1 row-start-1 inline-flex items-center justify-center",
        "transition-[opacity,scale,filter] motion-reduce:transition-opacity",
        EASE,
        shown
          ? "duration-normal scale-100 opacity-100 blur-none"
          : "duration-fast scale-[0.85] opacity-0 blur-[2px]",
        className,
      )}
    >
      {!lazy || mounted ? children : null}
    </span>
  );
}
