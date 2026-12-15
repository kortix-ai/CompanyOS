'use client';

import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';

/**
 * /workspaces/[id]/artifacts. The Library at `/apps` lists Apps and artifacts together: an old
 * link (with `?folder=`) lands on the same view there.
 */
export default function ProjectArtifactsPage() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const query = searchParams.toString();
  useEffect(() => {
    router.replace(`/workspaces/${id}/apps${query ? `?${query}` : ''}`);
  }, [id, query, router]);
  return null;
}
