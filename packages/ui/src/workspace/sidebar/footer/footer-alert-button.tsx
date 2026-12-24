'use client';

import type { ReactNode } from 'react';

import { cn } from '../../../internal/lib/utils';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import { Popover, PopoverContent, PopoverTrigger } from '../../../primitives/popover';
import type { SidebarAlertTone } from './sidebar-alert';

/** The ghost button resets hover and open to its neutral look, so each state names its tone. */
const TONE: Record<SidebarAlertTone, string> = {
  critical: 'text-kortix-red hover:text-kortix-red bg-kortix-red/15 hover:bg-kortix-red/25 aria-expanded:bg-kortix-red/25 aria-expanded:text-kortix-red',
  warning:
    'text-kortix-orange hover:text-kortix-orange bg-kortix-orange/15 hover:bg-kortix-orange/25 aria-expanded:bg-kortix-orange/25 aria-expanded:text-kortix-orange',
  info: 'text-kortix-blue hover:text-kortix-blue bg-kortix-blue/15 hover:bg-kortix-blue/25 aria-expanded:bg-kortix-blue/25 aria-expanded:text-kortix-blue',
  neutral: 'text-muted-foreground hover:text-foreground',
};

/**
 * A workspace problem in the sidebar's bottom bar, beside the gear: the icon
 * names the thing that needs a fix, the tone says how bad it is, and a popover
 * explains it and holds the fix. It never takes a row of the sidebar.
 */
export function FooterAlertButton({
  tone,
  icon,
  label,
  open,
  onOpenChange,
  children,
}: {
  tone: SidebarAlertTone;
  icon: ReactNode;
  /** The button's hint and name, and the popover's title. */
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Hint label={label} side="top">
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="icon" aria-label={label} className={cn('shrink-0', TONE[tone])}>
            {icon}
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent side="top" align="end" aria-label={label} className="w-80">
        <p className="mb-1 text-sm font-medium">{label}</p>
        {children}
      </PopoverContent>
    </Popover>
  );
}
