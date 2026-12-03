"use client";

import {
  ArrowUpIcon,
  BookBookmarkIcon,
  ChatsCircleIcon,
  FileTextIcon,
  FolderSimpleIcon,
  GitBranchIcon,
  HashIcon,
  GitPullRequestIcon,
  LightningIcon,
} from "@phosphor-icons/react";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

import { AgentMarkGlyph, agentMarkVars } from "../../internal/components/agent-mark";
import { Email } from "../../internal/icons/email";
import { Github } from "../../internal/icons/github";
import { MicrosoftTeams } from "../../internal/icons/microsoft-teams";
import { Slack } from "../../internal/icons/slack";
import { SolidCheckIcon } from "../../internal/icons/solid-check-icon";
import { cn } from "../../internal/lib/utils";

/**
 * The product shots of the `/signup` explanation: miniature Kortix screens,
 * one per step. Product diagrams, not screenshots of a real workspace: no real
 * names, and real words only on what the step is about; the rest is filler.
 *
 * Every scene is drawn at one design size and scaled to the column, never
 * below 3/4 (a narrower column crops the scene's sides instead). The hero
 * window sits a gutter from the top and the right, runs off the bottom, and
 * fades out at its foot into the page, so no real word or control is ever cut.
 * One satellite card straddles the window's left edge, over its sidebar,
 * never over its content.
 */
export type OnboardingArtKind =
  | "alone"
  | "workspace"
  | "tools"
  | "work"
  | "framework"
  | "home";

/** The words a scene prints, translated by the host. */
export type OnboardingArtLabels = Record<
  | "workspace"
  | "chat"
  | "pasted"
  | "sessions"
  | "agents"
  | "skills"
  | "memory"
  | "launch"
  | "slackAsk"
  | "toolsTitle"
  | "toolsAsk"
  | "apps"
  | "changeTitle"
  | "changeMeta"
  | "review"
  | "approve"
  | "homeTitle"
  | "homeAsk"
  | "aloneReply"
  | "launchReply"
  | "toolGmail"
  | "toolHubspot"
  | "toolSlack"
  | "toolsDone",
  string
>;

/**
 * The chat app the team picked on the first screen. With one, the steps about
 * working together draw that app's own screen: the team asks in their channel
 * and the agent answers there. Without one (just me), the Kortix screens draw.
 */
export type OnboardingArtChannel = "slack" | "teams" | "email";

const DESIGN = { width: 720, height: 340 } as const;
/** The one agent every scene shows: its pixel mark draws on a blue tile. */
const AGENT = "sales";

/** File, channel and command names the scenes draw. Names, not copy: never translated. */
const NAMES = {
  pdf: "pipeline.pdf",
  plan: "launch-plan.md",
  channel: "#launch",
  followUps: "follow-ups.md",
  report: "reports/pipeline.md",
  manifest: "kortix.yaml",
  push: "git push",
  /** The name the agent posts under in a chat app. */
  bot: "Kortix",
  sales: "#sales",
} as const;
const GUTTER = 24;
/** The hero window: a gutter from the top and the right, past the left satellite, off the bottom. */
const HERO = { x: 140, y: GUTTER, w: 556, h: 380 } as const;
/** Clears the satellite that straddles the hero's left edge. */
const PAST_SATELLITE = "pl-28";

