'use client';

import {
  isAppRouteUrl,
  parseLocalhostUrl,
  sessionLogShowGroupCall,
  type ToolCallBlock,
} from '@kortix/sdk';
import { safeHttpUrl } from '@kortix/shared';
import { GitPullRequestIcon } from '@phosphor-icons/react';

import { cn } from '../../lib/utils';
import { showFileTypeIcon } from '../../session/tool/shared/show-helpers';

/** One thing the Bot produced for the viewer: a workspace file, or a link that opens in a new tab. */
export type BotMediaItem =
  | { kind: 'file'; key: string; name: string; path: string; type: string; at: string }
  | { kind: 'link'; key: string; name: string; url: string; type: string; at: string };

interface ShownItem {
  status?: string;
  type?: string;
  title?: string;
  path?: string;
  url?: string;
}

const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;

/** A URL a person can open in a new tab: http(s), and not a port inside the Bot's sandbox. */
function openableUrl(value: string | undefined): string | null {
  const url = safeHttpUrl(value);
  if (!url) return null;
  return parseLocalhostUrl(url) && !isAppRouteUrl(url) ? null : url;
}

/** A link that names a pull request or a merge request. */
const isPullRequest = (url: string) => /\/(pull|pulls|merge_requests)\/\d+/.test(url);

function fromShown(item: ShownItem, at: string): BotMediaItem | null {
  if (item.status && item.status !== 'ready') return null;
  const type = item.type || 'file';
  const title = item.title?.trim();
  if (item.path?.trim()) {
    const path = item.path.trim();
    return { kind: 'file', key: `file:${path}`, name: title || baseName(path), path, type, at };
  }
  const url = openableUrl(item.url);
  if (url) return { kind: 'link', key: `link:${url}`, name: title || url.replace(/^https?:\/\//, ''), url, type: 'url', at };
  // Inline content (text, code, a table) has no file or link to open again.
  return null;
}

/**
 * The files and links one run of `show` calls handed the person, in order, each
 * once: what the chat draws as result cards. Empty while the calls run, and for
 * inline content (text, a table), which has no file or link to open. Pure.
 */
export function shownResults(calls: readonly ToolCallBlock[], at: string): BotMediaItem[] {
  const done = calls.filter((call) => call.status !== 'error');
  if (done.length === 0) return [];
  const input = sessionLogShowGroupCall([...done]).input as { items?: ShownItem[] } | undefined;
  const seen = new Set<string>();
  const out: BotMediaItem[] = [];
  for (const shown of input?.items ?? []) {
    const item = fromShown(shown, at);
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
  }
  return out;
}

const KIND_LABEL: Readonly<Record<string, string>> = {
  md: 'Markdown',
  mdx: 'Markdown',
  pdf: 'PDF',
  csv: 'CSV',
  tsv: 'TSV',
  html: 'HTML page',
  htm: 'HTML page',
  xlsx: 'Spreadsheet',
  xls: 'Spreadsheet',
  docx: 'Document',
  doc: 'Document',
  pptx: 'Slides',
  txt: 'Text',
  json: 'JSON',
  png: 'Image',
  jpg: 'Image',
  jpeg: 'Image',
  gif: 'Image',
  webp: 'Image',
  svg: 'Image',
  mp4: 'Video',
  mov: 'Video',
  mp3: 'Audio',
  wav: 'Audio',
};

/** A result's second line: its kind and file name ("Markdown · review.md"), or a link's host. Pure. */
export function shownResultDetail(item: BotMediaItem): string {
  if (item.kind === 'link') {
    try {
      return new URL(item.url).host;
    } catch {
      return item.url;
    }
  }
  const file = baseName(item.path);
  const ext = file.includes('.') ? file.split('.').pop()!.toLowerCase() : '';
  const kind = KIND_LABEL[ext] ?? (ext ? ext.toUpperCase() : '');
  return kind && file !== item.name ? `${kind} · ${file}` : kind || file;
}

/** The glyph of a result: a pull request mark, or the file type's icon. */
export function shownResultGlyph(item: BotMediaItem, className = 'size-4') {
  return item.kind === 'link' && isPullRequest(item.url) ? (
    <GitPullRequestIcon className={cn(className, 'shrink-0')} />
  ) : (
    showFileTypeIcon(item.type, item.kind === 'file' ? item.path : undefined, className, item.kind === 'link' ? item.url : undefined)
  );
}
