'use client';

import { ensurePreviewSessionCookie, fileRawUrl, isSessionAttachmentRef } from '@kortix/sdk';
import { useRuntimeStore } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { sessionDriveMountPath } from '../../../internal/files/session-drive-files';
import type { MediaStreamResult } from '../../viewer/file-source';

/** The preview cookie holds the bearer for up to an hour; re-mint well inside it. */
const COOKIE_REFRESH_MS = 5 * 60_000;

/**
 * A video or audio file on the active session's computer, played by the browser
 * straight from the daemon's `GET /file/raw`. The daemon answers a `Range` with
 * 206, so the first frame needs only the first bytes and a seek fetches only its
 * own; a Blob read waited for the whole file first (KRTX-5752).
 *
 * A media element cannot send the bearer. The API's `__preview_session` cookie
 * (`Path=/v1/p/`, `SameSite=Lax`) authorizes the request, so no credential
 * enters the URL. One query mints it for every player on the page and renews it.
 *
 * Inactive, so the caller reads the Blob as before: for no file, a stored
 * `kortix-attachment://` copy, a drive file (the drive API serves it), no bound
 * computer, and after the stream failed once (an API on another site the cookie
 * does not reach, a computer still waking, a missing file). The Blob read owns
 * the retry and error states of those.
 */
export function useMediaStream(filePath: string | null): MediaStreamResult {
  const serverUrl = useRuntimeStore((s) => s.getActiveServerUrl());
  const [failed, setFailed] = useState<string | null>(null);
  const address =
    filePath && serverUrl && !isSessionAttachmentRef(filePath) && !sessionDriveMountPath(filePath)
      ? fileRawUrl(filePath, serverUrl)
      : null;
  const active = !!address && address !== failed;
  const cookie = useQuery({
    queryKey: ['preview-session-cookie', serverUrl],
    // Never throws: a refused mint still plays the address, and its 401 is the
    // media error that falls back to the Blob read.
    queryFn: () => ensurePreviewSessionCookie(serverUrl, { serverUrl }),
    enabled: active,
    staleTime: COOKIE_REFRESH_MS,
    refetchInterval: COOKIE_REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const onError = useCallback(() => setFailed(address), [address]);
  return { active, url: active && cookie.isFetched ? address : null, onError };
}
