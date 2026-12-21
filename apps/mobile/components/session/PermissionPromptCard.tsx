/**
 * PermissionPromptCard — the pending tool-permission ask, pinned above the
 * composer (COR-137 Task 7; Paper board 20). Renders in the composer's top
 * slot (`SessionPage`'s `inputSlot`, the same slot the queue panel uses),
 * above the queue, so a permission request is never missed off-screen while
 * the reader is scrolled away from the blocked tool row.
 *
 * Mirrors apps/web `session-permission-prompt.tsx`'s reply semantics (Deny /
 * Allow once / Allow always → `PermissionReply` `reject` / `once` / `always`)
 * on `tool-part-renderer.tsx`'s existing `handlePermissionReply`. The inline
 * prompt under the tool row keeps only a quiet "Waiting for your permission"
 * line — this card is the one place with controls.
 */

import { useCallback, useState } from 'react';
import { View } from 'react-native';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { Text } from '@/components/ui/text';
import { Button } from '@/components/ui/button';
import { NEEDS_INPUT_PRIMARY_BUTTON, NEEDS_INPUT_PRIMARY_LABEL } from './needs-input-primary';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import { ShieldWarningIcon } from '@/lib/icons';
import { permissionPromptDetail, permissionPromptTitle } from '@/lib/session/permission-prompt';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';
import { MONO_FONT_FAMILY } from '@/lib/utils/mono-font';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import type { PermissionRequest } from '@/lib/session/types';
import type { PermissionReply } from '@/components/session/tool/tool-part-renderer';

interface PermissionPromptCardProps {
  permission: PermissionRequest;
  onReply: (requestId: string, reply: PermissionReply) => void | Promise<void>;
}

export function PermissionPromptCard({ permission, onReply }: PermissionPromptCardProps) {
  const colors = THEME[useTone()];
  const [replying, setReplying] = useState(false);

  const reply = useCallback(
    (value: PermissionReply) => {
      if (replying) return;
      if (value === 'reject') haptics.warning();
      else haptics.success();
      setReplying(true);
      // No optimistic remove: the card stays until the runtime accepts the
      // reply, and a failed reply re-enables the controls for a retry
      // (matches `tool-part-renderer.tsx`'s inline prompt).
      void Promise.resolve(onReply(permission.id, value)).finally(() => setReplying(false));
    },
    [replying, permission.id, onReply],
  );

  const title = permissionPromptTitle(permission.permission, permission.metadata);
  const detail = permissionPromptDetail(permission.patterns, permission.metadata);

  return (
    <View className="gap-2 rounded-xl border border-kortix-orange/15 p-3">
      <View className="flex-row items-center gap-1.5">
        <Icon as={ShieldWarningIcon} size={14} className="text-kortix-orange" />
        <Text variant="small" className="text-kortix-orange">
          Permission needed
        </Text>
      </View>
      <MarkdownText
        selectable
        style={{ fontFamily: 'Roobert-Medium', fontSize: 14, lineHeight: 20, color: colors.foreground }}
      >
        {title}
      </MarkdownText>
      {detail ? (
        <View className="rounded-lg bg-secondary px-3 py-2">
          <MarkdownText
            selectable
            numberOfLines={4}
            style={{ fontFamily: MONO_FONT_FAMILY, fontSize: 12, lineHeight: 16, color: colors.mutedForeground }}
          >
            {detail}
          </MarkdownText>
        </View>
      ) : null}
      <View className="flex-row gap-2">
        <View className="flex-1">
          <Button
            variant="secondary"
            size="lg"
            className="rounded-full"
            disabled={replying}
            onPress={() => reply('reject')}
          >
            <Text maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.lg}>Deny</Text>
          </Button>
        </View>
        <View className="flex-1">
          <Button
            variant="default"
            size="lg"
            className={`rounded-full ${NEEDS_INPUT_PRIMARY_BUTTON}`}
            disabled={replying}
            onPress={() => reply('once')}
          >
            <Text className={NEEDS_INPUT_PRIMARY_LABEL} maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.lg}>
              Allow once
            </Text>
          </Button>
        </View>
      </View>
      <View className="self-start">
        <Button
          variant="ghost"
          size="sm"
          disabled={replying}
          onPress={() => reply('always')}
        >
          <Text maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm} className="text-muted-foreground">
            Always allow
          </Text>
        </Button>
      </View>
    </View>
  );
}
