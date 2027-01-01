/** The Files page's version chooser: the body of its Version sheet. */
import { useCallback, useMemo } from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { SheetFlatList } from '@/components/kortix/sheet-parts';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { GitBranchIcon } from '@/lib/icons';
import type { ProjectBranch } from '@/lib/projects/projects-client';
import { relativeTime } from '@/lib/projects/triggers-format';
import { orderVersions, versionLabel } from '@/lib/projects/version-label';

const branchKeyExtractor = (branch: ProjectBranch) => branch.name;

export function VersionSheet({
  branches,
  defaultBranch,
  value,
  isLoading,
  onSelect,
}: {
  branches: ProjectBranch[];
  defaultBranch: string;
  value: string;
  isLoading: boolean;
  onSelect: (ref: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const sorted = useMemo(() => orderVersions(branches, defaultBranch), [branches, defaultBranch]);
  const renderBranch = useCallback(
    ({ item: b, index }: { item: ProjectBranch; index: number }) => (
      <SettingsGroupItem index={index} count={sorted.length}>
        <SettingsRow
          icon={GitBranchIcon}
          label={versionLabel(b.name, branches)}
          value={b.name === defaultBranch ? 'Default' : b.committed_at ? relativeTime(b.committed_at) : undefined}
          checked={b.name === value}
          right={null}
          onPress={() => {
            haptics.selection();
            onSelect(b.name);
          }}
        />
      </SettingsGroupItem>
    ),
    [branches, defaultBranch, onSelect, sorted.length, value],
  );

  const emptyComponent =
    isLoading && sorted.length === 0 ? (
      <View className="gap-3">
        <Skeleton className="h-12 w-full rounded-2xl" />
        <Skeleton className="h-12 w-full rounded-2xl" />
      </View>
    ) : (
      <Text variant="muted" className="px-2 py-6">
        No versions yet
      </Text>
    );

  return (
    <SheetFlatList<ProjectBranch>
      data={sorted}
      keyExtractor={branchKeyExtractor}
      renderItem={renderBranch}
      ListEmptyComponent={emptyComponent}
      initialNumToRender={12}
      maxToRenderPerBatch={10}
      windowSize={5}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    />
  );
}
