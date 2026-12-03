"use client";

import {
  connectorDerivedState,
  getDiscoverConnector,
  getSlackInstallation,
  getSlackMode,
  getWorkspaceModelPicker,
  listConnectors,
  setWorkspaceOnboardingComplete,
  setWorkspaceOnboardingProfile,
  type AdminConnector,
  type KortixProject,
  type OnboardingProfile,
  type OnboardingUseCase,
} from "@kortix/sdk";
import { contract, FRESHNESS, qk, useTeamsInstall } from "@kortix/sdk/react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CalculatorIcon,
  CodeIcon,
  DotsThreeIcon,
  HandshakeIcon,
  type Icon,
  KeyIcon,
  LifebuoyIcon,
  MegaphoneIcon,
  PenNibIcon,
  RocketLaunchIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { ConnectorBrowse } from "../../customize/connectors/catalog/connector-browse";
import { useCatalog } from "../../customize/connectors/catalog/use-catalog";
import { connectedCatalogKeys, type CatalogEntry } from "../../customize/connectors/catalog/catalog-entry";
import { appHref, appRefFromEntry } from "../../customize/connectors/connector-routes";
import { useTranslations } from "../../i18n";
import { Rise } from "../../internal/auth/auth-primitives";
import { ConnectorLogo } from "../../internal/connector-logo/connector-logo";
import { MicrosoftTeams } from "../../internal/icons/microsoft-teams";
import { Slack } from "../../internal/icons/slack";
import { SolidCheckIcon } from "../../internal/icons/solid-check-icon";
import { cn } from "../../internal/lib/utils";
import { Alert, AlertActions, AlertDescription } from "../../primitives/alert";
import { Button } from "../../primitives/button";
import { Input } from "../../primitives/input";
import Loading from "../../primitives/loading";
import { Skeleton } from "../../primitives/skeleton";
import { UiLink } from "../../providers/ui-provider";
import { isRunnableModel } from "../../session/models/model-availability";
import { ModelConnectionLayoutContext } from "../../session/models/model-connection-layout";
import { ConnectPlanRows } from "../../session/models/subscription-offer";
import { useModelConnectionGate } from "../../session/models/use-model-connection-gate";
import { flattenCatalog } from "../../session/models/use-workspace-model-gate";
import {
  connectApp,
  connectionSlugFor,
} from "../projects/onboarding/connect-app";
import {
  firstOnboardingStep,
  forgetSignupChannel,
  profileToSave,
  readOnboardingChat,
  useCases,
  visibleOnboardingSteps,
  type OnboardingApp,
  type OnboardingChat,
  type OnboardingStep,
} from "./workspace-onboarding-steps";

/**
 * The guided setup of a new workspace, before its first chat: who the team is,
 * which model runs, which tools the agents reach. Every answer is a real write
 * that the wizard waits for; a step a person skips stays "Not connected", never
 * "Connected". Finishing stamps the workspace onboarded
 * (`PATCH /workspaces/:id/onboarding`), then `onFinished` opens the first chat.
 *
 * Completion is workspace-wide: the stamp ends the wizard for every member.
 * Answers already saved resume the wizard on any device.
 */
export function WorkspaceOnboardingWizard(props: {
  projectId: string;
  project: KortixProject;
  onFinished: () => void;
}) {
  return <WorkspaceOnboardingWizardState key={props.projectId} {...props} />;
}