export function OnboardingArt({
  kind,
  labels,
  channel,
  height = DESIGN.height,
  className,
}: {
  /** Merged into the stage: a caller may cap its width (the scale follows). */
  className?: string;
  kind: OnboardingArtKind;
  labels: OnboardingArtLabels;
  /** The team's chat app: the steps about working together draw it. */
  channel?: OnboardingArtChannel | null;
  /** The crop's height in design pixels: shorter where a form sits under the art. */
  height?: number;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number>(DESIGN.width);
  useLayoutEffect(() => {
    const node = frame.current;
    if (!node) return;
    const fit = () => setWidth(node.clientWidth);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // A phone column gets its own layout, not a squeeze: no satellite, and the
  // scene's focus window scaled to fit the column whole.
  const compact = width < COMPACT_BELOW;
  const focus = FOCUS[kind];
  const scale = compact
    ? Math.min(1, width / (focus.w + 2 * COMPACT_GUTTER))
    : Math.min(1, Math.max(0.75, width / DESIGN.width));
  const center = compact ? focus.x + focus.w / 2 : DESIGN.width / 2;
  // Every scene's stage is one height at a given width, so the text and
  // buttons under it never move between steps; a narrower focus crops.
  const stageScale = compact ? Math.min(1, width / (HERO.w + 2 * COMPACT_GUTTER)) : scale;

  return (
    <div
      ref={frame}
      aria-hidden
      className={cn("relative mx-auto w-full max-w-3xl overflow-hidden select-none", className)}
      style={{ height: height * stageScale, ...FOOT_FADE }}
    >
      <div
        className="absolute top-0 left-0"
        style={{
          width: DESIGN.width,
          height: DESIGN.height,
          transform: `translateX(${width / 2 - center * scale}px) scale(${scale})`,
          transformOrigin: "0 0",
        }}
      >
        <Compact.Provider value={compact}>
        {kind === "alone" ? (
          <AloneScene labels={labels} />
        ) : kind === "workspace" ? (
          channel ? <ChannelWorkspaceScene channel={channel} labels={labels} /> : <WorkspaceScene labels={labels} />
        ) : kind === "tools" ? (
          channel ? <ChannelToolsScene channel={channel} labels={labels} /> : <ToolsScene labels={labels} />
        ) : kind === "work" ? (
          channel ? <ChannelWorkScene channel={channel} labels={labels} /> : <WorkScene labels={labels} />
        ) : kind === "framework" ? (
          <FrameworkScene />
        ) : (
          <HomeScene labels={labels} />
        )}
        </Compact.Provider>
      </div>
    </div>
  );
}

/** One straight ramp from the scene to the page colour over the stage's last 96px. */
const FOOT_FADE: CSSProperties = {
  maskImage: "linear-gradient(to bottom, black calc(100% - 96px), transparent)",
  WebkitMaskImage: "linear-gradient(to bottom, black calc(100% - 96px), transparent)",
};

/** Below this stage width the compact layout draws. */
const COMPACT_BELOW = 560;
const COMPACT_GUTTER = 16;
/** Compact: the band of the design each scene keeps whole. */
const COMPACT_HOME = { x: 120, w: 480 } as const;
const FOCUS: Record<OnboardingArtKind, { x: number; w: number }> = {
  alone: { x: 120, w: 480 },
  workspace: HERO,
  tools: HERO,
  work: HERO,
  framework: HERO,
  home: COMPACT_HOME,
};
const Compact = createContext(false);

// ─── Parts ──────────────────────────────────────────────────────────────────

type Box = { x: number; y: number; w: number; h?: number };
const at = ({ x, y, w, h }: Box): CSSProperties => ({ left: x, top: y, width: w, height: h });

/** A Kortix window: hairline, desktop title bar, content below. */
function Window({
  box,
  title,
  trailing,
  quiet = false,
  children,
}: {
  box: Box;
  title?: ReactNode;
  trailing?: ReactNode;
  /** A window behind the one the step is about: lighter shadow, dimmed. */
  quiet?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "bg-popover absolute flex flex-col overflow-hidden rounded-lg border",
        quiet ? "opacity-50 shadow-xs" : "shadow-md",
      )}
      style={at(box)}
    >
      <div className="relative flex h-8 shrink-0 items-center gap-1.5 border-b px-3">
        {/* The focused window wears the desktop's own colours; one behind it stays grey. */}
        <span className={cn("size-2.5 rounded-full", quiet ? "bg-border" : "bg-kortix-red")} />
        <span className={cn("size-2.5 rounded-full", quiet ? "bg-border" : "bg-kortix-yellow")} />
        <span className={cn("size-2.5 rounded-full", quiet ? "bg-border" : "bg-kortix-green")} />
        {title ? (
          <span className="text-muted-foreground absolute inset-x-16 truncate text-center text-xs">
            {title}
          </span>
        ) : null}
        {trailing ? <span className="ml-auto flex items-center gap-2">{trailing}</span> : null}
      </div>
      <div className="relative flex min-h-0 flex-1">{children}</div>
    </div>
  );
}

/** A card resting on the hero window, half over its sidebar. */
function Satellite({ box, className, children }: { box: Box; className?: string; children: ReactNode }) {
  if (useContext(Compact)) return null;
  return (
    <div
      className={cn("bg-popover absolute flex flex-col rounded-lg border p-3 shadow-md", className)}
      style={at(box)}
    >
      {children}
    </div>
  );
}

/** Filler: the shape of text the scene is not about. */
function Bar({ width, strong = false }: { width: string; strong?: boolean }) {
  return (
    <span
      className={cn("block h-1.5 shrink-0 rounded-full", strong ? "bg-border" : "bg-muted")}
      style={{ width }}
    />
  );
}

const TONES = {
  blue: "bg-kortix-blue text-background",
  green: "bg-kortix-green text-background",
  orange: "bg-kortix-orange text-background",
} as const;

/** A person: an initial in their own colour. No faces, no real names. */
function Person({
  initial,
  tone,
  ring = false,
  square = false,
}: {
  initial: string;
  tone: keyof typeof TONES;
  ring?: boolean;
  /** Slack draws people as rounded squares. */
  square?: boolean;
}) {
  return (
    <span
      className={cn(
        "flex size-6 shrink-0 items-center justify-center text-xs font-medium",
        square ? "rounded-md" : "rounded-full",
        TONES[tone],
        ring && "ring-popover ring-2",
      )}
    >
      {initial}
    </span>
  );
}

/** An agent: its pixel mark on its tile, as everywhere in Kortix. */
function Agent({ slug = AGENT, small = false }: { slug?: string; small?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-sm bg-(--mark-tile)",
        small ? "size-5" : "size-6",
      )}
      style={agentMarkVars(slug)}
    >
      <AgentMarkGlyph slug={slug} size={14} />
    </span>
  );
}

