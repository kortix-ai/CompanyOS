import {
  MEMORY_LIMITS, MEMORY_STORE_TYPES, MY_KORTIX_MEMORY_LIMITS, MyKortixMemoryNameSchema, StoreSourceSchema,
  type MemoryStore, type MemoryStoreEntry, type MemoryStoreIndex, type MemoryStorePage, type MemoryStorePageInput,
  type MemoryStoreSearchResult,
} from '@kortix/api-contract';
import { oneLine } from '../drives/folders';
import { DriveStorageError } from '../drives/volumes';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { ttlMemo } from '../shared/ttl-memo';
import { checkSecrets, headOf, layerFiles, pagePath, parsePage, type PageFile, type ParsedPage, updatedOf } from './files';
import { joinFrontMatter, setFrontMatter, type FrontMatterItem } from './front-matter';
import { pageHistory } from './history';
import { assertWrites, MemoryError, notFound, type Layer } from './layers';
import { assertMemoryName, nameOf, pageString, titleOfName } from './page-names';
import { snippetOf, textOf } from './search';
import { volumeOps } from './volume-ops';

export interface StoreLayer extends Layer {
  store: MemoryStore;
  agent: string | null;
  personal: 'none' | 'private' | 'shared';
}

type Entry = MemoryStoreEntry;
type Page = MemoryStorePage;
type Hit = { file: PageFile; entry: Entry; shareable: boolean };
const cap = (store: MemoryStore) => store === 'me' ? MY_KORTIX_MEMORY_LIMITS.pages : MEMORY_LIMITS.pages_per_layer;
const keyOf = (layer: StoreLayer) => `${layer.drive.driveId}\n${layer.store}\n${layer.root}`;
const safeSharedType = (type: Entry['type']) => type === 'profile' || type === 'preferences';
const shareable = (page: ParsedPage) => ['profile', 'preferences'].includes(pageString(page, 'type'));
const canSee = (layer: StoreLayer, hit: Hit) => layer.personal !== 'shared' || hit.shareable;

const legacyTypes: Partial<Record<MemoryStore, Record<string, Entry['type']>>> = {
  workspace: { people: 'person', decisions: 'decision', playbooks: 'playbook', workstreams: 'workstream', customers: 'customer' },
  me: { user: 'profile', project: 'work' },
};

function entryOf(store: MemoryStore, file: PageFile, page: ParsedPage): Entry {
  const types: readonly Entry['type'][] = MEMORY_STORE_TYPES[store];
  const declared = pageString(page, 'type');
  const mapped = legacyTypes[store]?.[declared || (file.rel.includes('/') ? file.rel.split('/')[0] ?? '' : '')];
  const type = types.find((type) => type === declared) ?? mapped ?? 'note';
  const successor = MyKortixMemoryNameSchema.safeParse(pageString(page, 'superseded_by'));
  return {
    name: nameOf(page, file.rel), title: page.title, type,
    description: oneLine(pageString(page, 'description') || page.summary || page.title).slice(0, MEMORY_LIMITS.summary_chars),
    pin: pageString(page, 'pin') === 'true',
    status: pageString(page, 'status') === 'superseded' ? 'superseded' : 'current',
    ...(successor.success ? { superseded_by: successor.data } : {}),
    updated_by: pageString(page, 'updated_by') || null, updated_at: updatedOf(page, file.mtime).at, path: file.path,
  };
}

async function collect(layer: StoreLayer): Promise<Hit[]> {
  const { pages } = await layerFiles(layer);
  // Personal v2 pages are flat. Legacy folders stay on disk for flag-off rollback.
  const files = layer.store === 'me' ? pages.filter(({ rel }) => !rel.includes('/')) : pages;
  const rows = await mapWithConcurrency(files, 8, async (file) => {
    const page = await headOf(layer, file);
    return { file, entry: entryOf(layer.store, file, page), shareable: shareable(page) };
  });
  return rows.filter(({ entry }) => entry.name).sort((a, b) => Number(b.entry.pin) - Number(a.entry.pin) || b.entry.updated_at.localeCompare(a.entry.updated_at) || a.file.rel.localeCompare(b.file.rel));
}

