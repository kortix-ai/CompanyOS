/**
 * ModelPickerSheet — the agent and model sheet behind the composer's model
 * pill, on the project home and in a thread.
 *
 * One sheet, two tabs (Jay, 2026-09-23), full screen so the tab bar shows:
 * an Agent · Model tab bar pinned at the bottom (`PickerSheet tabs`). It
 * opens on Model. Picking an agent applies it and moves to Model, the way
 * picking an account moves to Projects. The header's agent pill is gone.
 * The Agent tab's `+` (title row, far right) closes the sheet and starts a
 * new session on the shared "configure a new agent" prompt
 * (`newConfigPrompt('agent')`) — web's Agents page "New" does the same.
 * With fewer than two selectable agents (`isSelectableAgent`) and no `+` there is
 * nothing to do on the Agent tab: no tab bar, the sheet is the model list
 * alone. With a `+`, the tab shows even for one agent — a new one is made there.
 *
 * Model tab: a `PickerSheet` of models (grouped by provider when the options
 * carry one). Choosing a model applies and the sheet stays open. `thinking`
 * adds one stepped slider above the list for the active model's thinking
 * levels: Default, then each level. A level applies on release and the sheet
 * stays open.
 * `autoContinue` adds one row under Thinking in a thread: AutoContinue is a
 * per-run autonomy setting, so it lives beside Thinking, not in the `+` sheet.
 */
import * as React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Reanimated, {
  Easing,
  FadeInDown,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';

import type { SheetRef } from '@/components/kortix/sheet';
import { useControlFill } from '@/components/kortix/surface-context';
import type { FloatingTabItem } from '@/components/navigation/FloatingTabBar';
import { PickerSheet, type PickerRowOption } from '@/components/session/PickerSheet';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils/utils';
import { useAccentTint } from '@/lib/ui/accent-tint';
import { ThinkingSparkles } from '@/components/session/ThinkingSparkles';
import { isSelectableAgent } from '@kortix/sdk';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CubeIcon, InfinityIcon, PlusIcon, RobotIcon } from '@/lib/icons';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import type { Agent } from '@/lib/session/runtime-data';
import {
  agentDisplayName,
  nearestStop,
  stopOffset,
  variantDisplayName,
  type PickerOption,
} from '@/lib/session/composer-config';

/** React key of the "no level" (`null`) stop. */
const DEFAULT_LEVEL = '__default__';

/** Agent left, Model right — the switcher's order (Account, Projects). */
const TABS: FloatingTabItem[] = [
  { key: 'agent', label: 'Agent', icon: <Icon as={RobotIcon} size={19} className="text-foreground" /> },
  { key: 'model', label: 'Model', icon: <Icon as={CubeIcon} size={19} className="text-foreground" /> },
];
const AGENT_TAB = 0;
const MODEL_TAB = 1;

interface ModelThinking {
  /** The active model's levels. Empty hides the control. */
  levels: string[];
  selected: string | null;
  onSelect: (level: string | null) => void;
}

interface AgentChoice {
  /** The roster (`@kortix/sdk`); the tab lists its `isSelectableAgent` agents. */
  agents: Agent[];
  /** The agent the next message runs on; its row carries the check. */
  activeName: string | null;
  onSelect: (name: string) => void;
  /** The `+`: start a new session that creates an agent. Omit to hide it. */
  onCreate?: () => void;
}

interface ModelAutoContinue {
  /** The current mode's name, or "Off". */
  value: string;
  /** Opens the AutoContinue sheet. */
  onPress: () => void;
}

interface ModelPickerSheetProps {
  options: PickerOption[];
  /** The model a send would use now; its row carries the check. */
  activeKey: string | null;
  onSelect: (key: string) => void;
  thinking?: ModelThinking;
  /** "Connect provider" in the empty state: the project offers no model. */
  onConnect?: () => void;
  /** The Agent tab: the project config's agents (`projectConfigAgentsToRuntimeAgents`). */
  agent?: AgentChoice;
  /** The thread's AutoContinue row, under Thinking. */
  autoContinue?: ModelAutoContinue;
}

