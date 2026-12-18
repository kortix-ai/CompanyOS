import type { IconProps, IconWeight } from 'phosphor-react-native';
import * as React from 'react';
import type { ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';

import { DEFAULT_ICON_WEIGHT } from './icon-config';
import { ICON_PATHS, type IconGlyphName, type IconPathData } from './paths.generated';

/** Props every app icon accepts. `weight` exists only as the solid-intent override. */
export type AppIconProps = Omit<IconProps, 'weight'> & { weight?: 'fill' };

/** An icon component from `@/lib/icons` — use it wherever an icon is passed as a value. */
export type AppIcon = React.ComponentType<AppIconProps>;

const MIRROR_STYLE: ViewStyle = { transform: [{ scaleX: -1 }] };

function resolvePathData(glyph: IconGlyphName, weight: IconWeight): IconPathData | undefined {
  const data = ICON_PATHS[weight]?.[glyph];
  if (data !== undefined) return data;
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.warn(
      `[icons] Missing baked "${weight}" path for "${glyph}". Add "${glyph}" to STATIC_FILL_ICONS in scripts/bake-icons.ts and run \`bun scripts/bake-icons.ts\`.`,
    );
  }
  return ICON_PATHS[DEFAULT_ICON_WEIGHT]?.[glyph] ?? ICON_PATHS.regular?.[glyph];
}

function renderBakedIcon(glyph: IconGlyphName, resolvedWeight: IconWeight, props: AppIconProps) {
  const {
    size = 24,
    color = '#000',
    mirrored = false,
    style,
    testID,
    title,
    titleId,
    weight: _weight,
    duotoneColor: _duotoneColor,
    duotoneOpacity: _duotoneOpacity,
    ...rest
  } = props;

  const data = resolvePathData(glyph, resolvedWeight);
  if (!data) return null;

  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 256 256"
      fill={color}
      color={color}
      style={mirrored ? [style, MIRROR_STYLE] : style}
      testID={testID}
      title={title}
      aria-labelledby={titleId}
      {...(rest as object)}>
      {typeof data === 'string' ? (
        <Path d={data} fill={color} />
      ) : (
        data.map((d, index) => <Path key={index} d={d} fill={color} />)
      )}
    </Svg>
  );
}

/**
 * Binds `DEFAULT_ICON_WEIGHT` onto a baked Phosphor glyph from `paths.generated.ts`.
 * Call sites may pass `weight="fill"` for a solid glyph; every other weight is
 * disallowed by `icon-imports.test.ts`.
 */
export function withAppWeight(glyph: IconGlyphName, name: string): AppIcon {
  const Bound = React.memo(function AppIcon(props: AppIconProps) {
    return renderBakedIcon(glyph, props.weight ?? DEFAULT_ICON_WEIGHT, props);
  });
  Bound.displayName = name;
  return Bound;
}

/**
 * Binds one fixed weight onto a baked Phosphor glyph, for the rare registry entry
 * whose web counterpart pins a weight (web `PencilSimpleIcon weight="regular"`
 * on the message edit button). Call sites still never pass `weight`.
 */
export function withFixedWeight(glyph: IconGlyphName, weight: IconWeight, name: string): AppIcon {
  const Bound = React.memo(function AppIcon(props: AppIconProps) {
    return renderBakedIcon(glyph, weight, props);
  });
  Bound.displayName = name;
  return Bound;
}