const sharedIndex = ttlMemo({ ttlMs: 30_000, maxEntries: 1000, keyFn: keyOf, loader: collect, staleWhileRevalidate: true });
const personalIndex = ttlMemo({ ttlMs: 30_000, maxEntries: 1000, keyFn: keyOf, loader: collect });
const indexFor = (layer: StoreLayer) => layer.store === 'me' ? personalIndex : sharedIndex;
const index = (layer: StoreLayer) => indexFor(layer)(layer);

export const invalidateStore = (layer: StoreLayer) => indexFor(layer).invalidate(keyOf(layer));

function unique(rows: Hit[]): Hit[] {
  const names = new Set<string>();
  return rows.filter(({ entry }) => !names.has(entry.name) && !!names.add(entry.name));
}

export async function listStore(layer: StoreLayer): Promise<MemoryStoreIndex> {
  const visible = unique(await index(layer)).filter((hit) => canSee(layer, hit) && hit.entry.status === 'current');
  const n = cap(layer.store);
  return { entries: visible.slice(0, n).map(({ entry }) => entry), folder: layer.root, can_write: layer.canWrite, truncated: visible.length > n };
}

function withBody(entry: Entry, page: ParsedPage, etag: string | null): Page {
  const sources = page.sources.flatMap((source): Page['sources'] => {
    const parsed = StoreSourceSchema.safeParse(source.session_id ? { session: source.session_id, ...(source.message_id ? { message: source.message_id } : {}) } : { url: source.url });
    return parsed.success ? [parsed.data] : [];
  });
  return { ...entry, body: page.body.trimEnd(), etag, sources };
}

async function readHit(layer: StoreLayer, hit: Hit) {
  const read = await volumeOps().read(layer.drive, hit.file.path);
  if (!read) throw notFound();
  const parsed = parsePage(read.text, hit.file.rel, null);
  const entry = entryOf(layer.store, hit.file, parsed);
  if (entry.name !== hit.entry.name || (layer.personal === 'shared' && !shareable(parsed))) throw notFound();
  return { parsed, page: withBody(entry, parsed, read.etag) };
}

async function find(layer: StoreLayer, name: string) {
  assertMemoryName(name);
  const hit = (await collect(layer)).find(({ entry }) => entry.name === name);
  if (!hit || !canSee(layer, hit)) throw notFound();
  return hit;
}

export async function getStorePage(layer: StoreLayer, name: string): Promise<Page> {
  return (await readHit(layer, await find(layer, name))).page;
}

const versionConflict = () => new MemoryError(409, 'version_conflict', 'This page changed. Reload it to edit the current version.');
const storageConflict = (error: unknown) => error instanceof DriveStorageError && error.status === 409;

function validateSave(layer: StoreLayer, input: MemoryStorePageInput): void {
  const types: readonly Entry['type'][] = MEMORY_STORE_TYPES[layer.store];
  if (!types.includes(input.type) || (input.folder && (layer.store === 'me' || !input.folder.split('/').every((part) => MyKortixMemoryNameSchema.safeParse(part).success)))) {
    throw new MemoryError(400, 'invalid_input', 'Choose a page type and folder valid for this store.');
  }
  if (layer.personal === 'shared' && !safeSharedType(input.type)) throw notFound();
  const limit = layer.store === 'me' ? MY_KORTIX_MEMORY_LIMITS.body_bytes : MEMORY_LIMITS.body_bytes;
  if (Buffer.byteLength(input.body, 'utf8') > limit) throw new MemoryError(413, 'page_too_large', `A page can hold at most ${limit} bytes.`);
  checkSecrets(input.title ?? '', input.description, input.body, JSON.stringify(input.sources ?? []));
}