/** Memoized: the composer around it re-renders on every keystroke and passes stable props. */
export const ModelPickerSheet = React.memo(React.forwardRef<SheetRef, ModelPickerSheetProps>(
  ({ options, activeKey, onSelect, thinking, onConnect, agent, autoContinue }, ref) => {
    const pickerRef = React.useRef<SheetRef>(null);
    const [tab, setTab] = React.useState(MODEL_TAB);

    const agentOptions = React.useMemo<PickerRowOption[]>(
      () =>
        (agent?.agents ?? [])
          .filter(isSelectableAgent)
          .map((a) => ({
            key: a.name,
            label: agentDisplayName(a.name, a.title),
            ...(a.description ? { description: a.description } : null),
          })),
      [agent?.agents],
    );
    const hasAgentTab = !!agent && (agentOptions.length >= 2 || !!agent.onCreate);
    const onAgentTab = hasAgentTab && tab === AGENT_TAB;

    // Every open starts on Model: the pill the user tapped names the model.
    React.useImperativeHandle(ref, () => ({
      open: () => {
        setTab(MODEL_TAB);
        pickerRef.current?.open();
      },
      close: () => pickerRef.current?.close(),
    }));

    const tabs = React.useMemo(
      () => (hasAgentTab ? { items: TABS, activeIndex: tab, onSelect: setTab } : undefined),
      [hasAgentTab, tab],
    );

    const onAgent = onAgentTab && !!agent;
    const pickerProps = onAgent
      ? {
          title: 'Agent',
          options: agentOptions,
          activeKey: agent?.activeName,
          searchLabel: 'Search agents',
          emptyLabel: 'No matching agents',
          // Web's copy (model-selector.tsx, the truly-empty state) is the
          // Model tab's alone.
          empty: undefined as { title: string; actionLabel: string; onAction: () => void } | undefined,
        }
      : {
          title: 'Model',
          options,
          activeKey,
          searchLabel: 'Search models',
          emptyLabel: 'No matching models',
          empty: onConnect
            ? { title: 'No models available', actionLabel: 'Connect provider', onAction: onConnect }
            : undefined,
        };

    return (
      <PickerSheet
        ref={pickerRef}
        {...pickerProps}
        onSelect={
          onAgent
            ? (name) => {
                // An agent is picked on the way to a model: go straight there.
                agent?.onSelect(name);
                setTab(MODEL_TAB);
              }
            : onSelect
        }
        // Stays open after a pick (Jay, 2026-09-21): the check moves, the
        // Thinking slider switches to the new model's levels, and the user
        // closes the sheet with a swipe or a tap outside when done.
        closeOnSelect={false}
        tabs={tabs}
        titleTrailing={
          onAgent && agent?.onCreate ? (
            <Button
              variant="ghost"
              size="icon"
              className="rounded-full"
              onPress={() => {
                haptics.tap();
                pickerRef.current?.close();
                agent.onCreate?.();
              }}
              accessibilityLabel="New agent"
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <Icon as={PlusIcon} size={20} className="text-foreground" />
            </Button>
          ) : undefined
        }>
        {!onAgent ? (
          <>
            {thinking && thinking.levels.length > 0 ? <ThinkingControl {...thinking} /> : null}
            {autoContinue ? (
              <SettingsGroup>
                <SettingsRow
                  icon={InfinityIcon}
                  label="AutoContinue"
                  value={autoContinue.value}
                  onPress={autoContinue.onPress}
                />
              </SettingsGroup>
            ) : null}
          </>
        ) : null}
      </PickerSheet>
    );
  },
));
ModelPickerSheet.displayName = 'ModelPickerSheet';

/** A 44pt touch row around a 30pt track; the thumb is as tall as the track. */
const HIT_HEIGHT = 48;
const TRACK_HEIGHT = 40;
const THUMB_SIZE = TRACK_HEIGHT;
const DOT_SIZE = 5;
/** Release and tap: a spring keeps the drag's velocity. No bounce: this is chrome. */
const SNAP_SPRING = { duration: 300, dampingRatio: 1 };
/** Colour changes between tiers. */
const TIER_EASE = { duration: 220, easing: Easing.out(Easing.cubic) };
/** The level name slides up into place as the thumb crosses a stop. */
const LABEL_IN = FadeInDown.duration(200).easing(Easing.out(Easing.cubic)).withInitialValues({ transform: [{ translateY: 6 }] });
/** The white thumb lifts off the track, like a system slider knob. */
const THUMB_SHADOW = '0px 1px 2px rgba(0, 0, 0, 0.16), 0px 3px 10px rgba(0, 0, 0, 0.12)';