/** A connected app's own logo. */
function AppLogo({ slug }: { slug: string }) {
  if (slug === "slack") return <Slack className="size-4" />;
  if (slug === "github") return <Github className="size-4" />;
  return (
    <img
      src={`https://logos.composio.dev/api/${slug}`}
      alt=""
      loading="lazy"
      className="size-4 object-contain"
      onError={(event) => {
        event.currentTarget.style.visibility = "hidden";
      }}
    />
  );
}

/** A file as Kortix shows it: its type's colour on the icon, the name beside it. */
function FileChip({ name, className }: { name: string; className?: string }) {
  const tone = name.endsWith(".pdf") ? "text-kortix-red" : "text-kortix-blue";
  return (
    <span
      className={cn(
        "bg-popover text-foreground flex h-7 items-center gap-1.5 self-start rounded-md border px-2 text-xs",
        className,
      )}
    >
      <FileTextIcon weight="fill" className={cn("size-3.5 shrink-0", tone)} />
      {name}
    </span>
  );
}

/** The left column of a Kortix window: the workspace, its pages, its sessions. */
/** `rows` cuts the page list short where a satellite would cover a label. */
function Sidebar({ labels, rows = 4 }: { labels: OnboardingArtLabels; rows?: number }) {
  const pages = [
    { id: "sessions", label: labels.sessions, icon: <ChatsCircleIcon weight="fill" className="size-3.5" /> },
    { id: "agents", label: labels.agents, icon: <Agent small /> },
    { id: "skills", label: labels.skills, icon: <LightningIcon weight="fill" className="size-3.5" /> },
    { id: "memory", label: labels.memory, icon: <BookBookmarkIcon weight="fill" className="size-3.5" /> },
  ];
  return (
    <div className="bg-background flex w-36 shrink-0 flex-col gap-1 border-r p-2">
      <span className="text-foreground truncate px-2 pt-1 pb-2 text-xs font-medium">{labels.workspace}</span>
      {pages.slice(0, rows).map((page) => (
        <span
          key={page.id}
          className={cn(
            "text-muted-foreground flex h-7 items-center gap-2 rounded-md px-2 text-xs",
            page.id === "sessions" && "bg-muted text-foreground",
          )}
        >
          <span className="flex size-5 shrink-0 items-center justify-center">{page.icon}</span>
          <span className="truncate">{page.label}</span>
        </span>
      ))}
      <SidebarFiller />
    </div>
  );
}

function SidebarFiller() {
  return (
    <span className="mt-3 flex flex-col gap-3 px-2">
      {["40%", "72%", "56%", "80%", "48%", "64%"].map((width) => (
        <Bar key={width} width={width} />
      ))}
    </span>
  );
}

// ─── Scenes ─────────────────────────────────────────────────────────────────

/** Three private chats, three people, the same file pasted into each. */
function AloneScene({ labels }: { labels: OnboardingArtLabels }) {
  const chats = [
    { x: -64, initial: "A", tone: "blue" as const, quiet: true },
    { x: 240, initial: "M", tone: "green" as const, quiet: false },
    { x: 544, initial: "J", tone: "orange" as const, quiet: true },
  ];
  return (
    <>
      {chats.map((chat) => (
        <Window
          key={chat.initial}
          box={{ x: chat.x, y: GUTTER, w: 240, h: 380 }}
          title={labels.chat}
          quiet={chat.quiet}
          trailing={<Person initial={chat.initial} tone={chat.tone} />}
        >
          <div className="flex flex-1 flex-col gap-4 p-3">
            <div className="bg-muted ml-6 flex flex-col gap-2 rounded-lg p-2.5">
              <FileChip name={NAMES.pdf} />
              {chat.quiet ? (
                <Bar width="70%" strong />
              ) : (
                <span className="text-foreground text-xs">{labels.pasted}</span>
              )}
            </div>
            {chat.quiet ? (
              <div className="flex flex-col gap-2.5">
                <Bar width="92%" />
                <Bar width="78%" />
                <Bar width="40%" />
              </div>
            ) : (
              <span className="text-foreground text-xs leading-relaxed">{labels.aloneReply}</span>
            )}
            <div className="flex flex-col gap-2.5">
              <Bar width="88%" />
              <Bar width="64%" />
            </div>
          </div>
        </Window>
      ))}
    </>
  );
}

