"use client";

import { useEffect, useId, useRef } from "react";

import { useTranslations } from "../../i18n";
import { StepNav } from "../../internal/auth/auth-primitives";
import { cn } from "../../internal/lib/utils";
import { Button } from "../../primitives/button";
import { Dialog, DialogPopup, DialogPortal } from "../../primitives/dialog";
import { KortixLogo } from "../../primitives/kortix-logo";

/**
 * The screen every setup question is asked on: the logo and the step bar on
 * top, one title and its answers in the middle. A full-screen modal over the
 * whole app: setup is the one thing to do, so nothing else (sidebar, composer)
 * competes with it. It closes only by finishing; Escape and outside clicks do
 * nothing. `onSignOut` adds the one other way out, for a setup that ends on a
 * checkout; without it, `action` (the wizard's Skip setup) takes that corner.
 * The workspace wizard and the question before it (apps/web
 * `signup-questions.tsx`) share it, so the two read as one flow.
 */
export function OnboardingFrame({
  step,
  title,
  description,
  progress,
  wide = false,
  onSignOut,
  action,
  children,
  "data-testid": testId,
}: {
  /** The step on screen. A change moves focus to the new title. */
  step: string;
  title: string;
  description?: string | null;
  progress: {
    /** The step on screen, from 0. */
    current: number;
    total: number;
    onSelect: (index: number) => void;
    /** The first steps a person cannot return to: they were asked before this screen. */
    locked?: number;
    disabled?: boolean;
  };
  /** Room for a grid of three columns. */
  wide?: boolean;
  onSignOut?: () => void;
  /** The header's right corner, when there is no `onSignOut`. */
  action?: React.ReactNode;
  children: React.ReactNode;
  "data-testid"?: string;
}) {
  const t = useTranslations("workspaceOnboarding");
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Not on first paint: the page just loaded.
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    headingRef.current?.focus();
  }, [step]);
  const stepName = (index: number) => t("progress", { current: index + 1, total: progress.total });

  return (
    <Dialog open modal>
      <DialogPortal>
        <DialogPopup
          aria-labelledby={headingId}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="bg-background fixed inset-0 z-50 flex flex-col overflow-y-auto outline-none"
          data-testid={testId}
        >
          {/* On desktop the header drops below the window controls (the macOS
              lights, the Windows caption buttons), so its right corner is never
              under Close. Nothing on the web. */}
          <div className="kx-titlebar-spacer" aria-hidden />
          <header className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center px-5">
            <KortixLogo size={20} variant="icon" className="text-foreground" />
            <StepNav
              className="w-40 sm:w-56"
              current={progress.current}
              total={progress.total}
              label={stepName(progress.current)}
              stepLabel={stepName}
              onSelect={progress.onSelect}
              locked={progress.locked}
              disabled={progress.disabled}
            />
            {onSignOut ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground justify-self-end"
                onClick={onSignOut}
              >
                {t("signOut")}
              </Button>
            ) : action ? (
              <div className="flex justify-end">{action}</div>
            ) : null}
          </header>
          {/* The step sits in the middle of the screen; a long step scrolls
              the whole modal instead of pushing the header off. */}
          <main className="flex flex-1 flex-col items-center justify-center px-6 pt-6 pb-20">
            <div className={cn("flex w-full flex-col", wide ? "max-w-xl" : "max-w-md")}>
              <h1
                id={headingId}
                ref={headingRef}
                tabIndex={-1}
                className="text-foreground text-center text-2xl font-medium tracking-tight text-balance outline-none"
              >
                {title}
              </h1>
              {description ? (
                <p className="text-muted-foreground mt-2 text-center text-sm text-pretty">{description}</p>
              ) : null}
              <div className="mt-8">{children}</div>
            </div>
          </main>
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}

/**
 * A step's actions, stacked: the one forward action full width, a quiet
 * secondary (Skip) under it. Back lives in the step navigation above the
 * heading, never here.
 */
export function StepActions({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("mt-8 flex flex-col items-center gap-2", className)}>{children}</div>;
}

/** The quiet way past an optional step, or past the whole setup. */
export function SkipButton({
  onClick,
  disabled = false,
  label,
}: {
  onClick: () => void;
  disabled?: boolean;
  label?: string;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <Button
      type="button"
      variant="link"
      className="text-muted-foreground hover:text-foreground hit-area-2 no-underline hover:no-underline"
      disabled={disabled}
      onClick={onClick}
    >
      {label ?? t("skip")}
    </Button>
  );
}
