'use client';

import { listConnectors } from '@kortix/sdk';
import { contract, FRESHNESS, qk } from '@kortix/sdk/react';
import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { ConnectorLogo } from '../../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../../internal/connector-logo/connector-logo-source';
import { useReducedMotion } from '../../../lib/reduced-motion';
import { cn } from '../../../lib/utils';
import { TextShimmer } from '../../../primitives/text-shimmer';

/** The apps drawn at most: one row in the narrowest panel. The rest is a count. */
const LOGOS_MAX = 7;
/** How long the lens stays on one app before it moves to the next (ms). */
const LENS_STEP_MS = 1_100;

/**
 * The wait for suggestions: the person's connected apps by their own logos,
 * and a lens that goes over them, there and back. The lens says that the Agent
 * looks, not which app it reads now: nobody knows that. Reduced motion: every
 * logo at full strength, no lens. With no app named yet, the line stands alone.
 */
export function SuggestionSearch({ projectId, apps, text }: { projectId: string; /** The names the server gave (`BotSuggestionsRequestResponse.apps`). */ apps: readonly string[]; text: string }) {
  const reduced = useReducedMotion();
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    enabled: apps.length > 0,
    ...contract(FRESHNESS.connectors),
  }).data?.connectors;
  const logos = useMemo(
    () =>
      apps.slice(0, LOGOS_MAX).map((name) => {
        const connector = connectors?.find((entry) => entry.name.trim() === name || entry.slug === name);
        return { name, source: connector ? installedConnectorLogoSource(connector) : {} };
      }),
    [apps, connectors],
  );
  const at = useLens(reduced ? 0 : logos.length);
  return (
    <div className="flex flex-col gap-3 px-4.5 pt-1 pb-3">
      {logos.length > 0 ? (
        <div className="flex items-center gap-3">
          <ul aria-label={apps.join(', ')} className="relative flex gap-2">
            {logos.map((logo, index) => (
              <li
                key={logo.name}
                title={logo.name}
                className={cn('flex transition-opacity duration-(--duration-slow) ease-out', !reduced && index !== at && 'opacity-40')}
              >
                <ConnectorLogo source={logo.source} size="md" />
              </li>
            ))}
            {reduced || logos.length < 2 ? null : (
              // One tile and one gap per step: the lens rests on the corner of the logo it is at.
              <li
                aria-hidden
                className="bg-popover text-foreground ring-border absolute -right-1.5 -bottom-1.5 left-6 flex size-5 items-center justify-center rounded-full shadow-sm ring-1 transition-transform duration-500 ease-in-out"
                style={{ transform: `translateX(calc(var(--spacing) * ${at * 10}))` }}
              >
                <MagnifyingGlassIcon weight="bold" className="size-3" />
              </li>
            )}
          </ul>
          {apps.length > LOGOS_MAX ? <span className="text-muted-foreground text-xs tabular-nums">+{apps.length - LOGOS_MAX}</span> : null}
        </div>
      ) : null}
      <p role="status" className="text-sm">
        <TextShimmer>{text}</TextShimmer>
      </p>
    </div>
  );
}

/** Which of `count` things the lens is at: 0, 1, 2, 1, 0, … */
function useLens(count: number): number {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (count < 2) return;
    const timer = setInterval(() => setStep((n) => n + 1), LENS_STEP_MS);
    return () => clearInterval(timer);
  }, [count]);
  if (count < 2) return 0;
  const turn = 2 * (count - 1);
  const place = step % turn;
  return place < count ? place : turn - place;
}