/** One workspace: shared sessions, agents, skills and memory, reached from Slack too. */
function WorkspaceScene({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <>
      <Window box={HERO}>
        <Sidebar labels={labels} rows={3} />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center gap-2 border-b px-4">
            <span className="text-foreground truncate text-sm font-medium">{labels.launch}</span>
            <span className="ml-auto flex items-center">
              <Person initial="M" tone="green" ring />
              <span className="-ml-1.5">
                <Person initial="J" tone="orange" ring />
              </span>
              <span className="-ml-1.5">
                <Person initial="S" tone="blue" ring />
              </span>
            </span>
          </div>
          <div className="flex flex-col gap-4 p-4">
            <Message who={<Person initial="M" tone="green" />} lines={["84%", "52%"]} />
            <Message who={<Agent />} name={AGENT} text={labels.launchReply}>
              <FileChip name={NAMES.plan} className="mt-1" />
            </Message>
            <Message who={<Person initial="J" tone="orange" />} lines={["66%", "48%"]} />
            <Message who={<Agent />} lines={["80%", "58%"]} />
          </div>
        </div>
      </Window>
      <Satellite box={{ x: GUTTER, y: 192, w: 204 }} className="gap-2.5">
        <span className="text-foreground flex items-center gap-2 text-xs font-medium">
          <Slack className="size-4" />
          {NAMES.channel}
        </span>
        <span className="flex items-start gap-2">
          <Person initial="S" tone="blue" />
          <span className="text-foreground pt-1 text-xs">{labels.slackAsk}</span>
        </span>
      </Satellite>
    </>
  );
}

/** A chat message: filler lines, or real words when the scene is about it. */
function Message({
  who,
  lines = [],
  name,
  text,
  children,
}: {
  who: ReactNode;
  lines?: string[];
  name?: string;
  text?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      {who}
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
        {name ? (
          <span className="text-foreground text-xs font-medium">{name}</span>
        ) : (
          <Bar width="22%" strong />
        )}
        {text ? <span className="text-foreground text-xs leading-relaxed">{text}</span> : null}
        {lines.map((width) => (
          <Bar key={width} width={width} />
        ))}
        {children}
      </div>
    </div>
  );
}

const TOOL_CALLS = [
  { slug: "gmail", name: "Gmail", label: "toolGmail" },
  { slug: "hubspot", name: "HubSpot", label: "toolHubspot" },
  { slug: "slack", name: "Slack", label: "toolSlack" },
] as const;
const APP_GRID = [
  "github", "notion", "linear", "figma",
  "stripe", "googledrive", "jira", "salesforce",
  "googlecalendar", "zendesk", "airtable", "intercom",
];

/** The tool calls an agent makes: the summary goes to the team's own chat app. */
function ToolCalls({ labels, channel }: { labels: OnboardingArtLabels; channel?: OnboardingArtChannel | null }) {
  return (
    <div className="bg-popover flex flex-col divide-y rounded-lg border">
      {TOOL_CALLS.map((call) => {
        const teams = call.slug === "slack" && channel === "teams";
        return (
          <span key={call.slug} className="flex h-9 items-center gap-2.5 px-3">
            {teams ? <MicrosoftTeams className="size-4" /> : <AppLogo slug={call.slug} />}
            <span className="text-foreground w-16 shrink-0 text-xs">{teams ? "Teams" : call.name}</span>
            <span className="text-muted-foreground truncate text-xs">{labels[call.label]}</span>
            <SolidCheckIcon className="text-kortix-green ml-auto size-4 shrink-0" />
          </span>
        );
      })}
    </div>
  );
}

/** The app catalog an agent picks from. */
function AppCatalog({ labels, y = 104 }: { labels: OnboardingArtLabels; y?: number }) {
  return (
    <Satellite box={{ x: GUTTER, y, w: 176 }} className="gap-3">
      <div className="grid grid-cols-4 gap-2">
        {APP_GRID.map((slug) => (
          <span key={slug} className="bg-background flex size-8 items-center justify-center rounded-md border">
            <AppLogo slug={slug} />
          </span>
        ))}
      </div>
      <span className="text-foreground text-xs font-medium">{labels.apps}</span>
    </Satellite>
  );
}

/** An agent's session reaching three apps; the catalog it picks from, beside it. */
function ToolsScene({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <>
      <Window box={HERO} title={labels.toolsTitle}>
        <div className={cn("flex flex-1 flex-col gap-4 py-4 pr-4", PAST_SATELLITE)}>
          <span className="bg-muted text-foreground self-end rounded-lg px-3 py-2 text-xs">
            {labels.toolsAsk}
          </span>
          <div className="flex items-start gap-3">
            <Agent />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <ToolCalls labels={labels} />
              <span className="text-foreground mt-1 text-xs leading-relaxed">{labels.toolsDone}</span>
              <span className="flex flex-col gap-2">
                <Bar width="72%" />
              </span>
              <FileChip name={NAMES.followUps} className="mt-1" />
            </div>
          </div>
        </div>
      </Window>
      <AppCatalog labels={labels} />
    </>
  );
}

const DIFF: Array<{ sign: "+" | "-" | " "; text?: string; width?: string }> = [
  { sign: " ", text: "# Weekly pipeline" },
  { sign: " ", width: "62%" },
  { sign: "+", text: "## New this week" },
  { sign: "+", width: "74%" },
  { sign: "+", width: "58%" },
  { sign: "-", width: "46%" },
  { sign: "+", text: "## Risks" },
  { sign: "+", width: "66%" },
];

