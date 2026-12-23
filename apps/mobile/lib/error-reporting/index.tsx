/**
 * Error reporting for this build (rules: `reporter.ts`). `app/_layout.tsx`
 * imports it before the app's own modules.
 */
import Constants from 'expo-constants';
import { ErrorBoundary as RouteErrorBoundary, type ErrorBoundaryProps } from 'expo-router';
import React, { useEffect } from 'react';
import { Platform } from 'react-native';

import { API_URL } from '@/api/config';

import { type ErrorHost, startErrorReporting } from './reporter';

const report = startErrorReporting(globalThis as ErrorHost, {
  backendUrl: API_URL,
  dev: __DEV__,
  platform: Platform.OS,
  osVersion: String(Platform.Version),
  appVersion: Constants.expoConfig?.version ?? 'unknown',
});

/** expo-router's error screen, which also reports the render error it shows. */
export function ErrorBoundary(props: ErrorBoundaryProps) {
  useEffect(() => void report?.(props.error, 'render'), [props.error]);
  return <RouteErrorBoundary {...props} />;
}
