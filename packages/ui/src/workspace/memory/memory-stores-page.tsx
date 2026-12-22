'use client';

import {
  ApiError,
  MEMORY_STORE_TYPES,
  type MemoryStore,
  type MemoryStoreEntry,
  type MemoryStorePage,
  type MemoryStorePageType,
  type WorkspaceMemoryVersion,
} from '@kortix/sdk';
import { useRuntimeAgents, useVisibleAgents } from '@kortix/sdk/react';
import {
  CaretLeftIcon,
  ClockCounterClockwiseIcon,
  PencilSimpleIcon,
  PlusIcon,
  PushPinIcon,
  TrashIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';
import { EditorContent, useEditor } from '@tiptap/react';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { ProjectPageHeader } from '../../internal/layout/project-page-header';
import { relativeTime } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Alert, AlertActions, AlertContent, AlertMedia, AlertTitle } from '../../primitives/alert';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { ErrorState } from '../../primitives/error-state';
import { Field, FieldGroup, FieldLabel } from '../../primitives/field';
import Hint from '../../primitives/hint';
import { Input } from '../../primitives/input';
import Loading from '../../primitives/loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import {
  SplitSheet,
  SplitSheetBody,
  SplitSheetContent,
  SplitSheetDescription,
  SplitSheetHeader,
  SplitSheetMain,
  SplitSheetTitle,
} from '../../primitives/split-sheet';
import { Switch } from '../../primitives/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink, useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { agentLabel } from '../spaces/space-timeline';
import { docToMarkdown, markdownToDoc, memoryLinkTarget } from './body-doc';
import { BODY_CLASS, memoryBodyExtensions } from './body-extensions';
import { coversReader, VersionRow } from './memory-history';
import {
  useDeleteMemoryStorePage,
  useMemoryStoreHistory,
  useMemoryStoreIndex,
  useMemoryStorePage,
  useSaveMemoryStorePage,
} from './use-memory-store';

const STORES: readonly MemoryStore[] = ['workspace', 'agent', 'me'];

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A page name from a title: lower-case letters and digits joined by single dashes. */
function slugify(title: string): string {
  return title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
}

/** The index's order: pinned first, superseded last, then newest updated. */
function sortEntries(entries: readonly MemoryStoreEntry[]): MemoryStoreEntry[] {
  const rank = (entry: MemoryStoreEntry) => (entry.pin ? 0 : entry.status === 'superseded' ? 2 : 1);
  return [...entries].sort((a, b) => rank(a) - rank(b) || Date.parse(b.updated_at) - Date.parse(a.updated_at));
}

const ERROR_BY_CODE: Record<string, string> = {
  version_conflict: 'conflict',
  secret_detected: 'secret',
  page_too_large: 'tooLarge',
  memory_full: 'full',
  project_folder_not_imported: 'notImported',
  forbidden: 'forbidden',
  invalid_input: 'invalid',
};
const errorOf = (err: unknown) => (err instanceof ApiError && err.code && ERROR_BY_CODE[err.code]) || 'failed';

type Nav = { store?: MemoryStore; agent?: string | null; page?: string | null };

/**
 * Workspace → Memory with `memory_v2` on: three stores in three tabs. Wiki
 * (what the workspace knows), Agents (one section per agent: how it does its
 * job) and Only me (what agents know about the viewer). Each tab says who can
 * see it, lists the store's index and opens a page beside it: its metadata,
 * its Markdown body, Edit, History and Delete. The tab, agent and page live
 * in the URL (`store`, `agent`, `page`), so a page can be linked.
 */