function WorkspaceOnboardingWizardState({
  projectId,
  project,
  onFinished,
}: {
  projectId: string;
  project: KortixProject;
  onFinished: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const savedProfile = readProfile(project);
  const [step, setStep] = useState<OnboardingStep>(() =>
    firstOnboardingStep(savedProfile),
  );
  const [selectedApps, setSelectedApps] = useState<CatalogEntry[]>([]);
  // The team chat `/signup` heard about. The browser holds it, so the server
  // render reads none and the client fills it in.
  const chat = useSyncExternalStore(noSubscription, readOnboardingChat, noChat);

  const models = useWorkspaceModels(projectId);
  const apps = useWorkspaceApps(projectId);
  const finish = useFinish(projectId, onFinished);

  const steps = visibleOnboardingSteps({
    current: step,
    modelReady: models.ready > 0,
    chat,
    appsSelected: selectedApps.length > 0,
  });
  const index = steps.indexOf(step);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) headingRef.current?.focus();
  }, [step]);
  const go = (next: OnboardingStep) => {
    moved.current = true;
    setStep(next);
  };
  const back = index > 0 ? () => go(steps[index - 1]) : undefined;
  const next = () => go(steps[Math.min(index + 1, steps.length - 1)]);

  // A saved profile resumes on the model step. When the first model read
  // finds a runnable model, there is nothing to do there: skip it, once. A
  // model connected later, on the step, shows as ready and waits for Continue.
  const [modelsRead, setModelsRead] = useState(false);
  if (!modelsRead && !models.loading) {
    setModelsRead(true);
    if (step === "model" && models.ready > 0) setStep(chat ? "chat" : "apps");
  }

  const chatName = chat === "teams" ? t("chat.teams") : "Slack";
  const title =
    step === "chat" ? t("chat.title", { channel: chatName }) : t(`${step}.title`);
  const description = t(`${step}.description`);

  return (
    <div
      className="relative z-10 flex min-h-0 flex-1 flex-col overflow-y-auto"
      data-testid="workspace-onboarding"
    >
      <div className="mx-auto flex w-full max-w-xl flex-1 flex-col px-6 pt-16 pb-16">
        <div
          role="progressbar"
          aria-label={t("progress", { current: index + 1, total: steps.length })}
          aria-valuemin={1}
          aria-valuemax={steps.length}
          aria-valuenow={index + 1}
          className="flex gap-1.5"
        >
          {steps.map((name, position) => (
            <span
              key={name}
              className={cn(
                "h-1 flex-1 rounded-full transition-colors duration-moderate motion-reduce:transition-none",
                position <= index ? "bg-foreground" : "bg-muted",
              )}
            />
          ))}
        </div>

        <div className="flex flex-1 flex-col justify-center py-10">
          <Rise key={step}>
            <h1
              ref={headingRef}
              tabIndex={-1}
              className="text-foreground text-2xl font-medium tracking-tight text-balance outline-none"
            >
              {title}
            </h1>
            <p className="text-muted-foreground mt-2 text-sm text-pretty">
              {description}
            </p>
            <div className="mt-8">
              {step === "profile" ? (
                <ProfileStep
                  projectId={projectId}
                  saved={savedProfile}
                  onSaved={next}
                />
              ) : step === "model" ? (
                <ModelStep
                  projectId={projectId}
                  models={models}
                  onNext={next}
                  onBack={back}
                />
              ) : step === "chat" ? (
                <ChatStep
                  projectId={projectId}
                  chat={chat ?? "slack"}
                  apps={apps}
                  onNext={next}
                  onBack={back}
                />
              ) : step === "apps" ? (
                <AppsStep
                  projectId={projectId}
                  apps={apps}
                  selected={selectedApps}
                  onSelected={setSelectedApps}
                  finish={finish}
                  onNext={() =>
                    selectedApps.length ? go("setup") : void finish.run()
                  }
                  onBack={back}
                />
              ) : (
                <AppsStep
                  projectId={projectId}
                  apps={apps}
                  selected={selectedApps}
                  onSelected={setSelectedApps}
                  setup
                  finish={finish}
                  onNext={() => void finish.run()}
                  onBack={back}
                />
              )}
            </div>
          </Rise>
        </div>
      </div>
    </div>
  );
}

/** The stored chat never changes while the wizard is open. */
const noSubscription = () => () => {};
const noChat = (): OnboardingChat | null => null;

type FinishView = {
  run: () => Promise<void>;
  busy: boolean;
  error: string | null;
};

/**
 * Stamps the workspace onboarded, then opens it. Waited for: the wizard leaves
 * only once the server holds the stamp, so a refused write keeps the person on
 * the step with the reason.
 */
function useFinish(projectId: string, onFinished: () => void): FinishView {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await setWorkspaceOnboardingComplete(projectId, true);
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      forgetSignupChannel();
      onFinished();
    } catch (cause) {
      setError(t("finish.failed", { reason: errorText(cause) }));
      setBusy(false);
    }
  };
  return { run, busy, error };
}