/** A change request an agent opened, waiting on one person's approval; the report it delivers, beside it. */
function WorkScene({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <>
      <Window box={HERO}>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-start gap-3 border-b px-4 py-3">
            <GitPullRequestIcon weight="fill" className="text-kortix-green mt-0.5 size-4 shrink-0" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-foreground truncate text-sm font-medium">{labels.changeTitle}</span>
              <span className="text-muted-foreground flex items-center gap-1.5 truncate text-xs">
                <Agent small />
                {labels.changeMeta}
              </span>
            </div>
            <span className="bg-foreground text-background flex h-7 shrink-0 items-center rounded-md px-3 text-xs font-medium">
              {labels.approve}
            </span>
          </div>
          <div className="flex items-center gap-1.5 border-b px-4 py-2 text-xs">
            <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
            <span className="text-foreground">{labels.review}</span>
            <span className="text-muted-foreground ml-auto font-mono">{NAMES.report}</span>
          </div>
          <div className={cn("flex flex-col py-2 font-mono text-xs", PAST_SATELLITE)}>
            {DIFF.map((line, index) => (
              <span
                key={index}
                className={cn(
                  "flex h-6 items-center gap-3 pr-4 pl-2",
                  line.sign === "+" && "bg-kortix-green/15",
                  line.sign === "-" && "bg-kortix-red/15",
                )}
              >
                <span
                  className={cn(
                    "w-2 shrink-0",
                    line.sign === "+"
                      ? "text-kortix-green"
                      : line.sign === "-"
                        ? "text-kortix-red"
                        : "text-muted-foreground",
                  )}
                >
                  {line.sign}
                </span>
                {line.text ? (
                  <span className="text-foreground truncate">{line.text}</span>
                ) : (
                  <Bar width={line.width ?? "50%"} />
                )}
              </span>
            ))}
          </div>
        </div>
      </Window>
      <ReportCard />
    </>
  );
}

/** The report a session delivered: the PDF and its chart. */
function ReportCard() {
  return (
    <Satellite box={{ x: GUTTER, y: 150, w: 176 }} className="gap-3">
      <span className="text-foreground flex items-center gap-1.5 text-xs">
        <FileTextIcon weight="fill" className="text-kortix-red size-3.5 shrink-0" />
        {NAMES.pdf}
      </span>
      <svg viewBox="0 0 140 60" className="text-kortix-blue h-16 w-full" fill="none">
        <polygon
          points="0,54 20,46 38,48 58,32 78,36 98,20 118,22 140,8 140,60 0,60"
          fill="currentColor"
          fillOpacity="0.12"
        />
        <polyline
          points="0,54 20,46 38,48 58,32 78,36 98,20 118,22 140,8"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      <span className="flex flex-col gap-2">
        <Bar width="90%" />
        <Bar width="64%" />
      </span>
    </Satellite>
  );
}

/** A change request as an agent posts it: what changed, its check, the one button. */
function ChangeCard({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <div className="bg-popover flex flex-col rounded-lg border">
      <div className="flex items-start gap-2.5 p-3">
        <GitPullRequestIcon weight="fill" className="text-kortix-green mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-foreground truncate text-xs font-medium">{labels.changeTitle}</span>
          <span className="text-muted-foreground truncate text-xs">{labels.changeMeta}</span>
        </div>
      </div>
      <div className="flex items-center gap-1.5 border-t px-3 py-2 text-xs">
        <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
        <span className="text-foreground">{labels.review}</span>
        <span className="bg-foreground text-background ml-auto flex h-7 shrink-0 items-center rounded-md px-3 text-xs font-medium">
          {labels.approve}
        </span>
      </div>
    </div>
  );
}

const TREE: Array<{ name: string; folder?: boolean; depth?: number; active?: boolean }> = [
  { name: "agents", folder: true },
  { name: "sales.md", depth: 1 },
  { name: "skills", folder: true },
  { name: "reports", folder: true, depth: 1 },
  { name: "triggers", folder: true },
  { name: "kortix.yaml", active: true },
];
const YAML: Array<[indent: number, key: string, value?: string]> = [
  [0, "agents:"],
  [1, "sales:"],
  [2, "prompt_file:", "agents/sales.md"],
  [2, "skills:", "[reports]"],
  [2, "connectors:", "[hubspot, slack]"],
  [0, "triggers:"],
  [1, "- slug:", "weekly-pipeline"],
  [2, "type:", "cron"],
  [2, "cron:", '"0 9 * * 1"'],
  [2, "agent:", "sales"],
];