export default function MemoryStoresPage({ projectId }: { projectId: string }) {
  const t = useTranslations('spaces.memory');
  const router = useUiRouter();
  const pathname = useUiPathname();
  const searchParams = useUiSearchParams();
  const param = searchParams.get('store');
  const store: MemoryStore = STORES.includes(param as MemoryStore) ? (param as MemoryStore) : 'workspace';
  const navigate = (next: Nav) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const [key, value] of Object.entries(next)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };
  return (
    <div className="bg-background flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProjectPageHeader
        title={t('company.title')}
        titleAccessory={<p className="text-muted-foreground min-w-0 truncate text-xs">{t('stores.subtitle')}</p>}
      />
      <Tabs
        value={store}
        onValueChange={(value) => navigate({ store: value as MemoryStore, agent: null, page: null })}
        className="min-h-0 flex-1 gap-0"
      >
        <TabsList type="underline" className="w-full justify-start gap-4 px-3">
          {STORES.map((id) => (
            <TabsTrigger key={id} value={id} className="w-fit flex-none px-0">
              {t(`stores.tab.${id}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        {STORES.map((id) => (
          // Out of flow, as on the v1 page: the shell's wrapper is `min-h-svh`, so the body must not size the page.
          <TabsContent key={id} value={id} className="relative min-h-0 flex-1">
            <div className="absolute inset-0 flex">
              <StoreView
                projectId={projectId}
                store={id}
                agent={id === 'agent' ? (searchParams.get('agent') ?? undefined) : undefined}
                name={searchParams.get('page')}
                navigate={navigate}
              />
            </div>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

function StoreView({
  projectId,
  store,
  agent,
  name,
  navigate,
}: {
  projectId: string;
  store: MemoryStore;
  agent: string | undefined;
  name: string | null;
  navigate: (next: Nav) => void;
}) {
  const t = useTranslations('spaces.memory.stores');
  const agentsQuery = useRuntimeAgents({ projectId });
  const agents = useVisibleAgents({ projectId });
  // `undefined`: nothing being created; otherwise the section (agent) the new page goes to.
  const [creating, setCreating] = useState<{ agent?: string } | null>(null);
  const sections: (string | undefined)[] = store === 'agent' ? agents.map((item) => item.name) : [undefined];
  const open = !!creating || !!name;
  return (
    <div className="@container/memory flex min-h-0 w-full min-w-0 flex-1">
      {/* Too narrow for both: the list, until a page opens; then the page, with a way back. */}
      <nav
        aria-label={t(`tab.${store}`)}
        className={cn(
          'flex w-72 shrink-0 flex-col gap-4 overflow-y-auto border-r px-3.5 pt-4 pb-4 @max-md/memory:w-full',
          open && '@max-md/memory:hidden',
        )}
      >
        <p className="text-muted-foreground px-2 text-xs">{t(`visibility.${store}`)}</p>
        {store === 'agent' && !agentsQuery.isLoading && agents.length === 0 ? (
          <p className="text-muted-foreground px-2 text-xs">{t('noAgents')}</p>
        ) : (
          sections.map((section) => (
            <StoreSection
              key={section ?? ''}
              projectId={projectId}
              store={store}
              agent={section}
              selected={!creating && section === agent ? name : null}
              onSelect={(page) => {
                setCreating(null);
                navigate({ agent: section ?? null, page });
              }}
              onNew={() => {
                setCreating({ agent: section });
                navigate({ agent: section ?? null, page: null });
              }}
            />
          ))
        )}
      </nav>
      <div className={cn('flex min-w-0 flex-1 flex-col', !open && '@max-md/memory:hidden')}>
        {creating ? (
          <div className="@container/reader min-h-0 flex-1 overflow-y-auto">
            <article className="flex flex-col px-6 py-8 @2xl/reader:px-16 @2xl/reader:py-10">
              <PageForm
                projectId={projectId}
                store={store}
                agent={creating.agent}
                onCancel={() => setCreating(null)}
                onSaved={(page) => {
                  setCreating(null);
                  navigate({ agent: creating.agent ?? null, page });
                }}
              />
            </article>
          </div>
        ) : name ? (
          <PageReader
            key={`${store}:${agent ?? ''}:${name}`}
            projectId={projectId}
            store={store}
            agent={agent}
            name={name}
            onSelect={(page) => navigate({ page })}
            onBack={() => navigate({ page: null })}
          />
        ) : (
          <p className="text-muted-foreground m-auto px-6 text-sm">{t('pick')}</p>
        )}
      </div>
    </div>
  );
}

/** One store's index (or one agent's): its heading row with New page, then one row per page. */
function StoreSection({
  projectId,
  store,
  agent,
  selected,
  onSelect,
  onNew,
}: {
  projectId: string;
  store: MemoryStore;
  agent: string | undefined;
  selected: string | null;
  onSelect: (name: string) => void;
  onNew: () => void;
}) {
  const t = useTranslations('spaces.memory');
  const locale = useLocale();
  const index = useMemoryStoreIndex(projectId, store, agent);
  const entries = index.data ? sortEntries(index.data.entries) : null;
  return (
    <section className="flex flex-col gap-px">
      <div className="flex h-8 items-center justify-between gap-2 pr-1 pl-2 text-xs">
        {agent ? (
          <span className="flex min-w-0 items-center gap-2">
            <AgentMark slug={agent} label={agentLabel(agent)} />
            <span className="text-foreground truncate">{agentLabel(agent)}</span>
          </span>
        ) : (
          <span className="text-muted-foreground tabular-nums">
            {entries ? t('stores.count', { count: entries.length }) : null}
          </span>
        )}
        {index.data?.can_write ? (
          <Hint label={t('stores.new')}>
            <Button variant="ghost" size="icon-xs" aria-label={t('stores.new')} onClick={onNew}>
              <PlusIcon />
            </Button>
          </Hint>
        ) : null}
      </div>
      {index.isError && !index.data ? (
        <p className="text-muted-foreground px-2 text-xs">
          {t('loadError')}{' '}
          <button type="button" className="text-foreground underline underline-offset-2" onClick={() => index.refetch()}>
            {t('retry')}
          </button>
        </p>
      ) : !entries ? (
        ['w-3/5', 'w-4/5', 'w-1/2'].map((width) => (
          <div key={width} className="flex h-8 items-center px-2">
            <Skeleton className={cn('h-3 rounded-md py-0', width)} />
          </div>
        ))
      ) : entries.length === 0 ? (
        <p className="text-muted-foreground px-2 text-xs">{t('stores.empty')}</p>
      ) : (
        <ul className="flex flex-col gap-px">
          {entries.map((entry) => (
            <li key={entry.name}>
              <button
                type="button"
                aria-current={entry.name === selected ? 'page' : undefined}
                onClick={() => onSelect(entry.name)}
                className={cn(
                  'focus-visible:ring-ring flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2',
                  entry.name === selected ? 'bg-active' : 'hover:bg-hover duration-fast transition-colors',
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5 text-sm">
                  <span className="text-foreground min-w-0 flex-1 truncate">{entry.title || entry.name}</span>
                  {entry.status === 'superseded' ? <Badge variant="muted">{t('stores.superseded')}</Badge> : null}
                  {entry.pin ? (
                    <PushPinIcon aria-label={t('stores.pinned')} className="text-muted-foreground size-3.5 shrink-0" />
                  ) : null}
                </span>
                <span className="text-muted-foreground truncate text-xs">{entry.description}</span>
                <span className="text-muted-foreground truncate text-xs">
                  {t(`stores.type.${entry.type}`)} · {relativeTime(entry.updated_at, locale)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {index.data?.truncated ? <p className="text-muted-foreground px-2 pt-1 text-xs">{t('stores.truncated')}</p> : null}
    </section>
  );
}

/** The page's body: Markdown, read and edited with the v1 memory renderer. Links open while reading. */
function MarkdownBody({
  body,
  editable,
  onEditor,
  onLink,
}: {
  body: string;
  editable: boolean;
  /** Receives the editor, so a form can read the Markdown at save time. */
  onEditor?: (getMarkdown: () => string) => void;
  onLink?: (href: string) => void;
}) {
  const t = useTranslations('spaces.memory');
  const editor = useEditor({
    extensions: memoryBodyExtensions(),
    content: markdownToDoc(body),
    editable,
    immediatelyRender: true,
    editorProps: {
      attributes: { class: cn(BODY_CLASS.root, editable && 'min-h-40'), 'aria-label': t('editor.body') },
      handleDOMEvents: {
        click: (view, event) => {
          const href = (event.target as HTMLElement).closest('a')?.getAttribute('href');
          if (view.editable || !href || !onLink) return false;
          event.preventDefault();
          onLink(href);
          return true;
        },
      },
    },
  });
  useEffect(() => {
    if (editor && onEditor) onEditor(() => docToMarkdown(editor.getJSON()));
  }, [editor, onEditor]);
  return <EditorContent editor={editor} />;
}

/** One page: title, metadata rows, body and sources, with Edit, History and Delete; History in a sheet beside it. */
function PageReader({
  projectId,
  store,
  agent,
  name,
  onSelect,
  onBack,
}: {
  projectId: string;
  store: MemoryStore;
  agent: string | undefined;
  name: string;
  onSelect: (name: string) => void;
  onBack: () => void;
}) {
  const t = useTranslations('spaces.memory');
  const locale = useLocale();
  const index = useMemoryStoreIndex(projectId, store, agent);
  const query = useMemoryStorePage(projectId, store, name, agent);
  const save = useSaveMemoryStorePage(projectId, store, agent);
  const remove = useDeleteMemoryStorePage(projectId, store, agent);
  const [editing, setEditing] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const history = useMemoryStoreHistory(projectId, store, historyOpen || previewId ? name : null, agent);
  const page = query.data;
  const canWrite = !!index.data?.can_write;
  const versions = history.data?.versions ?? [];
  const preview = (previewId && versions.find((version) => version.version_id === previewId)) || null;

  const openLink = (href: string) => {
    const target = page && memoryLinkTarget(href, page.path);
    if (!target) return;
    if ('url' in target) window.open(target.url, '_blank', 'noopener,noreferrer');
    else {
      const linked = index.data?.entries.find((entry) => entry.path === target.path);
      if (linked) onSelect(linked.name);
    }
  };
  const restore = (version: WorkspaceMemoryVersion) => {
    if (!page) return;
    save.mutateAsync({ name, input: { ...inputOf(page), body: version.snapshot.body } }).then(
      () => {
        setPreviewId(null);
        successToast(t('history.restored'));
      },
      () => errorToast(t('history.restoreFailed')),
    );
  };
  const confirmDelete = () =>
    remove.mutateAsync({ name, etag: page?.etag ?? null }).then(
      () => {
        setDeleting(false);
        onBack();
        successToast(t('deleted'));
      },
      (err) => errorToast(errorOf(err) === 'conflict' ? t('stores.error.conflict') : t('deleteFailed')),
    );

  if (query.isError && !page) {
    return (
      <div className="m-auto px-6">
        <ErrorState
          size="sm"
          title={t('pageLoadError')}
          action={
            <Button variant="outline" onClick={() => query.refetch()}>
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <SplitSheet
      size="lg"
      open={historyOpen && !!page}
      onOpenChange={(next) => {
        setHistoryOpen(next);
        if (!next) setPreviewId(null);
      }}
      className="min-w-0 flex-1"
    >
      <SplitSheetMain className="flex flex-col">
        <div className="@container/reader min-h-0 flex-1 overflow-y-auto">
          <article className="flex flex-col px-6 py-8 @2xl/reader:px-16 @2xl/reader:py-10">
            <Button variant="ghost" className="text-muted-foreground mb-4 -ml-2 self-start @md/memory:hidden" onClick={onBack}>
              <CaretLeftIcon aria-hidden />
              {t('allPages')}
            </Button>
            {!page ? (
              <div aria-busy className="flex flex-col gap-3">
                <Skeleton className="h-5 w-56 rounded-md py-0" />
                <Skeleton className="h-2.5 w-36 rounded-md py-0" />
              </div>
            ) : editing ? (
              <PageForm
                projectId={projectId}
                store={store}
                agent={agent}
                page={page}
                onCancel={() => setEditing(false)}
                onReload={() => void query.refetch().then(() => setEditing(false))}
                onSaved={() => setEditing(false)}
              />
            ) : (
              <>
                {preview ? (
                  <Alert className="mb-6 flex-wrap">
                    <AlertMedia>
                      <ClockCounterClockwiseIcon className="text-kortix-blue" aria-hidden />
                    </AlertMedia>
                    <AlertContent className="basis-40">
                      <AlertTitle>{t('history.viewing', { time: relativeTime(preview.created_at, locale) })}</AlertTitle>
                    </AlertContent>
                    <AlertActions className="ml-auto">
                      <Button variant="ghost" onClick={() => setPreviewId(null)}>
                        {t('history.backToCurrent')}
                      </Button>
                      {canWrite ? (
                        <Button variant="outline" disabled={save.isPending} onClick={() => restore(preview)}>
                          {t('history.restore')}
                        </Button>
                      ) : null}
                    </AlertActions>
                  </Alert>
                ) : null}
                <header className="flex flex-col items-start gap-3 @xl/reader:flex-row @xl/reader:justify-between @xl/reader:gap-6">
                  <h2 className="text-2xl leading-tight font-semibold tracking-tight text-balance [overflow-wrap:anywhere]">
                    {page.title || page.name}
                  </h2>
                  {/* A previewed version offers only its bar's Back and Restore. */}
                  <div hidden={!!preview} className="flex shrink-0 flex-wrap items-center gap-1.5 pt-0.5">
                    {canWrite ? (
                      <Button variant="outline" className={ACTION} onClick={() => setEditing(true)}>
                        <PencilSimpleIcon aria-hidden />
                        {t('edit')}
                      </Button>
                    ) : null}
                    <Button variant="outline" className={ACTION} onClick={() => setHistoryOpen(true)}>
                      <ClockCounterClockwiseIcon aria-hidden />
                      {t('history.title')}
                    </Button>
                    {canWrite ? (
                      <Button variant="outline" className={ACTION} onClick={() => setDeleting(true)}>
                        <TrashIcon aria-hidden />
                        {t('delete')}
                      </Button>
                    ) : null}
                  </div>
                </header>
                <PageMeta projectId={projectId} page={page} onSelect={onSelect} />
                <div className="pt-8">
                  {(preview ? preview.snapshot.body : page.body).trim() ? (
                    <MarkdownBody
                      key={preview?.version_id ?? page.etag ?? ''}
                      body={preview ? preview.snapshot.body : page.body}
                      editable={false}
                      onLink={openLink}
                    />
                  ) : (
                    <p className="text-muted-foreground text-sm">{t('emptyPage')}</p>
                  )}
                </div>
              </>
            )}
          </article>
        </div>
      </SplitSheetMain>
      {historyOpen && page ? (
        <SplitSheetContent>
          <SplitSheetHeader closeLabel={t('close')}>
            <SplitSheetTitle>{t('history.title')}</SplitSheetTitle>
            <SplitSheetDescription>{t('history.description', { title: page.title || page.name })}</SplitSheetDescription>
          </SplitSheetHeader>
          <SplitSheetBody className="px-2 py-2">
            {history.isError && !history.data ? (
              <ErrorState
                size="sm"
                title={t('history.loadError')}
                action={
                  <Button variant="outline" onClick={() => history.refetch()}>
                    {t('retry')}
                  </Button>
                }
              />
            ) : !history.data ? (
              <div className="flex justify-center py-8">
                <Loading className="size-4 shrink-0" />
              </div>
            ) : (
              <ol className="flex flex-col gap-0.5">
                {versions.map((version, i) => (
                  <VersionRow
                    key={version.version_id}
                    version={version}
                    previous={versions[i + 1]}
                    current={i === 0}
                    previewed={version.version_id === previewId}
                    canRestore={canWrite && i > 0 && !version.snapshot.deleted}
                    restoring={save.isPending}
                    onPreview={(event) => {
                      // The sheet covers the reader on a narrow container: close it so the version shows.
                      if (coversReader(event.currentTarget)) setHistoryOpen(false);
                      setPreviewId(version.version_id === previewId ? null : version.version_id);
                    }}
                    onRestore={() => restore(version)}
                  />
                ))}
              </ol>
            )}
          </SplitSheetBody>
        </SplitSheetContent>
      ) : null}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('deleteTitle', { title: page?.title || name })}
        description={t('deleteDescription')}
        confirmLabel={t('delete')}
        confirmVariant="destructive"
        isPending={remove.isPending}
        onConfirm={confirmDelete}
      />
    </SplitSheet>
  );
}

/** The reader's quiet bordered buttons, as on the v1 reader. */
const ACTION = 'text-muted-foreground hover:text-foreground font-normal';

/** What the index says about the page, one row per fact; a row with nothing to say is left out. */
function PageMeta({
  projectId,
  page,
  onSelect,
}: {
  projectId: string;
  page: MemoryStorePage;
  onSelect: (name: string) => void;
}) {
  const t = useTranslations('spaces.memory.stores');
  const locale = useLocale();
  const time = relativeTime(page.updated_at, locale);
  const rows: [string, ReactNode][] = [
    [t('meta.description'), page.description],
    [t('meta.type'), t(`type.${page.type}`)],
    [t('meta.updated'), page.updated_by ? t('updatedBy', { time, author: page.updated_by }) : time],
    [t('meta.file'), <span key="file" className="font-mono">{page.path}</span>],
  ];
  if (page.pin) rows.push([t('meta.pin'), t('pinnedFirst')]);
  if (page.status === 'superseded') {
    rows.push([
      t('meta.status'),
      page.superseded_by ? (
        <button
          type="button"
          className="underline underline-offset-2"
          onClick={() => onSelect(page.superseded_by as string)}
        >
          {t('supersededBy', { name: page.superseded_by })}
        </button>
      ) : (
        t('superseded')
      ),
    ]);
  }
  if (page.sources?.length) {
    rows.push([
      t('meta.sources'),
      <span key="sources" className="flex flex-col gap-1">
        {page.sources.map((source, i) =>
          'url' in source ? (
            <a key={i} href={source.url} target="_blank" rel="noopener noreferrer" className="truncate underline underline-offset-2">
              {source.url}
            </a>
          ) : (
            <UiLink key={i} href={uiRoutes().session(projectId, source.session)} className="truncate underline underline-offset-2">
              {t('session')}
            </UiLink>
          ),
        )}
      </span>,
    ]);
  }
  return (
    <dl className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-4 gap-y-2 pt-4 text-xs">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-foreground min-w-0 [overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What a save sends for an unchanged page: its metadata, body, sources and etag. */
function inputOf(page: MemoryStorePage) {
  return {
    title: page.title,
    description: page.description,
    type: page.type,
    pin: page.pin,
    status: page.status,
    superseded_by: page.superseded_by,
    body: page.body,
    sources: page.sources,
    etag: page.etag ?? undefined,
  };
}

/**
 * New page or Edit: title, description (what agents see in the index), type,
 * pinned, superseded, then the Markdown body. A new page's name is its
 * title as a slug. Save sends the etag it started from; a page changed
 * meanwhile answers `version_conflict`, and Reload loads it.
 */
function PageForm({
  projectId,
  store,
  agent,
  page: initialPage,
  onCancel,
  onReload,
  onSaved,
}: {
  projectId: string;
  store: MemoryStore;
  agent: string | undefined;
  page?: MemoryStorePage;
  onCancel: () => void;
  onReload?: () => void;
  onSaved: (name: string) => void;
}) {
  const t = useTranslations('spaces.memory');
  const index = useMemoryStoreIndex(projectId, store, agent);
  const save = useSaveMemoryStorePage(projectId, store, agent);
  // Refetches may update the reader, but the draft and its ETag are one snapshot.
  const [page] = useState(initialPage);
  const [title, setTitle] = useState(page?.title ?? '');
  const [description, setDescription] = useState(page?.description ?? '');
  const [type, setType] = useState<MemoryStorePageType>(page?.type ?? 'note');
  const [pin, setPin] = useState(page?.pin ?? false);
  const [superseded, setSuperseded] = useState(page?.status === 'superseded');
  const [supersededBy, setSupersededBy] = useState(page?.superseded_by ?? '');
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef(() => page?.body ?? '');
  const name = page?.name ?? slugify(title);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    if (!page && !NAME_RE.test(name)) return setError('name');
    if (!page && index.data?.entries.some((entry) => entry.name === name)) return setError('taken');
    setError(null);
    const input = {
      ...(page ? inputOf(page) : {}),
      title: title.trim() || undefined,
      description: description.trim(),
      type,
      pin,
      status: superseded ? ('superseded' as const) : ('current' as const),
      superseded_by: superseded ? supersededBy.trim() || undefined : undefined,
      body: bodyRef.current(),
    };
    save.mutateAsync({ name, input }).then(
      (saved) => {
        successToast(t('editor.saved'));
        onSaved(saved.name);
      },
      (err) => setError(errorOf(err)),
    );
  };

  return (
    <form className="flex flex-col gap-6" onSubmit={submit}>
      {page ? null : (
        <h2 className="text-2xl leading-tight font-semibold tracking-tight">
          {agent ? t('stores.newFor', { agent: agentLabel(agent) }) : t('stores.new')}
        </h2>
      )}
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="memory-page-title">{t('stores.field.title')}</FieldLabel>
          <Input
            id="memory-page-title"
            value={title}
            required={!page}
            autoFocus
            onChange={(event) => setTitle(event.target.value)}
          />
          {!page && name ? <p className="text-muted-foreground font-mono text-xs">{`${name}.md`}</p> : null}
        </Field>
        <Field>
          <FieldLabel htmlFor="memory-page-description">{t('stores.field.description')}</FieldLabel>
          <Input
            id="memory-page-description"
            value={description}
            required
            maxLength={200}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="memory-page-type">{t('stores.meta.type')}</FieldLabel>
          <Select value={type} onValueChange={(value) => setType(value as MemoryStorePageType)}>
            <SelectTrigger id="memory-page-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MEMORY_STORE_TYPES[store].map((item) => (
                <SelectItem key={item} value={item}>
                  {t(`stores.type.${item}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <label htmlFor="memory-page-pin" className="flex items-center justify-between gap-3">
          <span className="text-foreground text-sm">{t('stores.field.pin')}</span>
          <Switch id="memory-page-pin" checked={pin} onCheckedChange={setPin} />
        </label>
        {page ? (
          <label htmlFor="memory-page-superseded" className="flex items-center justify-between gap-3">
            <span className="text-foreground text-sm">{t('stores.field.superseded')}</span>
            <Switch id="memory-page-superseded" checked={superseded} onCheckedChange={setSuperseded} />
          </label>
        ) : null}
        {superseded ? (
          <Field>
            <FieldLabel htmlFor="memory-page-superseded-by">{t('stores.field.supersededBy')}</FieldLabel>
            <Input
              id="memory-page-superseded-by"
              className="font-mono"
              value={supersededBy}
              onChange={(event) => setSupersededBy(event.target.value)}
            />
          </Field>
        ) : null}
        <Field>
          <FieldLabel>{t('editor.body')}</FieldLabel>
          <div className="focus-within:ring-ring rounded-lg border px-3 py-2 focus-within:ring-2">
            <MarkdownBody body={page?.body ?? ''} editable onEditor={(get) => (bodyRef.current = get)} />
          </div>
        </Field>
      </FieldGroup>
      {error === 'conflict' ? (
        <Alert variant="warning">
          <AlertMedia>
            <WarningCircleIcon />
          </AlertMedia>
          <AlertTitle>{t('editor.conflict')}</AlertTitle>
          <AlertActions>
            <Button type="button" variant="outline" onClick={onReload}>
              {t('editor.reload')}
            </Button>
          </AlertActions>
        </Alert>
      ) : error ? (
        <p role="alert" className="text-destructive text-xs">
          {t(`stores.error.${error}`, { name })}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={save.isPending}>
          {t('editor.cancel')}
        </Button>
        <Button type="submit" disabled={save.isPending} aria-busy={save.isPending || undefined}>
          {save.isPending ? <Loading className="size-4 shrink-0" /> : null}
          {t('editor.save')}
        </Button>
      </div>
    </form>
  );
}
