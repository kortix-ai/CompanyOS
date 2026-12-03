'use client';

import { platformConfig, type ProjectTriggerListing } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';

import { webhookUrlRoot } from './webhook-url';

/**
 * The API root a new webhook's address starts with: from a saved webhook in
 * the workspace's trigger list when the page has it, else the root of the API
 * this browser talks to. Reads the cache only; it sends no request.
 */
export function useWebhookUrlRoot(projectId: string): string {
  const listing = useQueryClient().getQueryData<ProjectTriggerListing>(qk.project.triggers(projectId));
  const saved = (listing?.triggers ?? []).map((trigger) => trigger.webhook_url);
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return webhookUrlRoot(saved, platformConfig().backendUrl || '/v1', origin);
}
