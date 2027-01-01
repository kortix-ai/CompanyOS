import type { Metadata } from 'next';
import type { ReactNode } from 'react';

import { resolveAgentTabTitle } from '@/features/session/session-tab-title-server';
import { decodeSpaceSegment } from '@kortix/ui';

/**
 * The tab title of one Agent's page. A layout, because `page.tsx` is a client
 * component and cannot export `generateMetadata` (as the session route's
 * layout). `BotView` follows a rename and a switch to another Agent.
 */
export async function generateMetadata({ params }: { params: Promise<{ id: string; botId: string }> }): Promise<Metadata> {
  const { id, botId } = await params;
  const slug = decodeSpaceSegment(botId);
  return slug === null ? {} : { title: { absolute: await resolveAgentTabTitle(id, slug) } };
}

export default function AgentRouteLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
