'use client';

import { cloneElement, type ReactElement } from 'react';

import { useTranslations } from '../i18n';
import { LinkCard, LinkHoverCard } from './link-card';

/**
 * Hover a link to a file of the session, see its name and the folder it is in.
 * Both come from the path: a read would wake the session's computer. A link
 * whose label is the whole path has no card, for the card would repeat it.
 */
export function FileLinkHoverCard({ filePath, label, children }: { filePath: string; label: string | null; children: ReactElement<{ title?: string }> }) {
  const t = useTranslations('markdownAppLinks');
  const path = filePath.replace(/\/+$/, '');
  const cut = path.lastIndexOf('/');
  const name = path.slice(cut + 1);
  if (!name || label?.trim() === filePath) return children;
  const folder = path.slice(0, Math.max(cut, 0)).replace(/^\/(?:workspace|drives)(?=\/|$)\/?/, '');
  return (
    <LinkHoverCard card={<LinkCard title={name} reference={[t('cardFile'), folder].filter(Boolean).join(' · ')} />}>
      {/* The card says what the browser's own tooltip said. */}
      {cloneElement(children, { title: '' })}
    </LinkHoverCard>
  );
}