export async function saveStorePage(layer: StoreLayer, name: string, author: string, input: MemoryStorePageInput): Promise<{ created: boolean; page: Page }> {
  assertWrites(layer);
  assertMemoryName(name);
  validateSave(layer, input);
  for (let attempt = 0; ; attempt++) {
    const rows = await collect(layer);
    const hit = rows.find(({ entry }) => entry.name === name);
    if (!hit && input.etag) throw versionConflict();
    if (!hit && rows.length >= cap(layer.store)) throw new MemoryError(409, 'memory_full', 'This store has reached its page limit.');
    const rel = hit?.file.rel ?? `${input.folder ? `${input.folder}/` : ''}${name}.md`;
    if (!hit && layer.store === 'workspace' && input.folder?.split('/')[0] === 'agents') {
      throw new MemoryError(400, 'invalid_input', 'Use the agent store for the reserved agents folder.');
    }
    if (name === 'memory') throw new MemoryError(400, 'invalid_input', 'The legacy MEMORY.md name is reserved.');
    const path = pagePath(layer, rel);
    const previous = hit ? await readHit(layer, hit) : null;
    if (input.etag && input.etag !== previous?.page.etag) throw versionConflict();
    if (previous && !previous.page.etag) throw versionConflict();
    const title = oneLine(input.title ?? previous?.page.title ?? titleOfName(name));
    const stamp = {
      name, description: input.description, type: input.type,
      pin: input.pin === undefined ? previous?.page.pin ? 'true' : undefined : String(input.pin),
      status: input.status ?? previous?.page.status ?? 'current',
      superseded_by: input.status === 'current' ? undefined : input.superseded_by ?? previous?.page.superseded_by,
      updated_by: oneLine(author), updated_at: new Date().toISOString(),
      ...(input.sources === undefined ? {} : { sources: input.sources.map((source): FrontMatterItem => ({ ...source })) }),
    };
    const text = joinFrontMatter(setFrontMatter(previous?.parsed.split.entries ?? null, stamp), `# ${title}\n\n${input.body.trimEnd()}\n`);
    try {
      await volumeOps().write(layer.drive, path, text, { overwrite: !!hit, ...(previous?.page.etag ? { ifMatch: previous.page.etag } : {}) });
    } catch (error) {
      if (!storageConflict(error)) throw error;
      if (attempt || input.etag) throw versionConflict();
      continue;
    }
    invalidateStore(layer);
    const file = { path, rel, mtime: Date.now(), size: Buffer.byteLength(text, 'utf8') };
    const parsed = parsePage(text, rel, null);
    const entry = entryOf(layer.store, file, parsed);
    return { created: !hit, page: (await readHit(layer, { file, entry, shareable: shareable(parsed) })).page };
  }
}

export async function deleteStorePage(layer: StoreLayer, name: string, etag?: string): Promise<{ ok: true; name: string }> {
  assertWrites(layer);
  const hit = await find(layer, name);
  const { page } = await readHit(layer, hit);
  if (etag && etag !== page.etag) throw versionConflict();
  // The Drive DELETE contract has no conditional delete. The read above checks the caller's version.
  await volumeOps().remove(layer.drive, hit.file.path);
  invalidateStore(layer);
  return { ok: true, name };
}

export async function storePageHistory(layer: StoreLayer, name: string) {
  // Versions can predate today's profile/preferences classification.
  if (layer.personal === 'shared') throw notFound();
  return pageHistory(layer, (await find(layer, name)).file.rel);
}

export async function searchStores(layers: StoreLayer[], query: string): Promise<MemoryStoreSearchResult> {
  const q = query.toLowerCase();
  const listed = await Promise.all(layers.map(async (layer) => unique(await index(layer)).filter((hit) => canSee(layer, hit) && hit.entry.status === 'current').map((hit) => ({ layer, hit }))));
  const files = listed.flat().sort((a, b) => b.hit.file.mtime - a.hit.file.mtime).slice(0, 300);
  const results = await mapWithConcurrency(files, 8, async ({ layer, hit }) => {
    // Re-check the fresh type before returning a search hit or its snippet.
    const parsed = parsePage(await textOf(layer, hit.file), hit.file.rel, null);
    const entry = entryOf(layer.store, hit.file, parsed);
    if ((layer.personal === 'shared' && !shareable(parsed)) || entry.status === 'superseded') return null;
    const inTitle = `${entry.name} ${entry.title}`.toLowerCase().includes(q);
    if (!inTitle && !`${entry.description}\n${parsed.body}`.toLowerCase().includes(q)) return null;
    return { inTitle, hit: { ...entry, store: layer.store, agent: layer.agent, snippet: snippetOf(parsed.body, query) } };
  });
  return { hits: results.filter((result) => result !== null).sort((a, b) => Number(b.inTitle) - Number(a.inTitle)).slice(0, 20).map(({ hit }) => hit) };
}
