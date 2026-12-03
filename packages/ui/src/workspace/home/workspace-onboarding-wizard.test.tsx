import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type {
  AdminConnector,
  DiscoverConnector,
  KortixProject,
  OnboardingProfile,
} from "@kortix/sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { act } from "react";

/**
 * The workspace setup wizard: every answer is a real write the wizard waits
 * for, a refused write keeps the step with its reason, and a skipped step
 * reads "Not connected" / "Skip for now", never "Connected".
 */

const browser = new Window({ url: "http://localhost" });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  HTMLElement: browser.HTMLElement,
  HTMLInputElement: browser.HTMLInputElement,
  Element: browser.Element,
  Node: browser.Node,
  Event: browser.Event,
  MouseEvent: browser.MouseEvent,
  PointerEvent: browser.PointerEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

// After the globals: react-dom decides at load whether the DOM has `input` events.
const { createRoot } = await import("react-dom/client");

const PROJECT = "synthetic-workspace";
let models: Array<{ enabled: boolean; available: boolean }> = [];
/** Holds the model read open until a test resolves it. */
let modelsGate: Promise<void> | null = null;
let connectors: AdminConnector[] = [];
let extraCatalog: DiscoverConnector[] = [];
let installedProfiles: string[] | undefined;
/** The server's installed profiles per managed app id (catalog `installed`). */
let managedInstalled: Record<string, string[]> = {};
/** The workspace's Slack install and Teams install, as the server returns them. */
let slackInstallation: unknown = null;
let teamsInstallation: { publishState?: string | null } | null = null;
const catalog = (): DiscoverConnector[] => [
  ...extraCatalog,
  ...["GitHub", "Gmail", "Notion", "Figma"].map((name): DiscoverConnector => ({ id: name.toLowerCase(), slug: name.toLowerCase(), name, kind: "composio", description: null, url: null, icon: null, domain: "example.test", categories: [], feeds: [], popularity: null, installed: managedInstalled[name.toLowerCase()] ?? [] })),
];
const saveProfile = mock(async (_id: string, profile: OnboardingProfile) =>
  project({ onboarding: profile }),
);
const stamp = mock(async (_id: string, _completed: boolean) =>
  project({ onboarding_completed_at: "2026-11-27T00:00:00Z" }),
);
const connectApp = mock(
  async (_input: unknown, _deps?: unknown, _onCreated?: () => void) => {},
);

function project(metadata: Record<string, unknown>): KortixProject {
  return {
    id: PROJECT,
    account_id: "synthetic-account",
    metadata,
  } as unknown as KortixProject;
}

const sdk = await import("@kortix/sdk");
mock.module("@kortix/sdk", () => ({
  ...sdk,
  setWorkspaceOnboardingProfile: saveProfile,
  setWorkspaceOnboardingComplete: stamp,
  getWorkspaceModelPicker: async () => {
    await modelsGate;
    return { models };
  },
  listConnectors: async () => ({ connectors }),
  listDiscoverConnectors: async () => ({ items: catalog(), hasMore: false }),
  listDiscoverSections: async () => ({ popular: [], categories: [], sections: [] }),
  listConnectToolkits: async (_id: string, query: { q?: string }) => ({ provider: 'composio', toolkits: query.q === 'Slack' ? [{ slug: 'Slack', name: 'Slack', connected: false, isNoAuth: false, logo: null }] : query.q === 'Figma' ? [{ slug: 'figma', name: 'Figma', connected: false, isNoAuth: false, logo: null }] : [], hasMore: false }),
  getDiscoverConnector: async (_id: string, id: string) => ({ item: catalog().find((item) => item.id === id), variants: [], installed: installedProfiles ?? catalog().find((item) => item.id === id)?.installed }),
  getSlackInstallation: async () => slackInstallation,
  getSlackMode: async () => ({
    oauth_available: true,
    install_url: "https://slack.test/install",
  }),
}));
const sdkReact = await import("@kortix/sdk/react");
mock.module("@kortix/sdk/react", () => ({
  ...sdkReact,
  useTeamsInstall: () => ({ data: teamsInstallation, refetch: async () => {} }),
}));
const gate = await import("../../session/models/use-workspace-model-gate");
mock.module("../../session/models/use-workspace-model-gate", () => ({
  ...gate,
  flattenCatalog: (catalog: { models: typeof models }) => catalog.models,
}));
const connection =
  await import("../../session/models/use-model-connection-gate");
