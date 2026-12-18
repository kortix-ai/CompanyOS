/**
 * Silent auth callback handoff route (`/auth/callback`).
 *
 * Exists so incoming `kortix://auth/callback`, `https://.../auth/callback?...`,
 * and `kortix://auth/reset-password` deep links never land on `+not-found.tsx`
 * or race the root deep-link handler (`app/_layout.tsx`).
 */

import * as React from 'react';
import { View } from 'react-native';
import { Stack, useRouter } from 'expo-router';

import { KortixLoader } from '@/components/kortix/kortix-loader';

const FALLBACK_REDIRECT_MS = 4000;

export default function AuthCallbackRoute() {
  const router = useRouter();

  // Safety net: if this route is reached without an active deep-link redirect,
  // hand back to the start screen so the user is never stranded here.
  React.useEffect(() => {
    const timer = setTimeout(() => {
      router.replace('/');
    }, FALLBACK_REDIRECT_MS);
    return () => clearTimeout(timer);
  }, [router]);

  return (
    <>
      <Stack.Screen options={{ headerShown: false, gestureEnabled: false }} />
      <View className="flex-1 items-center justify-center bg-background">
        <KortixLoader />
      </View>
    </>
  );
}
