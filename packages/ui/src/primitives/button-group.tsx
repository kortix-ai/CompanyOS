// This file must import the `react` module namespace rather than rely on the
// ambient UMD `React` global. Two `@types/react` copies are in this program
// (19.2.18 for apps/web, 19.1.17 pulled in by `next` and `@sentry/react`), and
// the UMD global binds to 19.1.17 — which still types `DOMAttributes.onChange`
// as `FormEventHandler<T>` instead of 19.2.18's `ChangeEventHandler<T>`. That
// version skew, not any real prop incompatibility, made the props bag below
// fail to type-check. The explicit import pins every `React.*` type here to the
// same copy the JSX checker uses.
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';

import { Separator } from './separator';
import { cn } from '../lib/utils';

// `split` (default): members sit 1px apart; the corners that face a neighbour
// shrink to `--radius - 6px` (4px). `attached`: one control, no gap, square
// inner corners, and a hairline in the members' own text color between them.
// Outer corners keep the member's own radius in both.
const buttonGroupVariants = cva(
  "flex w-fit items-stretch has-[>[data-slot=button-group]]:gap-2 [&>*]:focus-visible:relative [&>*]:focus-visible:z-10 has-[select[aria-hidden=true]:last-child]:[&>[data-slot=select-trigger]:last-of-type]:rounded-r-md [&>[data-slot=select-trigger]:not([class*='w-'])]:w-fit [&>input]:flex-1",
  {
    variants: {
      type: {
        split: 'gap-px',
        attached: 'gap-0',
      },
      orientation: {
        horizontal:
          '[&>*:not(:first-child)]:rounded-l-[calc(var(--radius)-6px)] [&>*:not(:last-child)]:rounded-r-[calc(var(--radius)-6px)]',
        vertical:
          'flex-col [&>*:not(:first-child)]:rounded-t-[calc(var(--radius)-6px)] [&>*:not(:last-child)]:rounded-b-[calc(var(--radius)-6px)]',
      },
    },
    compoundVariants: [
      { type: 'attached', orientation: 'horizontal', className: '[&>*:not(:first-child)]:rounded-l-none [&>*:not(:last-child)]:rounded-r-none [&>*:not(:first-child)]:border-l [&>*:not(:first-child)]:border-l-current/25' },
      { type: 'attached', orientation: 'vertical', className: '[&>*:not(:first-child)]:rounded-t-none [&>*:not(:last-child)]:rounded-b-none [&>*:not(:first-child)]:border-t [&>*:not(:first-child)]:border-t-current/25' },
    ],
    defaultVariants: {
      type: 'split',
      orientation: 'horizontal',
    },
  },
);

function ButtonGroup({
  className,
  orientation,
  type,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof buttonGroupVariants>) {
  return (
    <div
      role="group"
      data-slot="button-group"
      data-orientation={orientation}
      data-type={type ?? 'split'}
      className={cn(buttonGroupVariants({ type, orientation }), className)}
      {...props}
    />
  );
}

function ButtonGroupSeparator({
  className,
  orientation = 'vertical',
  ...props
}: React.ComponentProps<typeof Separator>) {
  return (
    <Separator
      data-slot="button-group-separator"
      orientation={orientation}
      className={cn(
        'bg-input relative m-0! self-stretch data-[orientation=vertical]:h-auto',
        className,
      )}
      {...props}
    />
  );
}

export { ButtonGroup, ButtonGroupSeparator };
