'use client';

import type { NeedsYouItem } from '@kortix/sdk';

import { uiRoutes } from '../../lib/routes';
import { needsYouPath } from './bot-nav-model';

/** The web path of an item, or null when its `href` is not an app path. */
export function needsYouHref(projectId: string, item: Pick<NeedsYouItem, 'href'>): string | null {
  return needsYouPath(uiRoutes().project(projectId), item.href);
}
