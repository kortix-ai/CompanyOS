import { PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';

import { desktopShellPath, isDesktopShell } from '@/lib/workspace-redirects';

export default async function LegacyMemoryRedirect({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const destination = `/workspaces/${id}/drive?path=${PROJECT_FOLDER_DIR.slice(1)}/${PROJECT_FOLDER_MEMORY_DIR}`;
  redirect(isDesktopShell((await headers()).get('user-agent')) ? desktopShellPath(destination) : destination);
}