/** The repository under the workspace: kortix.yaml in its tree, shipped with git. */
function FrameworkScene() {
  return (
    <>
      <Window
        box={HERO}
        title={NAMES.manifest}
        trailing={
          <span className="text-muted-foreground flex items-center gap-1 font-mono text-xs">
            <GitBranchIcon weight="fill" className="size-3.5" />
            main
          </span>
        }
      >
        <div className="bg-background flex w-28 shrink-0 border-r" />
        <div className="flex flex-1 flex-col gap-1.5 py-3 pr-4 font-mono text-xs">
          {YAML.map(([indent, key, value], index) => (
            <span key={`${index}${key}`} className="flex gap-4">
              <span className="text-muted-foreground w-6 shrink-0 text-right">{index + 1}</span>
              <span style={{ paddingLeft: `${indent * 1.1}rem` }}>
                <span className="text-kortix-blue">{key}</span>
                {value ? <span className="text-kortix-green"> {value}</span> : null}
              </span>
            </span>
          ))}
        </div>
      </Window>
      <Satellite box={{ x: GUTTER, y: 80, w: 196 }} className="gap-0.5 p-2">
        {TREE.map((item) => (
          <span
            key={item.name}
            className={cn(
              "text-muted-foreground flex h-7 items-center gap-2 rounded-md pr-2 font-mono text-xs",
              item.active && "bg-muted text-foreground",
            )}
            style={{ paddingLeft: 8 + (item.depth ?? 0) * 16 }}
          >
            {item.folder ? (
              <FolderSimpleIcon weight="fill" className="text-kortix-blue/70 size-3.5 shrink-0" />
            ) : (
              <FileTextIcon
                weight="fill"
                className={cn("size-3.5 shrink-0", item.active ? "text-kortix-purple" : "text-muted-foreground")}
              />
            )}
            {item.name}
          </span>
        ))}
        <span className="text-muted-foreground mt-1 flex h-8 items-center gap-2 border-t px-2 pt-1 font-mono text-xs">
          <SolidCheckIcon className="text-kortix-green size-3.5 shrink-0" />
          {NAMES.push}
        </span>
      </Satellite>
    </>
  );
}

/** The workspace the account opens on: its home, a composer and the agent that answers. */
function HomeScene({ labels }: { labels: OnboardingArtLabels }) {
  const compact = useContext(Compact);
  const box = compact
    ? { ...COMPACT_HOME, y: GUTTER, h: 380 }
    : { x: GUTTER, y: GUTTER, w: DESIGN.width - 2 * GUTTER, h: 380 };
  return (
    <Window box={box}>
      {compact ? null : <Sidebar labels={labels} />}
      <div className="flex min-w-0 flex-1 flex-col items-center px-10 pt-10">
        <span className="text-foreground text-base font-medium">{labels.homeTitle}</span>
        <div className="bg-background mt-5 flex w-full max-w-sm flex-col gap-4 rounded-lg border p-3 shadow-xs">
          <span className="text-muted-foreground text-xs">{labels.homeAsk}</span>
          <span className="flex items-center gap-2">
            <span className="text-foreground flex h-7 items-center gap-1.5 rounded-md border pr-2 pl-1 text-xs">
              <Agent small />
              {AGENT}
            </span>
            <span className="bg-foreground text-background ml-auto flex size-7 items-center justify-center rounded-full">
              <ArrowUpIcon weight="bold" className="size-3.5" />
            </span>
          </span>
        </div>
        <div className="mt-4 flex w-full max-w-sm flex-col gap-2">
          {["62%", "48%", "56%"].map((width) => (
            <span key={width} className="flex h-8 items-center gap-2.5 rounded-md border px-3">
              <LightningIcon weight="fill" className="text-muted-foreground size-3.5 shrink-0" />
              <Bar width={width} />
            </span>
          ))}
        </div>
      </div>
    </Window>
  );
}

// ─── The team's own chat app ────────────────────────────────────────────────

/** One message in a chat app: a person or the agent, real words or filler. */
type Post = {
  id: string;
  person?: { initial: string; tone: keyof typeof TONES };
  text?: string;
  lines?: string[];
  children?: ReactNode;
};

/** The channel each scene happens in: a Slack or Teams channel, an email subject. */
type Topic = { channel: string; subject: string };

function ChannelApp({ channel, labels, topic, posts }: {
  channel: OnboardingArtChannel;
  labels: OnboardingArtLabels;
  topic: Topic;
  posts: Post[];
}) {
  if (channel === "slack") return <SlackApp labels={labels} topic={topic} posts={posts} />;
  if (channel === "teams") return <TeamsApp labels={labels} topic={topic} posts={posts} />;
  return <EmailApp topic={topic} posts={posts} />;
}

/** Who posted: a person's initial, or the agent's mark under the Kortix name. */
function Poster({ post, square = false }: { post: Post; square?: boolean }) {
  return post.person ? <Person initial={post.person.initial} tone={post.person.tone} square={square} /> : <Agent />;
}

function PostBody({ post }: { post: Post }) {
  return (
    <>
      {post.text ? <span className="text-foreground text-xs leading-relaxed">{post.text}</span> : null}
      {post.lines?.map((width) => <Bar key={width} width={width} />)}
      {post.children}
    </>
  );
}

function PostName({ post }: { post: Post }) {
  return post.person ? (
    <Bar width="22%" strong />
  ) : (
    <span className="text-foreground text-xs font-medium">{NAMES.bot}</span>
  );
}

/** Other channels are filler: a satellite may cover them, never a word. */
const SLACK_OTHERS = ["52%", "68%", "44%"];

