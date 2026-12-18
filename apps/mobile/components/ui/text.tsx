import { cn } from '@/lib/utils/index';
import { Slot } from '@rn-primitives/slot';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { Platform, StyleSheet, Text as RNText, type Role, type StyleProp, type TextStyle } from 'react-native';

const ANDROID_TEXT_STYLE: TextStyle = { includeFontPadding: false };

const ANDROID_WEIGHT_CLASS_MAP: Record<string, string> = {
  'font-light': 'font-roobert',
  'font-medium': 'font-roobert-medium',
  'font-semibold': 'font-roobert-semibold',
  'font-bold': 'font-roobert-semibold',
  'font-extrabold': 'font-roobert-semibold',
};

const ANDROID_EXPLICIT_ROOBERT = new Set([
  'font-roobert-light',
  'font-roobert-medium',
  'font-roobert-semibold',
  'font-roobert-bold',
  'font-roobert-heavy',
]);

const ANDROID_STYLE_WEIGHT_MAP: Record<string, string> = {
  '300': 'Roobert-Regular',
  '500': 'Roobert-Medium',
  '600': 'Roobert-SemiBold',
  '700': 'Roobert-SemiBold',
  '800': 'Roobert-SemiBold',
  bold: 'Roobert-SemiBold',
};

/**
 * Android loads each Roobert weight as a distinct font family (`Roobert-Medium`,
 * `Roobert-SemiBold`, `Roobert-Bold`, …). Leaving `font-roobert` + a Tailwind
 * `font-semibold`/`font-bold` class makes Android smear synthetic `FAKE_BOLD`
 * onto `Roobert-Regular` (or double-bold a weighted face). Map bare weight
 * classes to the loaded Roobert family and drop the synthetic weight class.
 */
function resolveAndroidTextClass(classes: string): string {
  const tokens = classes.split(/\s+/);
  if (tokens.includes('font-mono')) return classes;

  let hasExplicitRoobert = false;
  let mappedFamily: string | null = null;
  for (const token of tokens) {
    if (ANDROID_EXPLICIT_ROOBERT.has(token)) {
      hasExplicitRoobert = true;
    } else if (token in ANDROID_WEIGHT_CLASS_MAP) {
      mappedFamily = ANDROID_WEIGHT_CLASS_MAP[token];
    }
  }

  if (!hasExplicitRoobert && !mappedFamily) return classes;

  const filtered = tokens.filter(
    (token) => token !== 'font-roobert' && !(token in ANDROID_WEIGHT_CLASS_MAP)
  );
  if (!hasExplicitRoobert && mappedFamily) filtered.push(mappedFamily);
  return filtered.join(' ');
}

function resolveAndroidTextStyle(style: StyleProp<TextStyle>): StyleProp<TextStyle> {
  if (!style) return ANDROID_TEXT_STYLE;
  const flat = StyleSheet?.flatten?.(style) as TextStyle | undefined;
  const weightKey = flat?.fontWeight != null ? String(flat.fontWeight) : undefined;
  const mappedFont = weightKey ? ANDROID_STYLE_WEIGHT_MAP[weightKey] : undefined;
  if (mappedFont && (!flat?.fontFamily || flat.fontFamily === 'Roobert-Regular')) {
    return [ANDROID_TEXT_STYLE, style, { fontFamily: mappedFont, fontWeight: undefined }];
  }
  return [ANDROID_TEXT_STYLE, style];
}

const textVariants = cva(
  cn(
    'font-roobert text-foreground text-base',
    Platform.select({
      web: 'select-text',
    })
  ),
  {
    variants: {
      variant: {
        default: '',
        h1: cn(
          'text-center text-4xl font-semibold tracking-tight',
          Platform.select({ web: 'scroll-m-20 text-balance' })
        ),
        h2: cn(
          'border-border border-b pb-2 text-3xl font-semibold tracking-tight',
          Platform.select({ web: 'scroll-m-20 first:mt-0' })
        ),
        h3: cn('text-2xl font-semibold tracking-tight', Platform.select({ web: 'scroll-m-20' })),
        h4: cn('text-xl font-semibold tracking-tight', Platform.select({ web: 'scroll-m-20' })),
        p: 'mt-3 leading-7 sm:mt-6',
        blockquote: 'mt-4 border-l-2 pl-3 italic sm:mt-6 sm:pl-6',
        code: cn(
          'bg-muted relative rounded px-[0.3rem] py-[0.2rem] font-mono text-sm font-semibold'
        ),
        lead: 'text-muted-foreground text-xl',
        large: 'text-[17px] leading-[22px] font-semibold tracking-[-0.25px]',
        small: 'text-sm font-medium leading-none',
        muted: 'text-muted-foreground text-sm',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
);

type TextVariantProps = VariantProps<typeof textVariants>;

type TextVariant = NonNullable<TextVariantProps['variant']>;

const ROLE: Partial<Record<TextVariant, Role>> = {
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  blockquote: Platform.select({ web: 'blockquote' as Role }),
  code: Platform.select({ web: 'code' as Role }),
};

const ARIA_LEVEL: Partial<Record<TextVariant, string>> = {
  h1: '1',
  h2: '2',
  h3: '3',
  h4: '4',
};

const TextClassContext = React.createContext<string | undefined>(undefined);

function Text({
  className,
  style,
  asChild = false,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof RNText> &
  React.RefAttributes<typeof RNText> &
  TextVariantProps & {
    asChild?: boolean;
  }) {
  const textClass = React.useContext(TextClassContext);
  const Component = asChild ? Slot : RNText;
  const mergedClass = cn(textVariants({ variant }), textClass, className);
  const finalClass = Platform.OS === 'android' ? resolveAndroidTextClass(mergedClass) : mergedClass;
  const finalStyle = Platform.OS === 'android' ? resolveAndroidTextStyle(style) : style;
  return (
    <Component
      className={finalClass}
      style={finalStyle}
      role={variant ? ROLE[variant] : undefined}
      aria-level={variant ? ARIA_LEVEL[variant] : undefined}
      {...props}
    />
  );
}

export { Text, TextClassContext };
