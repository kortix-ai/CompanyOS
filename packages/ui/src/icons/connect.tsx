'use client';

import type { IconProps } from '@phosphor-icons/react';
import { forwardRef } from 'react';

import { cn } from '../lib/utils';

/**
 * The connect glyph: four filled circles, two of them joined by a line. The
 * Connect row of Settings. `size-4` unless the caller sizes it. Takes
 * Phosphor's props, so it drops into any `Icon` slot; `weight` and `mirrored`
 * do nothing here.
 */
export const ConnectIcon = forwardRef<SVGSVGElement, IconProps>(function ConnectIcon(
  { size, color = 'currentColor', weight: _weight, mirrored: _mirrored, alt, children, className, ...props },
  ref,
) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size ?? 20}
      height={size ?? 20}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(size === undefined && 'size-4', className)}
      {...props}
    >
      {alt ? <title>{alt}</title> : null}
      {children}
      <path
        d="M11 17.5C11 19.9853 8.9853 22 6.5 22C4.0147 22 2 19.9853 2 17.5C2 15.0147 4.0147 13 6.5 13C8.9853 13 11 15.0147 11 17.5ZM22 6.5C22 8.9853 19.9853 11 17.5 11C15.0147 11 13 8.9853 13 6.5C13 4.0147 15.0147 2 17.5 2C19.9853 2 22 4.0147 22 6.5ZM10 5.5C10 7.9853 7.9853 10 5.5 10C3.0147 10 1 7.9853 1 5.5C1 3.0147 3.0147 1 5.5 1C7.9853 1 10 3.0147 10 5.5ZM23 18.5C23 20.9853 20.9853 23 18.5 23C16.0147 23 14 20.9853 14 18.5C14 16.0147 16.0147 14 18.5 14C20.9853 14 23 16.0147 23 18.5Z"
        fill={color}
        fillRule="evenodd"
        clipRule="evenodd"
        stroke="none"
      />
      <path d="M8.9749 15.0251L15.0251 8.9749" fill="none" />
    </svg>
  );
});
