'use client';

import { isDesktop } from '@kortix/ui/internal/lib/desktop';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

import {
  LEADFEEDER_SCRIPT_ID,
  LEADFEEDER_TRACKER_ID,
  leadfeederScriptUrl,
  leadfeederStep,
  RB2B_SCRIPT_ID,
  RB2B_SCRIPT_URL,
  visitorIdentificationMayLoad,
} from '@/lib/analytics/visitor-identification';

declare global {
  interface Window {
    /** Set by the RB2B script: cancels its pending timers, so a visit it has not sent yet is never sent. */
    _rb2bCleanup?: () => void;
    /** Set by the Leadfeeder script once it has loaded. */
    ldfdr?: { optIn?: () => void; optOut?: () => void; pageview?: () => void };
  }
}

/**
 * Whether Leadfeeder may send now: a marketing page is mounted and the gate
 * allows it. Module state, because the script that reads it on load outlives
 * the component that injected it.
 */
let leadfeederWanted = false;

function syncLeadfeeder() {
  const step = leadfeederStep({ wanted: leadfeederWanted, cookie: document.cookie });
  if (step === 'opt-out') window.ldfdr?.optOut?.();
  if (step === 'resume') {
    window.ldfdr?.optIn?.();
    window.ldfdr?.pageview?.();
  }
}

/**
 * Loads the visitor identification scripts on a marketing page, once the
 * visitor's CookieYes answer allows it (`visitorIdentificationMayLoad`):
 * RB2B (the US) and Leadfeeder (the EU; only once `LEADFEEDER_TRACKER_ID` is
 * set). `ConsentGate` mounts it, so it never runs on a signed-in page.
 *
 * One run of the RB2B script sends one page view, about 3 s after it loads.
 * A client-side route change therefore replaces its script element, as
 * RB2B's Next.js guide does. Leadfeeder loads once and counts route changes
 * by itself.
 *
 * Leaving the marketing pages unmounts it: it cancels an RB2B send the script
 * has not made yet and opts Leadfeeder out, so the URL of the next page
 * (/auth, a workspace) never reaches either vendor.
 */
export function VisitorIdentification() {
  const pathname = usePathname();
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    const decide = () =>
      setAllowed(
        visitorIdentificationMayLoad({
          hostname: window.location.hostname,
          desktop: isDesktop(),
          cookie: document.cookie,
          localOptIn: process.env.NEXT_PUBLIC_VISITOR_ID_LOCAL === 'true',
        }),
      );
    decide();
    // CookieYes (loaded by GTM) writes its cookie when the banner loads (the
    // region default) and again when the visitor answers.
    document.addEventListener('cookieyes_banner_load', decide);
    document.addEventListener('cookieyes_consent_update', decide);
    return () => {
      document.removeEventListener('cookieyes_banner_load', decide);
      document.removeEventListener('cookieyes_consent_update', decide);
    };
  }, []);

  useEffect(() => {
    if (!allowed) return;
    document.getElementById(RB2B_SCRIPT_ID)?.remove();
    const script = document.createElement('script');
    script.id = RB2B_SCRIPT_ID;
    script.async = true;
    script.src = RB2B_SCRIPT_URL;
    document.head.appendChild(script);
  }, [allowed, pathname]);

  useEffect(() => {
    if (!LEADFEEDER_TRACKER_ID) return;
    leadfeederWanted = allowed;
    if (document.getElementById(LEADFEEDER_SCRIPT_ID)) {
      syncLeadfeeder();
      return;
    }
    if (!allowed) return;
    const script = document.createElement('script');
    script.id = LEADFEEDER_SCRIPT_ID;
    script.async = true;
    script.src = leadfeederScriptUrl(LEADFEEDER_TRACKER_ID);
    script.onload = syncLeadfeeder;
    document.head.appendChild(script);
  }, [allowed]);

  useEffect(
    () => () => {
      window._rb2bCleanup?.();
      document.getElementById(RB2B_SCRIPT_ID)?.remove();
      leadfeederWanted = false;
      syncLeadfeeder();
    },
    [],
  );

  return null;
}
