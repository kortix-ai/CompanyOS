'use client';

import Cal, { getCalApi } from '@calcom/embed-react';
import { useEffect, useState } from 'react';

import { track } from '@/lib/track';

import {
  subscribeBookingSuccess,
  subscribeCalendarLoad,
  WORKING_SESSION_BOOKING_URL,
} from './demo-booking';

const NAMESPACE = 'working-session-page';
const CAL_LINK = new URL(WORKING_SESSION_BOOKING_URL).pathname.slice(1);
const IFRAME_ID = 'working-session-cal';

export function WorkingSessionCalendar({
  title,
  loading,
  unavailable,
}: {
  title: string;
  loading: string;
  unavailable: string;
}) {
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading');

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    const timer = window.setTimeout(() => setState('unavailable'), 15_000);
    void getCalApi({ namespace: NAMESPACE })
      .then((cal) => {
        if (cancelled) return;
        const stopLoad = subscribeCalendarLoad(cal, (next) => {
          window.clearTimeout(timer);
          if (next === 'ready') document.getElementById(IFRAME_ID)?.setAttribute('title', title);
          setState(next);
        });
        const stopBooking = subscribeBookingSuccess(cal, () => {
          track('demo_booked', { source: 'working-session', location: window.location.pathname });
        });
        unsubscribe = () => {
          stopLoad();
          stopBooking();
        };
        cal('ui', { hideEventTypeDetails: true });
      })
      .catch(() => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setState('unavailable');
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [title]);

  return (
    // Reserve the first mobile viewport and the complete desktop booker while the embed loads.
    <div className="relative min-h-[min(42rem,100svh)] min-w-0 xl:min-h-[36rem]">
      {state !== 'ready' && (
        <p
          role="status"
          className="text-muted-foreground absolute inset-x-0 top-6 px-2 text-sm sm:px-0"
        >
          {state === 'loading' ? loading : unavailable}
        </p>
      )}
      <Cal
        namespace={NAMESPACE}
        calLink={CAL_LINK}
        className="w-full"
        config={{ layout: 'month_view', theme: 'auto', iframeAttrs: { id: IFRAME_ID } }}
      />
    </div>
  );
}