/** Slack: the workspace's channels in a coloured sidebar, the channel's messages beside it. */
function SlackApp({ labels, topic, posts }: { labels: OnboardingArtLabels; topic: Topic; posts: Post[] }) {
  return (
    <Window box={HERO}>
      <div className="bg-kortix-purple text-background flex w-36 shrink-0 flex-col gap-0.5 p-2">
        <span className="flex items-center gap-2 px-2 pt-1 pb-2 text-xs font-medium">
          <span className="bg-background flex size-5 shrink-0 items-center justify-center rounded-sm">
            <Slack className="size-3.5" />
          </span>
          <span className="truncate">{labels.workspace}</span>
        </span>
        <span className="bg-background text-foreground flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium">
          <HashIcon weight="bold" className="size-3 shrink-0" />
          {topic.channel.slice(1)}
        </span>
        {SLACK_OTHERS.map((width) => (
          <span key={width} className="flex h-7 items-center gap-1.5 px-2 opacity-70">
            <HashIcon weight="bold" className="size-3 shrink-0" />
            <span className="bg-background block h-1.5 rounded-full" style={{ width }} />
          </span>
        ))}
        <span className="mt-3 flex flex-col gap-3 px-2 opacity-50">
          {["56%", "72%", "48%"].map((width) => (
            <span key={width} className="bg-background block h-1.5 rounded-full" style={{ width }} />
          ))}
        </span>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-1 border-b px-4">
          <HashIcon weight="bold" className="text-foreground size-3.5" />
          <span className="text-foreground truncate text-sm font-medium">{topic.channel.slice(1)}</span>
          <People square />
        </div>
        <div className="flex flex-col gap-4 p-4">
          {posts.map((post) => (
            <div key={post.id} className="flex items-start gap-2.5">
              <Poster post={post} square />
              <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
                <span className="flex items-center gap-1.5">
                  <PostName post={post} />
                  {post.person ? null : (
                    <span className="bg-muted text-muted-foreground rounded-sm px-1 text-xs leading-4 font-medium">
                      APP
                    </span>
                  )}
                </span>
                <PostBody post={post} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </Window>
  );
}

/** Three teammates in the channel header. */
function People({ square = false }: { square?: boolean }) {
  return (
    <span className="ml-auto flex items-center">
      <Person initial="M" tone="green" ring square={square} />
      <span className="-ml-1.5">
        <Person initial="J" tone="orange" ring square={square} />
      </span>
      <span className="-ml-1.5">
        <Person initial="S" tone="blue" ring square={square} />
      </span>
    </span>
  );
}

/** Teams: the app rail, the team's channels, then the channel's posts as cards with replies. */
function TeamsApp({ labels, topic, posts }: { labels: OnboardingArtLabels; topic: Topic; posts: Post[] }) {
  const [first, ...replies] = posts;
  return (
    <Window box={HERO}>
      <div className="bg-muted flex w-11 shrink-0 flex-col items-center gap-3 border-r py-3">
        <MicrosoftTeams className="size-5" />
        {["chat", "team", "calendar"].map((id) => (
          <span key={id} className="bg-border block size-4 rounded-sm" />
        ))}
      </div>
      {/* Past the satellite's edge, so no channel name sits under it. */}
      <div className="bg-background flex w-28 shrink-0 flex-col gap-0.5 border-r py-2 pr-2 pl-4">
        <span className="text-foreground truncate px-2 pt-1 pb-2 text-xs font-medium">{labels.workspace}</span>
        {["General", topic.channel, "Support"].map((name) => (
          <span
            key={name}
            className={cn(
              "flex h-7 items-center rounded-md px-2 text-xs",
              name === topic.channel ? "bg-popover text-foreground font-medium shadow-xs" : "text-muted-foreground",
            )}
          >
            {name}
          </span>
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-3 border-b px-4">
          <span className="text-foreground truncate text-sm font-medium">{topic.channel}</span>
          <span className="flex h-full items-center border-b-2 border-kortix-purple">
            <Bar width="28px" strong />
          </span>
          <Bar width="24px" />
          <People />
        </div>
        <div className="bg-muted/40 flex flex-1 flex-col p-2">
          {first ? (
            <div className="bg-popover flex flex-col rounded-md border shadow-xs">
              {[first, ...replies].map((post, index) => (
                <div
                  key={post.id}
                  className={cn("flex items-start gap-2.5 p-2.5", index > 0 && "border-t pl-11")}
                >
                  <Poster post={post} />
                  <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
                    <PostName post={post} />
                    <PostBody post={post} />
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </Window>
  );
}

/** Email: the inbox beside the open thread, each message a block with its sender. */
function EmailApp({ topic, posts }: { topic: Topic; posts: Post[] }) {
  return (
    <Window box={HERO}>
      <div className="bg-background flex w-40 shrink-0 flex-col border-r">
        <span className="text-foreground flex h-11 items-center gap-2 border-b px-3">
          <Email className="text-kortix-blue size-4" />
          <Bar width="40%" strong />
        </span>
        {[
          { id: "open", active: true },
          { id: "b", unread: true },
          { id: "c" },
          { id: "d" },
          { id: "e" },
        ].map((row) => (
          <span
            key={row.id}
            className={cn("flex flex-col gap-1.5 border-b px-3 py-2.5", row.active && "bg-muted")}
          >
            <span className="flex items-center gap-1.5">
              <span className={cn("size-1.5 shrink-0 rounded-full", row.unread ? "bg-kortix-blue" : "bg-transparent")} />
              <Bar width={row.active ? "50%" : "60%"} strong />
            </span>
            {row.active ? (
              <span className="text-foreground truncate pl-3 text-xs">{topic.subject}</span>
            ) : (
              <span className="pl-3">
                <Bar width="80%" />
              </span>
            )}
          </span>
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center border-b px-4">
          <span className="text-foreground truncate text-sm font-medium">{topic.subject}</span>
        </div>
        <div className="flex flex-col gap-2 p-2">
          {posts.map((post) => (
            <div key={post.id} className="bg-popover flex flex-col gap-2 rounded-md border p-2.5">
              <span className="flex items-center gap-2">
                <Poster post={post} />
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <PostName post={post} />
                  <Bar width="36%" />
                </span>
              </span>
              <PostBody post={post} />
            </div>
          ))}
        </div>
      </div>
    </Window>
  );
}

/** The thread in the chat app is a session in the workspace: the same work, in Kortix. */
function SessionCard({ labels }: { labels: OnboardingArtLabels }) {
  return (
    <Satellite box={{ x: GUTTER, y: 176, w: 196 }} className="gap-2 p-2">
      <span className="text-muted-foreground flex h-6 items-center gap-2 px-1 text-xs">
        <ChatsCircleIcon weight="fill" className="size-3.5 shrink-0" />
        {labels.sessions}
      </span>
      <span className="bg-muted text-foreground flex h-8 items-center gap-2 rounded-md px-2 text-xs">
        <Agent small />
        <span className="truncate">{labels.launch}</span>
        <span className="bg-kortix-green ml-auto size-1.5 shrink-0 rounded-full" />
      </span>
      {["64%", "48%"].map((width) => (
        <span key={width} className="flex h-8 items-center gap-2 px-2">
          <span className="bg-muted size-5 shrink-0 rounded-sm" />
          <Bar width={width} />
        </span>
      ))}
    </Satellite>
  );
}

const TOPICS = {
  slack: { launch: NAMES.channel, sales: NAMES.sales },
  teams: { launch: "Launch", sales: "Sales" },
  email: { launch: NAMES.channel, sales: NAMES.sales },
} as const;

/** The team asks the agent in their own channel; the same thread is a session in Kortix. */
function ChannelWorkspaceScene({ channel, labels }: { channel: OnboardingArtChannel; labels: OnboardingArtLabels }) {
  return (
    <>
      <ChannelApp
        channel={channel}
        labels={labels}
        topic={{ channel: TOPICS[channel].launch, subject: labels.launch }}
        posts={[
          // An email block is taller than a chat line: the thread opens on the ask,
          // so the agent's answer stays above the fade.
          ...(channel === "email"
            ? []
            : [{ id: "m", person: { initial: "M", tone: "green" as const }, lines: ["78%", "46%"] }]),
          { id: "s", person: { initial: "S", tone: "blue" }, text: labels.slackAsk },
          { id: "k", text: labels.launchReply, children: <FileChip name={NAMES.plan} className="mt-1" /> },
        ]}
      />
      <SessionCard labels={labels} />
    </>
  );
}

/** The agent answers in the channel after working in three apps. */
function ChannelToolsScene({ channel, labels }: { channel: OnboardingArtChannel; labels: OnboardingArtLabels }) {
  return (
    <>
      <ChannelApp
        channel={channel}
        labels={labels}
        topic={{ channel: TOPICS[channel].sales, subject: labels.toolsTitle }}
        posts={[
          { id: "m", person: { initial: "M", tone: "green" }, text: labels.toolsAsk },
          {
            id: "k",
            children: (
              <>
                <ToolCalls labels={labels} channel={channel} />
                <span className="text-foreground text-xs leading-relaxed">{labels.toolsDone}</span>
                <FileChip name={NAMES.followUps} />
              </>
            ),
          },
        ]}
      />
      <AppCatalog labels={labels} y={136} />
    </>
  );
}

/** The agent posts its change request in the channel; one person approves it there. */
function ChannelWorkScene({ channel, labels }: { channel: OnboardingArtChannel; labels: OnboardingArtLabels }) {
  return (
    <>
      <ChannelApp
        channel={channel}
        labels={labels}
        topic={{ channel: TOPICS[channel].sales, subject: labels.changeTitle }}
        posts={[
          { id: "k", children: <ChangeCard labels={labels} /> },
          { id: "j", person: { initial: "J", tone: "orange" }, lines: ["58%"] },
        ]}
      />
      <ReportCard />
    </>
  );
}