mock.module("../../session/models/use-model-connection-gate", () => ({
  ...connection,
  useModelConnectionGate: () => ({
    openConnectProvider: () => {},
    modal: null,
  }),
}));
const offer = await import("../../session/models/subscription-offer");
mock.module("../../session/models/subscription-offer", () => ({
  ...offer,
  ConnectPlanRows: () => null,
}));
const connect = await import("../projects/onboarding/connect-app");
mock.module("../projects/onboarding/connect-app", () => ({
  ...connect,
  connectApp,
}));

// The entrance animation is motion's; happy-dom cancels it with an AbortError.
const primitives = await import("../../internal/auth/auth-primitives");
mock.module("../../internal/auth/auth-primitives", () => ({
  ...primitives,
  Rise: ({ children }: { children: React.ReactNode }) => children,
}));

const { WorkspaceOnboardingWizard } =
  await import("./workspace-onboarding-wizard");
const { TestUiHost } = await import("../../test-utils/ui-host");
const { IntlTestProvider } = await import("../../test-utils/intl");
const { defaultUiMessages } = await import("../../i18n");

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
const onFinished = mock(() => {});
let renderedClient: QueryClient;

async function render(saved: OnboardingProfile = {}, projectId = PROJECT) {
  renderedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={
          renderedClient
        }
      >
        <IntlTestProvider
          locale="en"
          messages={defaultUiMessages}
          onError={() => {}}
        >
          <TestUiHost viewerId="synthetic-user">
            <WorkspaceOnboardingWizard
              projectId={projectId}
              project={{ ...project({ onboarding: saved }), project_id: projectId }}
              onFinished={onFinished}
            />
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

const settle = () =>
  act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
const heading = () => host.querySelector("h1")?.textContent;
const text = () => host.textContent ?? "";
const button = (name: string) =>
  Array.from(host.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") ?? document.getElementById(b.getAttribute("aria-labelledby") ?? "")?.textContent ?? b.textContent) === name,
  );
const click = async (name: string) => {
  const target = button(name);
  if (!target)
    throw new Error(
      `no button "${name}" in: ${Array.from(host.querySelectorAll("button"))
        .map((b) => b.textContent)
        .join(" | ")}`,
    );
  await act(async () => target.click());
  await settle();
};
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    // React tracks the last value it saw; the prototype setter bypasses that
    // tracker, so the input event reads as a change.
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(input),
      "value",
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(
      new browser.Event("input", { bubbles: true }) as unknown as Event,
    );
    input.dispatchEvent(
      new browser.Event("change", { bubbles: true }) as unknown as Event,
    );
  });
}

