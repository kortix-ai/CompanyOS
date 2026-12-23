/**
 * Offers a newer Google Play version with Play's own dialog (Android).
 * Renders nothing. `modules/kortix-play-update` is the native side.
 *
 * - Once per launch, after the splash: a version downloaded earlier installs
 *   now, before the user starts anything. Otherwise Play's "Update available"
 *   dialog opens, at most once a week for the same version.
 * - After the user accepts, Play downloads in the background. A toast then
 *   offers Restart; ignored, the update installs at the next launch.
 *
 * `UpdateRequiredGate` stays the blocking path for unsupported versions.
 */

import { useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/kortix/toast-provider';
import { log } from '@/lib/logger';
import { shouldPromptPlayUpdate, type PlayPromptRecord } from '@/lib/updates/launch-update';
import { PlayUpdate } from '@/modules/kortix-play-update';
import { useBootStore } from '@/stores/boot-store';

const PROMPT_KEY = 'play-update-prompt';

async function readPrompt(): Promise<PlayPromptRecord | null> {
  try {
    return JSON.parse((await AsyncStorage.getItem(PROMPT_KEY)) ?? 'null') as PlayPromptRecord | null;
  } catch {
    return null;
  }
}

export function PlayUpdatePrompt() {
  const { t } = useTranslation();
  const toast = useToast();
  const splashHidden = useBootStore((s) => s.splashHidden);
  const checked = useRef(false);

  useEffect(() => {
    const subscription = PlayUpdate?.addListener('onDownloaded', () => {
      toast.info(t('appUpdate.ready'), {
        duration: Infinity,
        action: {
          label: t('appUpdate.restart'),
          onPress: () => {
            PlayUpdate?.install().catch((error) => log.error('❌ Play update: install failed:', error));
          },
        },
      });
    });
    return () => subscription?.remove();
  }, [t, toast]);

  useEffect(() => {
    if (__DEV__ || !PlayUpdate || !splashHidden || checked.current) return;
    checked.current = true;
    const play = PlayUpdate;
    void (async () => {
      try {
        const info = await play.check();
        if (info.downloaded) {
          await play.install();
          return;
        }
        if (!shouldPromptPlayUpdate(info, await readPrompt(), Date.now())) return;
        await AsyncStorage.setItem(
          PROMPT_KEY,
          JSON.stringify({ versionCode: info.versionCode, at: Date.now() } satisfies PlayPromptRecord)
        );
        await play.prompt();
      } catch (error) {
        // A build Play did not install (sideloaded, internal) always lands here.
        log.log('Play update: not available', error);
      }
    })();
  }, [splashHidden]);

  return null;
}
