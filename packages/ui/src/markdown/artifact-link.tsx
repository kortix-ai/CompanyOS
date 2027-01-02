"use client";

import { getArtifact, getPublicArtifact, parseArtifactUrl } from "@kortix/sdk";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext, type ReactElement, type ReactNode } from "react";
import { KIND_GLYPH, artifactKindOf } from "../primitives/kind-glyphs";
import { useLocale, useTranslations } from "../i18n";
import { relativeTime } from "../internal/lib/relative-time";
import { LinkCard, LinkHoverCard } from "./link-card";

/**
 * Enrich a chat link without changing its destination or click behavior.
 * `children` gets the label (the title, for a bare URL) and the link's lead mark: the
 * artifact's kind glyph, `null` while it loads (the slot is kept, so the text does not
 * move when the glyph lands), or `undefined` for a plain link (no access, no client).
 */
type ArtifactLinkProps = {
  href: string;
  raw: boolean;
  children: (label: ReactNode, lead: ReactNode | undefined) => ReactElement;
};

export function ArtifactLink(props: ArtifactLinkProps) {
  const client = useContext(QueryClientContext);
  if (!client) return props.children(undefined, undefined);
  return <ResolvedArtifactLink {...props} />;
}

function ResolvedArtifactLink({ href, raw, children }: ArtifactLinkProps) {
  const ref = parseArtifactUrl(href)!;
  const t = useTranslations("markdownAppLinks");
  const locale = useLocale();
  const project = useQuery({
    queryKey: ["artifact-link-project", ref.projectId, ref.artifactId],
    queryFn: () =>
      getArtifact(ref.projectId!, ref.artifactId, { showErrors: false }),
    enabled: !!ref.projectId,
    staleTime: 60_000,
    retry: false,
  });
  const shared = useQuery({
    queryKey: ["artifact-link-public", ref.artifactId],
    queryFn: () => getPublicArtifact(ref.artifactId),
    // A workspace link the viewer cannot read (a shared session's reader): the public artifact, if it is shared.
    enabled: !ref.projectId || project.isError,
    staleTime: 60_000,
    retry: false,
  });
  const read = ref.projectId && !project.isError ? project : shared;
  const artifact = read.data;
  if (!artifact) return children(undefined, read.isError ? undefined : null);
  const kind = artifactKindOf(artifact);
  const Glyph = KIND_GLYPH[kind];
  return (
    <LinkHoverCard
      card={
        <LinkCard
          title={artifact.title}
          reference={t(KIND_LABEL[kind])}
          description={artifact.description}
          facts={[
            Number.isNaN(Date.parse(artifact.updated_at)) ? null : (
              <time key="at" dateTime={artifact.updated_at}>
                {t("artifactUpdated", { date: relativeTime(artifact.updated_at, locale) })}
              </time>
            ),
          ]}
        />
      }
    >
      {children(raw ? artifact.title : undefined, <Glyph className="block size-full" />)}
    </LinkHoverCard>
  );
}

/** The hover card's kind line. */
const KIND_LABEL = {
  doc: "artifactDocument",
  sheet: "artifactSheet",
  slides: "artifactSlides",
  page: "artifactPage",
  pdf: "artifactPdf",
  canvas: "artifactCanvas",
} as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** Only enrich destinations on Kortix or the current host. */
export function isArtifactLink(href: string): boolean {
  if (!parseArtifactUrl(href)) return false;
  try {
    const url = new URL(href, "https://kortix.com");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return false;
    return (
      (href.startsWith("/") && url.origin === "https://kortix.com") ||
      (url.protocol === "https:" &&
        !url.port &&
        (url.hostname === "kortix.com" ||
          url.hostname.endsWith(".kortix.com"))) ||
      (typeof window !== "undefined" && url.origin === window.location.origin) ||
      // Local stacks run on several ports: a session made on one is read on another.
      (typeof window !== "undefined" &&
        LOCAL_HOSTS.has(url.hostname) &&
        LOCAL_HOSTS.has(window.location.hostname))
    );
  } catch {
    return false;
  }
}