function readProfile(project: KortixProject): OnboardingProfile {
  const metadata = project.metadata as
    { onboarding?: OnboardingProfile } | null | undefined;
  return metadata?.onboarding ?? {};
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The step's footer: Back on the left, the forward action filling the rest. */
function StepFooter({
  onBack,
  busy = false,
  children,
}: {
  onBack?: () => void;
  /** A write is in flight: leaving the step now would race its answer. */
  busy?: boolean;
  children: React.ReactNode;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <div className="mt-8 flex items-center gap-2">
      {onBack ? (
        <Button
          type="button"
          variant="ghost"
          size="lg"
          className="hit-area-y-1 gap-1.5"
          disabled={busy}
          onClick={onBack}
        >
          <ArrowLeftIcon className="size-4 shrink-0" />
          {t("back")}
        </Button>
      ) : null}
      <div className="flex flex-1 justify-end gap-2">{children}</div>
    </div>
  );
}

/** Each use case's mark in the one-click list. */
const USE_CASE_ICONS: Record<OnboardingUseCase, Icon> = {
  founder: RocketLaunchIcon,
  engineering: CodeIcon,
  product_design: PenNibIcon,
  sales: HandshakeIcon,
  marketing: MegaphoneIcon,
  support: LifebuoyIcon,
  finance_ops: CalculatorIcon,
  hr_recruiting: UsersThreeIcon,
  other: DotsThreeIcon,
};

/**
 * One question, one click: the pick is saved and the wizard moves on. The
 * answer is saved with the workspace; skipping is fine.
 */
function ProfileStep({
  projectId,
  saved,
  onSaved,
}: {
  projectId: string;
  saved: OnboardingProfile;
  onSaved: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState<OnboardingUseCase | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pick = async (useCase: OnboardingUseCase) => {
    if (saving) return;
    setSaving(useCase);
    setError(null);
    try {
      // The answer is saved before the step moves on, and the cache takes the
      // server's copy, so a reload resumes from what the server holds.
      const updated = await setWorkspaceOnboardingProfile(
        projectId,
        profileToSave({ use_case: useCase, use_case_note: "", company_domain: "" }),
      );
      // A read already in flight would land after this and put the old row back.
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      onSaved();
    } catch (cause) {
      setError(t("profile.saveFailed", { reason: errorText(cause) }));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div
        role="group"
        aria-label={t("profile.title")}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        {useCases.map((id) => {
          const Mark = USE_CASE_ICONS[id];
          return (
            <button
              key={id}
              type="button"
              aria-pressed={saved.use_case === id}
              aria-busy={saving === id || undefined}
              disabled={saving !== null}
              onClick={() => void pick(id)}
              className={cn(
                "bg-popover text-foreground hover:bg-accent flex h-12 items-center gap-3 rounded-md border px-4 text-left text-sm transition-colors duration-fast disabled:opacity-60",
                "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
                saved.use_case === id && "border-foreground",
              )}
            >
              {saving === id ? (
                <Loading className="size-4 shrink-0" />
              ) : (
                <Mark className="text-muted-foreground size-4 shrink-0" />
              )}
              <span className="min-w-0 truncate">{t(`useCases.${id}`)}</span>
            </button>
          );
        })}
      </div>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <StepFooter>
        <Button
          type="button"
          variant="ghost"
          size="lg"
          className="hit-area-y-1"
          disabled={saving !== null}
          onClick={onSaved}
        >
          {t("skip")}
        </Button>
      </StepFooter>
    </div>
  );
}

type ModelsView = {
  loading: boolean;
  failed: boolean;
  ready: number;
  retry: () => void;
};

/**
 * How many models this viewer can run, from the model list the composer reads.
 * Not the workspace gate's open/blocked verdict: that is a navigation policy,
 * and it can open on a remembered or failed read.
 */
function useWorkspaceModels(projectId: string): ModelsView {
  const query = useQuery({
    queryKey: qk.project.modelPicker(projectId),
    queryFn: () => getWorkspaceModelPicker(projectId),
    ...contract("config"),
    retry: false,
    // A model connected in the provider dialog or in another tab shows up here.
    refetchInterval: (current) =>
      current.state.data &&
      !flattenCatalog(current.state.data).some(isRunnableModel)
        ? 10_000
        : false,
  });
  return {
    loading: query.isLoading,
    failed: query.isError,
    ready: query.data
      ? flattenCatalog(query.data).filter(isRunnableModel).length
      : 0,
    retry: () => void query.refetch(),
  };
}

function ModelStep({
  projectId,
  models,
  onNext,
  onBack,
}: {
  projectId: string;
  models: ModelsView;
  onNext: () => void;
  onBack?: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const { openConnectProvider, modal } = useModelConnectionGate(undefined, {
    projectId,
  });
  return (
    <div className="flex flex-col gap-5">
      {modal}
      {models.loading ? (
        <Skeleton className="h-12 w-full" />
      ) : models.failed ? (
        <Alert variant="destructive">
          <AlertDescription>{t("model.readFailed")}</AlertDescription>
          <AlertActions>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={models.retry}
            >
              {t("tryAgain")}
            </Button>
          </AlertActions>
        </Alert>
      ) : models.ready > 0 ? (
        <div className="bg-popover flex items-center gap-3 rounded-md border px-3 py-3 text-sm">
          <StatusMark done />
          <span className="text-foreground">
            {t("model.ready", { count: models.ready })}
          </span>
        </div>
      ) : (
        <>
          <ModelConnectionLayoutContext.Provider value="above">
            <ConnectPlanRows
              projectId={projectId}
              dismissible={false}
              className="sm:grid-cols-1"
            />
          </ModelConnectionLayoutContext.Provider>
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="w-full gap-1.5"
            onClick={() => openConnectProvider("providers")}
          >
            <KeyIcon className="size-4 shrink-0" />
            {t("model.addKey")}
          </Button>
        </>
      )}
      <StepFooter onBack={onBack}>
        <Button
          type="button"
          size="lg"
          className="hit-area-y-1 gap-1.5"
          onClick={onNext}
        >
          {models.ready > 0 ? t("continue") : t("skip")}
          <ArrowRightIcon className="size-4 shrink-0" />
        </Button>
      </StepFooter>
    </div>
  );
}

/** A Teams install the bot can answer in: published, or one that never publishes. */
function teamsLive(
  install: { publishState?: string | null } | null | undefined,
): boolean {
  return Boolean(install) && (install?.publishState == null || install.publishState === "published");
}

/**
 * The team chat `/signup` was told about, connected in one row. The install
 * runs in a new tab; the row reads the server's install when the person comes
 * back, so a skipped step never reads "Connected".
 */
function ChatStep({
  projectId,
  chat,
  apps,
  onNext,
  onBack,
}: {
  projectId: string;
  chat: OnboardingChat;
  apps: AppsView;
  onNext: () => void;
  onBack?: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const teams = useTeamsInstall(chat === "teams" ? projectId : null);
  const refetchTeams = teams.refetch;
  useEffect(() => {
    if (chat !== "teams") return;
    const onFocus = () => void refetchTeams();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [chat, refetchTeams]);

  const done = chat === "slack" ? apps.slackInstalled : teamsLive(teams.data);
  const brand = chat === "teams" ? "Teams" : "Slack";
  // Slack's one-click install where this server has the Slack app; otherwise
  // the Channels page, which holds every other way to connect.
  const installUrl = chat === "slack" ? apps.slackInstallUrl : null;
  const label = installUrl
    ? t("chat.add", { channel: brand })
    : t("chat.setUp", { channel: brand });
  const Mark = chat === "teams" ? MicrosoftTeams : Slack;

  return (
    <div className="flex flex-col gap-5">
      <ul className="flex flex-col gap-3">
        <AppRow
          logo={
            <span aria-hidden className="flex size-8 shrink-0 items-center justify-center">
              <Mark className="size-6" />
            </span>
          }
          name={chat === "teams" ? t("chat.teams") : "Slack"}
          meta={t("chat.meta")}
          done={done}
          action={
            <Button asChild variant="outline" size="sm">
              {installUrl ? (
                <a href={installUrl} target="_blank" rel="noopener noreferrer">
                  {label}
                </a>
              ) : (
                <UiLink
                  href={`/workspaces/${projectId}/admin/connectors?scope=channels`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {label}
                </UiLink>
              )}
            </Button>
          }
        />
      </ul>
      <StepFooter onBack={onBack}>
        <Button type="button" size="lg" className="hit-area-y-1 gap-1.5" onClick={onNext}>
          {done ? t("continue") : t("skip")}
          <ArrowRightIcon className="size-4 shrink-0" />
        </Button>
      </StepFooter>
    </div>
  );
}

type AppsView = {
  loading: boolean;
  failed: boolean;
  connectors: AdminConnector[];
  slackInstalled: boolean;
  slackInstallUrl: string | null;
  connected: number;
  refresh: () => void;
};

/** The workspace's connectors and its Slack install, from the Customize pages' cache entries. */
function useWorkspaceApps(projectId: string): AppsView {
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract(FRESHNESS.connectors),
    refetchOnWindowFocus: true,
  });
  const slackInstall = useQuery({
    queryKey: ["channels", "slack-install", projectId],
    queryFn: () => getSlackInstallation(projectId),
    // The install runs in another tab: the return to this one must read it,
    // whatever the host's default staleness.
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const slackMode = useQuery({
    queryKey: ["channels", "slack-mode", projectId],
    queryFn: () => getSlackMode(projectId),
  });
  const connectors = connectorsQuery.data?.connectors ?? [];
  const slackInstalled = Boolean(slackInstall.data);
  const connectedApps = new Set(connectors.filter((connector) => connectorState(connector) === "connected").map((connector) => connector.name.trim().toLowerCase()));
  if (slackInstalled) connectedApps.add("slack");
  return {
    loading: connectorsQuery.isLoading || slackInstall.isLoading,
    failed: connectorsQuery.isError || slackInstall.isError,
    connectors,
    slackInstalled,
    slackInstallUrl: slackMode.data?.oauth_available
      ? slackMode.data.install_url
      : null,
    connected: connectedApps.size,
    refresh: () => {
      void connectorsQuery.refetch();
      void slackInstall.refetch();
    },
  };
}

function connectorState(
  connector: AdminConnector | undefined,
): "connected" | "missing" | "needs_account" {
  if (!connector) return "missing";
  const state = connectorDerivedState(connector);
  return state === "connected" ||
    (state === null && connector.status === "active")
    ? "connected"
    : "needs_account";
}

function AppsStep({ projectId, apps, selected, onSelected, setup = false, finish, onNext, onBack }: {
  projectId: string;
  apps: AppsView;
  selected: CatalogEntry[];
  onSelected: (entries: CatalogEntry[]) => void;
  setup?: boolean;
  /** The last step's Continue opens the workspace through this. */
  finish: FinishView;
  onNext: () => void;
  onBack?: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const [search, setSearch] = useState("");
  const catalog = useCatalog(projectId, search, { enabled: !setup });
  const installedDetails = useQueries({
    queries: selected.map((entry) => ({
      queryKey: ["onboarding-installed", projectId, entry.connector.id, apps.connectors],
      queryFn: () => getDiscoverConnector(projectId, entry.connector.id),
      enabled: setup && entry.connector.kind !== "kortix",
      staleTime: 0,
    })),
  });
  const selectedKeys = new Set(selected.map((entry) => entry.key));
  const toggle = (entry: CatalogEntry) => onSelected(selectedKeys.has(entry.key)
    ? selected.filter((item) => item.key !== entry.key) : [...selected, entry]);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [failures, setFailures] = useState<Record<string, string>>({});
  // The connector slug a first attempt chose, so a retry reuses the connector
  // it created instead of adding a second one.
  const chosenSlugs = useRef<Record<string, string>>({});

  // The server's installed profiles of a selected app (refreshed by
  // connector changes), matched by kind: never a profile that only shares its name.
  const installedConnectors = (entry: CatalogEntry, index: number) => {
    const installed = installedDetails[index]?.data?.installed ?? entry.connector.installed ?? [];
    return apps.connectors.filter((connector) =>
      connector.provider === entry.connector.kind && installed.includes(connector.slug));
  };

  const connect = (app: OnboardingApp, existing: AdminConnector | undefined) => {
    if (connecting) return;
    const slug =
      existing?.slug ??
      connectionSlugFor(
        app,
        chosenSlugs.current[app.slug],
        apps.connectors.map((connector) => connector.slug),
      );
    chosenSlugs.current[app.slug] = slug;
    setConnecting(app.slug);
    setFailures(({ [app.slug]: _dropped, ...rest }) => rest);
    connectApp(
      {
        projectId,
        app: { slug: app.slug, name: app.name, provider: "composio" },
        connectorSlug: slug,
        created: Boolean(existing),
      },
      undefined,
      apps.refresh,
    )
      .catch((cause: unknown) => {
        const message = errorText(cause);
        // Closing the popup is the person changing their mind, not a failure.
        if (!/popup closed/i.test(message))
          setFailures((current) => ({ ...current, [app.slug]: message }));
      })
      .finally(() => {
        setConnecting(null);
        apps.refresh();
      });
  };

  return (
    <div className="flex flex-col gap-5">
      {apps.failed ? <Alert variant="destructive"><AlertDescription>{t("apps.readFailed")}</AlertDescription>
        <AlertActions><Button onClick={apps.refresh} variant="outline">{t("tryAgain")}</Button></AlertActions></Alert> : null}
      {!setup ? <>
        <Input aria-label={t("apps.search")} placeholder={t("apps.search")}
          value={search} onChange={(event) => setSearch(event.target.value)} />
        <div className="max-h-96 overflow-y-auto rounded-md border p-3">
        <ConnectorBrowse state={catalog} connectedKeys={connectedCatalogKeys(apps.connectors)}
          hrefFor={(entry) => appHref(projectId, appRefFromEntry(entry))}
          install={{ ready: !apps.loading, canWrite: false, pendingKey: null, onInstall: () => {} }}
          selection={{ keys: selectedKeys, onToggle: toggle }}
          emptyTitle={t("apps.noResults")} emptyDescription={t("apps.more")} />
        </div>
      </> : <ul className="flex flex-col gap-3">
        {selected.map((entry, index) => {
          const app = entry.connector.composio ?? entry;
          const managed = entry.connector.kind === "composio";
          const slack = entry.connector.kind === "kortix" && entry.slug === "slack";
          const installed = installedConnectors(entry, index);
          const done = slack ? apps.slackInstalled
            : installed.some((connector) => connectorState(connector) === "connected");
          return <AppRow key={entry.key} name={entry.name} meta={entry.description ?? entry.name}
            logo={<ConnectorLogo source={{ icon: entry.icon }} size="md" />}
            done={done} error={failures[app.slug]}
            action={managed ? <Button type="button" variant="outline" size="sm"
              disabled={connecting !== null} aria-busy={connecting === app.slug || undefined}
              aria-label={t("apps.connectName", { name: entry.name })} onClick={() => connect(app, installed[0])}>
              {connecting === app.slug ? <Loading className="size-4 shrink-0" /> : null}{t("apps.connect")}
            </Button> : <Button asChild variant="outline" size="sm"><UiLink target="_blank" rel="noopener noreferrer"
              href={slack && apps.slackInstallUrl ? apps.slackInstallUrl : appHref(projectId, appRefFromEntry(entry))}>
              {t("apps.connect")}</UiLink></Button>} />;
        })}
      </ul>}
      <p className="text-muted-foreground text-xs text-pretty">
        {t("apps.more")}{" "}
        <UiLink
          href={`/workspaces/${projectId}/admin/connectors`}
          className="text-foreground underline underline-offset-2"
        >
          {t("apps.browse")}
        </UiLink>
      </p>
      {finish.error ? (
        <Alert variant="destructive">
          <AlertDescription>{finish.error}</AlertDescription>
        </Alert>
      ) : null}
      <StepFooter onBack={onBack} busy={finish.busy}>
        <Button
          type="button"
          size="lg"
          className="hit-area-y-1 gap-1.5"
          disabled={finish.busy}
          aria-busy={finish.busy || undefined}
          onClick={onNext}
        >
          {finish.busy ? <Loading className="size-4 shrink-0" /> : null}
          {!setup && selected.length > 0 ? t("continue") : t("finish.cta")}
          {finish.busy ? null : <ArrowRightIcon className="size-4 shrink-0" />}
        </Button>
      </StepFooter>
    </div>
  );
}

function AppRow({
  logo,
  name,
  meta,
  done,
  error,
  action,
}: {
  logo: React.ReactNode;
  name: string;
  meta: string;
  done: boolean;
  error?: string;
  action: React.ReactNode;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <li className="bg-popover flex min-h-20 items-center gap-3 rounded-md border px-4 py-4">
      {logo}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-foreground truncate text-sm">{name}</span>
        <span
          role={error ? "alert" : undefined}
          className={cn(
            "text-pretty text-xs",
            error ? "text-kortix-red" : "text-muted-foreground",
          )}
          title={error}
        >
          {error ?? meta}
        </span>
      </div>
      {done ? (
        <span role="status" className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
          <StatusMark done />
          {t("connected")}
        </span>
      ) : (
        action
      )}
    </li>
  );
}

/** Done: the green check. Not done: an empty dashed ring, never a check. */
function StatusMark({ done }: { done: boolean }) {
  return done ? (
    <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
  ) : (
    <span
      aria-hidden
      className="border-muted-foreground size-4 shrink-0 rounded-full border border-dashed"
    />
  );
}