/**
 * Colour tiers. Default to high wear the accent and stay still. Xhigh has its
 * own colour. Max has another colour and the only motion: `ThinkingSparkles`.
 */
type ThinkingTier = 0 | 1 | 2;
const XHIGH_FILL = '#7C5CFA';
const MAX_FROM = '#7C5CFA';
const MAX_TO = '#E5489C';
function tierOf(level: string | null): ThinkingTier {
  const name = (level ?? '').toLowerCase().replace(/[\s_-]/g, '');
  if (name === 'max' || name === 'ultra') return 2;
  if (name === 'xhigh' || name === 'extrahigh') return 1;
  return 0;
}

/**
 * A stepped slider: Default, then each level, left to right. The thumb follows
 * the finger 1:1, the header names the stop under it, and a release snaps to
 * the nearest stop and applies it. A tap on the track jumps there. The fill
 * runs from the left edge to the thumb. Reduced motion: the thumb snaps with
 * no spring and the max sparkles stand still. Vertical drags fail the pan,
 * so the sheet still scrolls and closes.
 */
function ThinkingControl({ levels, selected, onSelect }: ModelThinking) {
  const stops = React.useMemo<(string | null)[]>(() => [null, ...levels], [levels]);
  const count = stops.length;
  const selectedIndex = Math.max(0, stops.indexOf(selected));
  const reducedMotion = useReducedMotion();

  const [trackWidth, setTrackWidth] = React.useState(0);
  const travel = Math.max(0, trackWidth - THUMB_SIZE);
  // The stop under the thumb while dragging; the header reads it.
  const [liveIndex, setLiveIndex] = React.useState(selectedIndex);

  const offset = useSharedValue(0);
  const dragStart = useSharedValue(0);
  const hoverIndex = useSharedValue(selectedIndex);

  // Follow the applied level: first layout, a new model, a pick made elsewhere.
  // A change with the track already laid out eases there; the first layout snaps.
  const laidOutTravel = React.useRef(0);
  React.useEffect(() => {
    setLiveIndex(selectedIndex);
    hoverIndex.value = selectedIndex;
    const target = stopOffset(selectedIndex, travel, count);
    const animate = !reducedMotion && laidOutTravel.current === travel && travel > 0;
    offset.value = animate ? withTiming(target, TIER_EASE) : target;
    laidOutTravel.current = travel;
  }, [selectedIndex, travel, count, offset, hoverIndex, reducedMotion]);

  // The tier under the thumb (0 accent, 1 xhigh, 2 max); colours ease between tiers.
  const accent = useAccentTint();
  const liveTier = tierOf(stops[liveIndex] ?? null);
  const tier = useSharedValue<number>(liveTier);
  React.useEffect(() => {
    tier.value = reducedMotion ? liveTier : withTiming(liveTier, TIER_EASE);
  }, [liveTier, reducedMotion, tier]);
  const accentFill = accent.ctaFill;
  const fillColorStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(tier.value, [0, 1, 2], [accentFill, XHIGH_FILL, MAX_FROM]),
  }));
  const sparkleStyle = useAnimatedStyle(() => ({ opacity: Math.max(0, tier.value - 1) }));
  const labelColor = liveTier === 2 ? MAX_TO : liveTier === 1 ? XHIGH_FILL : undefined;

  const hover = React.useCallback((index: number) => {
    haptics.selection();
    setLiveIndex(index);
  }, []);
  const commit = React.useCallback(
    (index: number) => {
      if (index !== selectedIndex) onSelect(stops[index] ?? null);
    },
    [selectedIndex, onSelect, stops],
  );

  const gesture = React.useMemo(() => {
    const settle = (index: number, velocity: number) => {
      'worklet';
      const target = stopOffset(index, travel, count);
      offset.value = reducedMotion ? target : withSpring(target, { ...SNAP_SPRING, velocity });
      if (index !== hoverIndex.value) {
        hoverIndex.value = index;
        scheduleOnRN(hover, index);
      }
      scheduleOnRN(commit, index);
    };
    const pan = Gesture.Pan()
      .activeOffsetX([-6, 6])
      .failOffsetY([-12, 12])
      .onStart(() => {
        dragStart.value = offset.value;
      })
      .onUpdate((e) => {
        offset.value = Math.min(travel, Math.max(0, dragStart.value + e.translationX));
        const index = nearestStop(offset.value, travel, count);
        if (index !== hoverIndex.value) {
          hoverIndex.value = index;
          scheduleOnRN(hover, index);
        }
      })
      .onEnd((e) => settle(nearestStop(offset.value, travel, count), e.velocityX));
    const tap = Gesture.Tap().onEnd((e) => settle(nearestStop(e.x - THUMB_SIZE / 2, travel, count), 0));
    return Gesture.Exclusive(pan, tap);
  }, [travel, count, reducedMotion, offset, dragStart, hoverIndex, hover, commit]);

  // `bg-secondary`, or the glass fill on the iOS 26 sheet (no grey patch on the glass).
  const trackFill = useControlFill();
  const thumbStyle = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  // The fill ends at the thumb's right edge: at Default the thumb covers all of it.
  const fillWidthStyle = useAnimatedStyle(() => ({ width: offset.value + THUMB_SIZE }));

  const step = (delta: number) => {
    const index = Math.min(count - 1, Math.max(0, selectedIndex + delta));
    if (index !== selectedIndex) {
      haptics.selection();
      onSelect(stops[index] ?? null);
    }
  };

  return (
    <View>
      <View className="mb-2 flex-row items-baseline justify-between px-2">
        <Text variant="muted">Thinking</Text>
        <Reanimated.View key={stops[liveIndex] ?? DEFAULT_LEVEL} entering={reducedMotion ? undefined : LABEL_IN}>
          <Text variant="small" style={labelColor ? { color: labelColor } : undefined}>
            {variantDisplayName(stops[liveIndex] ?? null)}
          </Text>
        </Reanimated.View>
      </View>
      <GestureDetector gesture={gesture}>
        <View
          onLayout={(e) => setTrackWidth(e.nativeEvent.layout.width)}
          className="justify-center"
          style={{ height: HIT_HEIGHT }}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel="Thinking"
          accessibilityValue={{ text: variantDisplayName(selected) }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e) => step(e.nativeEvent.actionName === 'increment' ? 1 : -1)}>
          <View
            pointerEvents="none"
            className={cn('overflow-hidden rounded-full', trackFill)}
            style={{ height: TRACK_HEIGHT }}>
            <Reanimated.View
              className="absolute inset-y-0 left-0 overflow-hidden rounded-full"
              style={[fillColorStyle, fillWidthStyle]}>
              <Reanimated.View className="absolute inset-y-0 left-0" style={[{ width: trackWidth }, sparkleStyle]}>
                {liveTier === 2 ? (
                  <ThinkingSparkles
                    width={trackWidth}
                    height={TRACK_HEIGHT}
                    from={MAX_FROM}
                    to={MAX_TO}
                    still={reducedMotion}
                  />
                ) : null}
              </Reanimated.View>
            </Reanimated.View>
            {stops.map((level, index) => (
              <View
                key={level ?? DEFAULT_LEVEL}
                className={cn(
                  'absolute rounded-full',
                  index < liveIndex ? 'bg-white/60' : 'bg-muted-foreground/40',
                )}
                style={{
                  width: DOT_SIZE,
                  height: DOT_SIZE,
                  top: (TRACK_HEIGHT - DOT_SIZE) / 2,
                  left: THUMB_SIZE / 2 + stopOffset(index, travel, count) - DOT_SIZE / 2,
                }}
              />
            ))}
          </View>
          <Reanimated.View
            pointerEvents="none"
            className={cn('absolute left-0 rounded-full bg-white', Platform.OS === 'android' && 'border-border')}
            style={[
              {
                width: THUMB_SIZE,
                height: THUMB_SIZE,
                top: (HIT_HEIGHT - THUMB_SIZE) / 2,
                ...(Platform.OS === 'ios'
                  ? { boxShadow: THUMB_SHADOW }
                  : { elevation: 3, borderWidth: StyleSheet.hairlineWidth || 0.5 }),
              },
              thumbStyle,
            ]}
          />
        </View>
      </GestureDetector>
    </View>
  );
}