afterEach(async () => {
  await act(async () => root.render(null));
  models = [];
  modelsGate = null;
  connectors = [];
  extraCatalog = [];
  installedProfiles = undefined;
  managedInstalled = {};
  slackInstallation = null;
  teamsInstallation = null;
  window.localStorage.clear();
  saveProfile.mockClear();
  stamp.mockClear();
  connectApp.mockClear();
  onFinished.mockClear();
});
afterAll(async () => {
  await act(async () => root.unmount());
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const progress = () =>
  host.querySelector('[role="progressbar"]')?.getAttribute("aria-label");
const link = (name: string) =>
  Array.from(host.querySelectorAll("a")).find((a) => a.textContent === name);

test("a new workspace starts on the profile; one pick saves it and moves on", async () => {
  await render();
  expect(heading()).toBe("What will you use Kortix for?");
  expect(button("Skip for now")).toBeDefined();
  expect(progress()).toBe("Step 1 of 3");

  await click("Engineering");

  expect(saveProfile).toHaveBeenCalledWith(PROJECT, { use_case: "engineering" });
  expect(heading()).toBe("Connect a model");
  expect(progress()).toBe("Step 2 of 3");
});

test("a model read that lands while the profile saves still skips the model step", async () => {
  models = [{ enabled: true, available: true }];
  let releaseModels = () => {};
  modelsGate = new Promise((resolve) => (releaseModels = resolve));
  let releaseSave = () => {};
  saveProfile.mockImplementationOnce(async (_id, profile) => {
    await new Promise<void>((resolve) => (releaseSave = resolve));
    return project({ onboarding: profile });
  });
  await render();

  await click("Engineering");
  await act(async () => releaseModels());
  await settle();
  await act(async () => releaseSave());
  await settle();

  expect(heading()).toBe("Bring your tools");
});

test("switching workspace resets the step and the selected apps", async () => {
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await click("GitHub");
  await click("Continue");
  expect(heading()).toBe("Set up your selected apps");

  await render({}, "synthetic-second-workspace");
  expect(heading()).toBe("What will you use Kortix for?");
  expect(progress()).toBe("Step 1 of 3");
  await click("Skip for now");
  await click("Skip for now");
  expect(heading()).toBe("Bring your tools");
  expect(host.querySelector('[aria-label="Select GitHub"]')?.getAttribute("data-state")).toBe("unchecked");
  expect(button("Open workspace")).toBeDefined();
  expect(connectApp).not.toHaveBeenCalled();
});

test("a refused profile save keeps the step and shows the reason", async () => {
  saveProfile.mockImplementationOnce(async () => {
    throw new Error("You cannot change this workspace.");
  });
  await render();
  await click("Sales");

  expect(heading()).toBe("What will you use Kortix for?");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "Your answers were not saved. You cannot change this workspace.",
  );
});

test("a saved use case resumes on the model step; nothing connected reads as skipped, never connected", async () => {
  await render({ use_case: "founder" });
  expect(heading()).toBe("Connect a model");
  expect(text()).not.toContain("models ready");
  await click("Skip for now");

  expect(heading()).toBe("Bring your tools");
  expect(text()).not.toContain("Connected");
  expect(button("Open workspace")).toBeDefined();
  expect(stamp).not.toHaveBeenCalled();
});

test("a runnable model skips the model step; a connected app reads as connected", async () => {
  models = [
    { enabled: true, available: true },
    { enabled: true, available: false },
  ];
  connectors = [
    {
      slug: "github-a1",
      name: "GitHub",
      provider: "composio",
      status: "active",
      state: "connected",
    } as AdminConnector,
  ];
  managedInstalled = { github: ["github-a1"] };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Bring your tools");
  expect(progress()).toBe("Step 2 of 2");
  // The skip lands after the model read; the catalog read starts then.
  for (let attempt = 0; attempt < 20 && !button("GitHub"); attempt++) await settle();
  await click("GitHub");
  expect(progress()).toBe("Step 2 of 3");
  await click("Continue");
  expect(heading()).toBe("Set up your selected apps");
  expect(text()).toContain("Connected");
  await click("Back");
  await click("Back");
  expect(heading()).toBe("What will you use Kortix for?");
});

test("Slack picked on /signup adds one chat step with the one-click install; skipping it reads as not connected", async () => {
  window.localStorage.setItem("kortix:signup-channel", "slack");
  await render({ use_case: "founder" });
  expect(heading()).toBe("Connect a model");
  expect(progress()).toBe("Step 2 of 4");
  await click("Skip for now");

  expect(heading()).toBe("Add Kortix to Slack");
  const install = link("Add to Slack");
  expect(install?.getAttribute("href")).toBe("https://slack.test/install");
  expect(install?.getAttribute("target")).toBe("_blank");
  expect(text()).not.toContain("Connected");
  await click("Skip for now");
  expect(heading()).toBe("Bring your tools");
});

test("a runnable model resumes on the chat step, and an installed Slack reads as connected", async () => {
  window.localStorage.setItem("kortix:signup-channel", "slack");
  models = [{ enabled: true, available: true }];
  slackInstallation = { team_id: "synthetic-team" };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Add Kortix to Slack");
  expect(host.querySelector('li [role="status"]')?.textContent).toBe("Connected");
  await click("Continue");
  expect(heading()).toBe("Bring your tools");
});

test("Teams picked on /signup links to the Channels page until its install is live", async () => {
  window.localStorage.setItem("kortix:signup-channel", "teams");
  models = [{ enabled: true, available: true }];
  teamsInstallation = { publishState: "pending" };
  await render({ use_case: "founder" });
  expect(heading()).toBe("Add Kortix to Microsoft Teams");
  expect(link("Set up Teams")?.getAttribute("href")).toBe(
    `/workspaces/${PROJECT}/admin/connectors?scope=channels`,
  );
  expect(text()).not.toContain("Connected");

  teamsInstallation = { publishState: "published" };
  await render({ use_case: "founder" });
  expect(host.querySelector('li [role="status"]')?.textContent).toBe("Connected");
});

test("email or solo on /signup adds no chat step", async () => {
  window.localStorage.setItem("kortix:signup-channel", "email");
  await render({ use_case: "founder" });
  expect(progress()).toBe("Step 2 of 3");
  await click("Skip for now");
  expect(heading()).toBe("Bring your tools");
});

test("finishing waits for the stamp: a refused stamp keeps the wizard open with the reason", async () => {
  stamp.mockImplementationOnce(async () => {
    throw new Error("Network error");
  });
  await render({ use_case: "founder" });
  await click("Skip for now");
  await click("Open workspace");

  expect(stamp).toHaveBeenCalledWith(PROJECT, true);
  expect(onFinished).not.toHaveBeenCalled();
  const alerts = Array.from(host.querySelectorAll('[role="alert"]')).map(
    (alert) => alert.textContent,
  );
  expect(alerts).toContain("Setup could not be finished. Network error");

  await click("Open workspace");
  expect(stamp).toHaveBeenCalledTimes(2);
  expect(onFinished).toHaveBeenCalledTimes(1);
});

test("while the stamp is in flight Back is disabled, so a late answer cannot pull the person off another step", async () => {
  let resolveStamp!: (value: KortixProject) => void;
  stamp.mockImplementationOnce(
    () => new Promise<KortixProject>((resolve) => (resolveStamp = resolve)),
  );
  await render({ use_case: "founder" });
  await click("Skip for now");
  await click("Open workspace");

  expect(button("Back")?.disabled).toBe(true);
  expect(button("Open workspace")?.getAttribute("aria-busy")).toBe("true");
  expect(onFinished).not.toHaveBeenCalled();

  await act(async () =>
    resolveStamp(project({ onboarding_completed_at: "2026-11-27T00:00:00Z" })),
  );
  await settle();
  expect(onFinished).toHaveBeenCalledTimes(1);
});

test("a profile saved with only a team size resumes past the profile", async () => {
  await render({ company_size: "51-200" });
  expect(heading()).toBe("Connect a model");
  await click("Back");
  expect(heading()).toBe("What will you use Kortix for?");
});

test("selecting an app does not authorize it; setup contains only selected apps and Back preserves choices", async () => {
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await click("GitHub");
  expect(connectApp).not.toHaveBeenCalled();
  await click("Continue");
  expect(heading()).toBe("Set up your selected apps");
  expect(button("Connect GitHub")).toBeDefined();
  expect(button("Connect Gmail")).toBeUndefined();
  await click("Connect GitHub");
  expect(connectApp).toHaveBeenCalledTimes(1);
  await click("Back");
  expect(host.querySelector('[aria-label="Select GitHub"]')?.getAttribute("data-state")).toBe("checked");
  await click("GitHub");
  expect(button("Continue")).toBeUndefined();
  expect(button("Open workspace")).toBeDefined();
});

for (const match of ["other-kind", "other-profile", "needs-auth", "connected"] as const) {
  test(`MCP setup uses its installed profile and kind: ${match}`, async () => {
    extraCatalog = [{
      id: "synthetic-mcp", slug: "github-mcp", name: "GitHub MCP", kind: "mcp",
      description: null, url: null, icon: null, domain: "example.test",
      categories: [], feeds: [], popularity: null, installed: ["github-mcp-a1"],
    }];
    connectors = [{
      slug: match === "other-profile" ? "other-github" : "github-mcp-a1",
      name: "GitHub MCP", provider: match === "other-kind" ? "composio" : "mcp",
      status: match === "needs-auth" ? "needs_auth" : "active",
      state: match === "needs-auth" ? "needs_account" : "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: match !== "needs-auth",
    }];
    await render({ use_case: "engineering" });
    await click("Skip for now");
    await click("GitHub MCP");
    await click("Continue");
    expect(heading()).toBe("Set up your selected apps");
    const row = Array.from(host.querySelectorAll("li")).find((item) => item.textContent?.includes("GitHub MCP"));
    expect(row).toBeDefined();
    expect(row?.querySelector('[role="status"]')?.textContent ?? null).toBe(match === "connected" ? "Connected" : null);
    expect(row?.querySelector('a[target="_blank"]') !== null).toBe(match !== "connected");
    expect(connectApp).not.toHaveBeenCalled();
  });
}

test("MCP setup refreshes installation identity after a new profile arrives", async () => {
  extraCatalog = [{ id: "fresh-mcp", slug: "fresh-mcp", name: "Fresh MCP", kind: "mcp", description: null, url: null, icon: null, domain: "example.test", categories: [], feeds: [], popularity: null, installed: [] }];
  await render({ use_case: "engineering" });
  await click("Skip for now");
  await click("Fresh MCP");
  await click("Continue");
  expect(text()).not.toContain("Connected");
  installedProfiles = ["fresh-profile"];
  connectors = [{ slug: "fresh-profile", name: "Renamed profile", provider: "mcp", status: "active", state: "connected", credentialMode: "shared", authorizationStrategy: "project", sensitive: false, actions: [], authSecret: null, secretSet: true }];
  await act(async () => { await renderedClient.invalidateQueries(); });
  for (let attempt = 0; attempt < 20 && !host.querySelector('li [role="status"]'); attempt++) await settle();
  expect(heading()).toBe("Set up your selected apps");
  expect(host.querySelector('li [role="status"]')?.textContent).toBe("Connected");
});

for (const match of ["same-name-other-app", "renamed-installed", "installed-needs-auth"] as const) {
  test(`managed setup uses the server-installed profile, not the name: ${match}`, async () => {
    const installed = match !== "same-name-other-app";
    connectors = [{
      slug: installed ? "work-github" : "slack-x1",
      name: installed ? "Work code" : "GitHub",
      provider: "composio",
      status: match === "installed-needs-auth" ? "needs_auth" : "active",
      state: match === "installed-needs-auth" ? "needs_account" : "connected",
      credentialMode: "shared", authorizationStrategy: "project",
      sensitive: false, actions: [], authSecret: null, secretSet: true,
    }];
    if (installed) managedInstalled = { github: ["work-github"] };
    await render({ use_case: "engineering" });
    await click("Skip for now");
    await click("GitHub");
    await click("Continue");
    expect(heading()).toBe("Set up your selected apps");
    const row = Array.from(host.querySelectorAll("li")).find((item) => item.textContent?.includes("GitHub"));
    expect(row?.querySelector('[role="status"]')?.textContent ?? null).toBe(match === "renamed-installed" ? "Connected" : null);
    if (match === "renamed-installed") return;
    await click("Connect GitHub");
    const input = connectApp.mock.calls[0]?.[0] as { connectorSlug: string; created: boolean };
    // An installed profile is reused; a same-name profile of another app is never taken over.
    expect(input.created).toBe(installed);
    if (installed) expect(input.connectorSlug).toBe("work-github");
    else expect(input.connectorSlug).not.toBe("slack-x1");
  });
}
