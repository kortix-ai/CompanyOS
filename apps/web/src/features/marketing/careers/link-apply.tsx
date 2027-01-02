'use client';

import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { safeHttpUrl } from '@kortix/shared';
import { Button } from '@kortix/ui/button';
import { Input } from '@kortix/ui/input';
import { Label } from '@kortix/ui/label';
import Loading from '@kortix/ui/loading';
import { useRef, useState, useTransition, type ReactNode } from 'react';
import { WORK_LINK_ID } from './careers-page';
import { SAMPLE_LINKS, summarizeSample, type WorkSummary } from './link-apply-sample';

const ERRORS = {
  invalid: 'Enter a full public link that starts with https://.',
  unavailable:
    'Could not prepare a summary. Nothing was sent, and your link is still here. A missing summary never counts against you.',
} as const;

/** Syntax only: an https address on a dotted host, with no sign-in details in it. */
export function publicWorkLink(value: string): string | null {
  const href = safeHttpUrl(value);
  if (!href) return null;
  const url = new URL(href);
  return url.protocol === 'https:' && url.hostname.includes('.') && !url.username && !url.password
    ? href
    : null;
}

const focusOnMount = (element: HTMLElement | null) => element?.focus();

/**
 * One link instead of the application form. Local review only: `/careers`
 * mounts it behind its gate, and it answers from `link-apply-sample.ts`. It
 * sends, opens and stores nothing. The field has no `name`, so a submit before
 * hydration cannot put the link in the address bar either.
 */
export function LinkApply(): ReactNode {
  const [link, setLink] = useState('');
  const [error, setError] = useState<keyof typeof ERRORS | null>(null);
  const [summary, setSummary] = useState<WorkSummary | null>(null);
  const [pending, startTransition] = useTransition();
  const input = useRef<HTMLInputElement>(null);

  const edit = (value: string) => {
    setLink(value);
    setError(null);
    setSummary(null);
  };

  const submit = () => {
    const href = publicWorkLink(link);
    setSummary(null);
    setError(href ? null : 'invalid');
    if (!href) return input.current?.focus();
    startTransition(async () => {
      try {
        setSummary(await summarizeSample(href));
      } catch {
        setError('unavailable');
        input.current?.focus();
      }
    });
  };

  return (
    <div className="flex w-full max-w-2xl flex-col gap-6">
      <form
        noValidate
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Label htmlFor={WORK_LINK_ID}>Link to your work</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            ref={input}
            id={WORK_LINK_ID}
            type="url"
            size="lg"
            value={link}
            onChange={(event) => edit(event.target.value)}
            readOnly={pending}
            placeholder="https://"
            autoComplete="off"
            aria-invalid={error === 'invalid'}
            aria-describedby={error ? 'work-link-error' : 'work-link-help'}
          />
          <MarketingButton
            type="submit"
            size="md"
            className="hit-area-y-1"
            disabled={pending || !link.trim()}
          >
            {pending ? (
              <>
                <Loading className="size-4 shrink-0" />
                Preparing summary…
              </>
            ) : error === 'unavailable' ? (
              'Try again'
            ) : (
              'Apply'
            )}
          </MarketingButton>
        </div>
        {error ? (
          <p id="work-link-error" role="alert" className="text-destructive text-sm">
            {ERRORS[error]}
          </p>
        ) : (
          <p id="work-link-help" className="text-muted-foreground text-sm">
            One public link: a repository, a product, a portfolio, or a post.
          </p>
        )}
        <p role="status" className="sr-only">
          {pending ? 'Preparing summary…' : ''}
        </p>
      </form>

      <div className="flex flex-col gap-2">
        <p className="text-muted-foreground text-sm text-pretty">
          Local preview with synthetic content. It opens, sends, and stores nothing. Only these
          sample links have a summary.
        </p>
        <div className="flex flex-wrap gap-2">
          {SAMPLE_LINKS.map(({ label, href }) => (
            <Button
              key={href}
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => {
                edit(href);
                input.current?.focus();
              }}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      {summary ? (
        <section aria-labelledby="work-summary" className="border-border rounded-lg border">
          <div className="flex flex-col gap-1 p-6">
            <p className="text-muted-foreground text-sm">Example summary for the hiring team</p>
            <h2
              id="work-summary"
              ref={focusOnMount}
              tabIndex={-1}
              className="text-xl font-medium tracking-tight outline-none"
            >
              {summary.title}
            </h2>
            <p className="text-muted-foreground font-mono text-sm break-all">{summary.link}</p>
          </div>
          <ul className="divide-border divide-y border-y">
            {summary.facts.map((fact) => (
              <li key={fact.source} className="flex flex-col gap-1 px-6 py-4">
                <span className="text-base text-pretty">{fact.text}</span>
                <span className="text-muted-foreground text-sm">From {fact.source}</span>
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground p-6 text-sm text-pretty">
            No application was sent. A summary lists facts from the link, with no score or ranking.
            A person would read the work and decide.
          </p>
        </section>
      ) : null}
    </div>
  );
}
