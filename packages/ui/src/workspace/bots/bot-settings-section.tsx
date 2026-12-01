'use client';

import type { ReactNode } from 'react';

/** One Settings section: its heading, an optional action on the same line, then its rows. Sections are set apart by space, not rules. */
export function BotSettingsSection({
  title,
  action,
  children,
  labelId,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  /** The heading's id, for a control that names itself by it. */
  labelId?: string;
}) {
  return (
    <section className="space-y-2" aria-labelledby={labelId}>
      <div className="flex min-h-8 items-center justify-between gap-2">
        <h4 id={labelId} className="text-foreground text-sm font-medium">
          {title}
        </h4>
        {action}
      </div>
      {children}
    </section>
  );
}
