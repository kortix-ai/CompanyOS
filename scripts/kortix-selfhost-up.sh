#!/usr/bin/env bash
#
# Kortix self-host bootstrap — "get a box, run this, done."
#
#   curl -fsSL https://raw.githubusercontent.com/kortix-ai/CompanyOS/dev/scripts/kortix-selfhost-up.sh -o /tmp/kortix-selfhost-up.sh
#   bash /tmp/kortix-selfhost-up.sh --domain kortix.example.com --email ops@example.com
#   bash kortix-selfhost-up.sh --domain kortix.example.com --email ops@example.com
#
# Kortix self-host is VPS-first: --domain (a persistent domain, DNS pointed at
# this box) is the recommended, production-ready way to run this script.
# Omitting --domain is for evaluation/testing only, not real use.
#
# What it does, in order, on any bare Linux box (VPS, EC2, bare metal):
#   1. Installs Docker Engine + the Compose plugin if missing.
#   2. Installs the pinned, SHA-256-verified `kortix` CLI release.
#   3. Runs `kortix self-host init` to generate docker-compose.yml + .env in
#      ~/.config/kortix/self-host/<instance>/.
#   4. If a domain was given, points the stack at it (turns on the bundled
#      Caddy reverse proxy + ACME TLS on 80/443).
#   5. Runs `kortix self-host start` (pulls the images, brings the stack up).
#
# This is the SAME docker-compose.yml + .env system `kortix self-host` produces
# everywhere — there is no separate "target" here. Re-running this script is
# safe (init/env-set/start are all idempotent) and is a reasonable way to pick
# up config changes.
#
# No domain? Leave --domain unset and the stack binds to loopback ports only —
# that's for evaluation only (e.g. kicking the tyres over an SSH tunnel/VPN),
# NOT recommended for production. For a laptop, skip this script entirely and
# evaluate directly instead: install the CLI and run
# `kortix self-host init --tunnel cloudflare && kortix self-host start`
# (or omit --tunnel to stay fully local-only — no agent sessions either way).
#
# Required for agent sessions to actually run (set later, any time):
#   kortix self-host env set PLATINUM_API_KEY=... MANAGED_GIT_GITHUB_TOKEN=... MANAGED_GIT_GITHUB_OWNER=...
# or interactively: kortix self-host configure
#
# Flags (all optional):
#   --domain <domain>          Public domain. Enables Caddy + ACME HTTP-01 TLS
#                               on 80/443. Env: KORTIX_DOMAIN.
#   --api-domain <domain>      API domain (default: api.<domain>). Env: KORTIX_API_DOMAIN.
#   --email <email>            ACME contact email (default: admin@<domain>). Env: KORTIX_ACME_EMAIL.
#   --channel <stable|latest>  Image channel to track (default: stable). Env: KORTIX_SELFHOST_CHANNEL.
#   --auto-update <on|off>     In-compose auto-updater (default: on). Env: KORTIX_SELFHOST_AUTO_UPDATE.
#   --update-interval <secs>   Auto-updater poll interval (default: 86400). Env: KORTIX_SELFHOST_UPDATE_INTERVAL.
#   --instance <name>          Self-host instance name (default: default). Env: KORTIX_SELFHOST_INSTANCE.
#   --platinum-key <key>       Platinum API key (the sandbox provider). Env: PLATINUM_API_KEY.
#   Env KORTIX_VERSION=<x.y.z> Pins the CLI release (default: 0.18.27); also set
#                              Env KORTIX_CLI_SHA256 to its binary SHA-256.
#   -h, --help                 Show this help.
#
# Note on env var naming: KORTIX_SELFHOST_CHANNEL (not KORTIX_CHANNEL) is used
# here on purpose — KORTIX_CHANNEL is already claimed by the CLI installer
# itself (kortix.com/install) to mean the CLI's OWN release channel
# (prod/dev), a completely different axis from which app-image channel the
# self-hosted stack tracks (stable/latest). Keeping them distinct avoids the
# installer misreading this script's config as its own.
set -euo pipefail

log()  { printf '\033[1mkortix-selfhost-up:\033[0m %s\n' "$*"; }
warn() { printf '\033[33mkortix-selfhost-up: %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mkortix-selfhost-up: %s\033[0m\n' "$*" >&2; exit 1; }

# ponytail: duplicated from infra/terraform/modules/selfhost-ec2/scripts/verify-download.sh
# because this script runs standalone via curl and cannot source the module file;
# fold both into one script if selfhost-up ever runs from a repository checkout.
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Pinned Docker apt signing key. APT verifies every package against it.
verify_gpg_key_fingerprint() {
  local key_file="$1" expected="$2" actual homedir output pub_count
  homedir="$(mktemp -d)"
  output="$(gpg --batch --quiet --homedir "$homedir" --with-colons --show-keys "$key_file" 2>/dev/null || true)"
  rm -rf "$homedir"
  pub_count="$(printf '%s\n' "$output" | awk -F: '$1 == "pub" { n++ } END { print n + 0 }')"
  actual="$(printf '%s\n' "$output" | awk -F: '$1 == "fpr" { print $10; exit }')"
  expected="$(printf '%s' "$expected" | tr -d '[:space:]' | tr '[:lower:]' '[:upper:]')"
  actual="$(printf '%s' "$actual" | tr '[:lower:]' '[:upper:]')"
  if [ "$pub_count" != "1" ] || [ -z "$actual" ] || [ "$actual" != "$expected" ]; then
    die "Docker GPG key fingerprint mismatch (expected ${expected:-none}, got ${actual:-none}, primary keys ${pub_count})"
  fi
}

usage() {
  awk 'NR > 1 { if ($0 ~ /^set -euo/) exit; sub(/^# ?/, ""); print }' "$0"
}

# ─── Args + env defaults ─────────────────────────────────────────────────────
DOMAIN="${KORTIX_DOMAIN:-}"
API_DOMAIN="${KORTIX_API_DOMAIN:-}"
ACME_EMAIL="${KORTIX_ACME_EMAIL:-}"
CHANNEL="${KORTIX_SELFHOST_CHANNEL:-stable}"
AUTO_UPDATE="${KORTIX_SELFHOST_AUTO_UPDATE:-on}"
UPDATE_INTERVAL="${KORTIX_SELFHOST_UPDATE_INTERVAL:-86400}"
INSTANCE="${KORTIX_SELFHOST_INSTANCE:-default}"
PLATINUM_KEY="${PLATINUM_API_KEY:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:?--domain requires a value}"; shift 2 ;;
    --api-domain) API_DOMAIN="${2:?--api-domain requires a value}"; shift 2 ;;
    --email) ACME_EMAIL="${2:?--email requires a value}"; shift 2 ;;
    --channel) CHANNEL="${2:?--channel requires a value}"; shift 2 ;;
    --auto-update) AUTO_UPDATE="${2:?--auto-update requires a value}"; shift 2 ;;
    --update-interval) UPDATE_INTERVAL="${2:?--update-interval requires a value}"; shift 2 ;;
    --instance) INSTANCE="${2:?--instance requires a value}"; shift 2 ;;
    --platinum-key) PLATINUM_KEY="${2:?--platinum-key requires a value}"; shift 2 ;;
    --daytona-key) die "--daytona-key was removed: Kortix runs sandboxes on Platinum only. Use --platinum-key." ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

case "$CHANNEL" in
  stable|latest) ;;
  *) die "--channel must be 'stable' or 'latest', got '$CHANNEL'" ;;
esac
case "$AUTO_UPDATE" in
  on|off) ;;
  *) die "--auto-update must be 'on' or 'off', got '$AUTO_UPDATE'" ;;
esac
case "$UPDATE_INTERVAL" in
  ''|*[!0-9]*) die "--update-interval must be a positive number of seconds" ;;
esac
if [ -n "$DOMAIN" ]; then
  case "$DOMAIN" in
    *[!a-zA-Z0-9.-]*|.*|*.) die "unsafe --domain: $DOMAIN" ;;
  esac
fi

# ─── Preflight ────────────────────────────────────────────────────────────────
UNAME_S="$(uname -s)"
if [ "$UNAME_S" != "Linux" ]; then
  die "this script bootstraps a Linux box. On $UNAME_S (e.g. a laptop), install the kortix CLI and run: kortix self-host init && kortix self-host start"
fi

# SUDO is an array (possibly empty) rather than a string so it expands to zero
# words — not one empty word — when running as root already.
SUDO=()
if [ "$(id -u)" != "0" ]; then
  command -v sudo >/dev/null 2>&1 || die "run as root, or install sudo"
  SUDO=(sudo)
fi

log "domain:       ${DOMAIN:-<none — loopback-only>}"
log "channel:      $CHANNEL (auto-update: $AUTO_UPDATE, every ${UPDATE_INTERVAL}s)"
log "instance:     $INSTANCE"

# Every kortix self-host invocation below reads/writes this exact directory,
# no matter which uid the invocation runs under (see the DOCKER_SUDO note in
# step 5) — pinning it here removes any ambiguity from $HOME changing across
# `sudo`.
: "${KORTIX_SELF_HOST_CONFIG_DIR:=$HOME/.config/kortix/self-host}"
export KORTIX_SELF_HOST_CONFIG_DIR

# ─── 1. Docker + Compose plugin ──────────────────────────────────────────────
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  log "docker + compose plugin already installed ($(docker --version))"
else
  command -v apt-get >/dev/null 2>&1 || die "automatic Docker installation supports Ubuntu and Debian; install Docker Engine + the compose plugin and re-run"
  . /etc/os-release
  case "${ID:-}" in
    ubuntu|debian) DOCKER_DISTRO="$ID" ;;
    *) die "automatic Docker installation supports Ubuntu and Debian; install Docker Engine + the compose plugin and re-run" ;;
  esac
  DOCKER_CODENAME="${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}"
  [ -n "$DOCKER_CODENAME" ] || die "could not determine the Linux distribution codename from /etc/os-release"
  if ! command -v curl >/dev/null 2>&1 || ! command -v gpg >/dev/null 2>&1; then
    "${SUDO[@]}" apt-get update
    "${SUDO[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg
  fi
  log "installing docker engine + compose plugin from Docker's signed apt repository"
  "${SUDO[@]}" install -m 0755 -d /etc/apt/keyrings
  DOCKER_KEY=/etc/apt/keyrings/docker.asc
  DOCKER_KEY_TMP="$(mktemp)"
  curl --fail --silent --show-error --location --retry 3 \
    "https://download.docker.com/linux/$DOCKER_DISTRO/gpg" -o "$DOCKER_KEY_TMP"
  verify_gpg_key_fingerprint "$DOCKER_KEY_TMP" 9DC858229FC7DD38854AE2D88D81803C0EBFCD88
  "${SUDO[@]}" install -m 0644 "$DOCKER_KEY_TMP" "$DOCKER_KEY"
  rm -f "$DOCKER_KEY_TMP"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=$DOCKER_KEY] https://download.docker.com/linux/$DOCKER_DISTRO $DOCKER_CODENAME stable" \
    | "${SUDO[@]}" tee /etc/apt/sources.list.d/docker.list >/dev/null
  "${SUDO[@]}" apt-get update
  "${SUDO[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  if command -v systemctl >/dev/null 2>&1; then
    "${SUDO[@]}" systemctl enable --now docker
  fi
fi
docker compose version >/dev/null 2>&1 || die "docker compose plugin is unavailable after install"

DOCKER_SUDO=()
if [ "$(id -u)" != "0" ] && ! docker info >/dev/null 2>&1; then
  if ! id -nG "$USER" 2>/dev/null | grep -qw docker; then
    log "adding $USER to the docker group (log out/in — or start a new shell — to pick it up)"
    "${SUDO[@]}" usermod -aG docker "$USER"
  fi
  warn "docker isn't usable by the current shell yet; re-running docker-touching commands with sudo for this run"
  DOCKER_SUDO=(sudo -E env "KORTIX_SELF_HOST_CONFIG_DIR=$KORTIX_SELF_HOST_CONFIG_DIR")
fi

# ─── 2. Install the kortix CLI ───────────────────────────────────────────────
# Pinned release asset + pinned SHA-256. Override with KORTIX_VERSION and
# KORTIX_CLI_SHA256 together. No remote installer script runs in a shell.
DEFAULT_KORTIX_CLI_VERSION="0.18.27"
DEFAULT_KORTIX_CLI_SHA256_X64="7ec6de5429510166122239a1fdf7884eea45e2d1f45c288053bfa2d3eb3c1cd2"
DEFAULT_KORTIX_CLI_SHA256_ARM64="d5da1d64762577fd5c15e3d8b15a386181181669cfb456d07ad248d714be0982"
if command -v kortix >/dev/null 2>&1; then
  log "kortix CLI already installed ($(kortix version 2>/dev/null | head -1 || echo present))"
else
  log "installing the kortix CLI (release asset, SHA-256 verified)"
  CLI_VERSION="${KORTIX_VERSION:-$DEFAULT_KORTIX_CLI_VERSION}"
  case "$CLI_VERSION" in v*) CLI_VERSION_NO_V="${CLI_VERSION#v}" ;; *) CLI_VERSION_NO_V="$CLI_VERSION"; CLI_VERSION="v$CLI_VERSION" ;; esac
  [ "$(uname -s)" = Linux ] || die "no prebuilt kortix CLI for $(uname -s)"
  case "$(uname -m)" in
    x86_64|amd64)
      CLI_ASSET=kortix-linux-x64
      CLI_DEFAULT_SHA256="$DEFAULT_KORTIX_CLI_SHA256_X64"
      ;;
    arm64|aarch64)
      CLI_ASSET=kortix-linux-arm64
      CLI_DEFAULT_SHA256="$DEFAULT_KORTIX_CLI_SHA256_ARM64"
      ;;
    *) die "no prebuilt kortix CLI for $(uname -m)" ;;
  esac
  if [ "$CLI_VERSION_NO_V" = "$DEFAULT_KORTIX_CLI_VERSION" ]; then
    CLI_SHA256="${KORTIX_CLI_SHA256:-$CLI_DEFAULT_SHA256}"
  else
    CLI_SHA256="${KORTIX_CLI_SHA256:-}"
    [ -n "$CLI_SHA256" ] || die "KORTIX_VERSION=$CLI_VERSION needs KORTIX_CLI_SHA256 (SHA-256 of $CLI_ASSET)"
  fi
  [ "${#CLI_SHA256}" -eq 64 ] || die "KORTIX_CLI_SHA256 must be a 64-character SHA-256 hex digest"
  CLI_BASE="https://github.com/kortix-ai/CompanyOS/releases/download/${CLI_VERSION}"
  CLI_TMP="$(mktemp -d)"
  curl -fsSL --retry 3 "$CLI_BASE/$CLI_ASSET" -o "$CLI_TMP/$CLI_ASSET"
  CLI_ACTUAL="$(sha256_file "$CLI_TMP/$CLI_ASSET")"
  [ "$CLI_ACTUAL" = "$CLI_SHA256" ] || { rm -rf "$CLI_TMP"; die "checksum mismatch for $CLI_ASSET"; }
  mkdir -p "$HOME/.kortix"
  install -m 0755 "$CLI_TMP/$CLI_ASSET" "$HOME/.kortix/kortix"
  rm -rf "$CLI_TMP"
  if [ -w /usr/local/bin ]; then
    ln -sf "$HOME/.kortix/kortix" /usr/local/bin/kortix
  elif command -v sudo >/dev/null 2>&1; then
    "${SUDO[@]}" ln -sf "$HOME/.kortix/kortix" /usr/local/bin/kortix
  fi
fi

KORTIX_BIN="$(command -v kortix || true)"
if [ -z "$KORTIX_BIN" ]; then
  # install.sh falls back to ~/.kortix/kortix when it can't put a symlink on
  # PATH (e.g. no writable /usr/local/bin and no sudo).
  [ -x "$HOME/.kortix/kortix" ] || die "kortix CLI install did not produce a runnable binary"
  KORTIX_BIN="$HOME/.kortix/kortix"
  warn "kortix isn't on PATH yet; using $KORTIX_BIN directly for this run"
fi

kortix() { "$KORTIX_BIN" "$@"; }

# ─── 3. Generate the self-host config ────────────────────────────────────────
log "running kortix self-host init"
kortix self-host init \
  --instance "$INSTANCE" \
  --channel "$CHANNEL" \
  --auto-update "$AUTO_UPDATE" \
  --update-interval "$UPDATE_INTERVAL" \
  --yes

# ─── 4. Domain + TLS (opt-in) ─────────────────────────────────────────────────
if [ -n "$DOMAIN" ]; then
  ENV_ARGS=("KORTIX_DOMAIN=$DOMAIN")
  [ -n "$API_DOMAIN" ] && ENV_ARGS+=("KORTIX_API_DOMAIN=$API_DOMAIN")
  [ -n "$ACME_EMAIL" ] && ENV_ARGS+=("KORTIX_ACME_EMAIL=$ACME_EMAIL")
  log "configuring domain: $DOMAIN (make sure its A/AAAA record — and ${API_DOMAIN:-api.$DOMAIN}'s — already point at this box's public IP before continuing; Caddy needs them for ACME HTTP-01)"
  kortix self-host env set --instance "$INSTANCE" "${ENV_ARGS[@]}"
fi

# ─── Optional: sandbox provider now, instead of later ────────────────────────
# Platinum is the only sandbox provider.
if [ -n "$PLATINUM_KEY" ]; then
  log "configuring the sandbox provider: platinum"
  kortix self-host env set --instance "$INSTANCE" "PLATINUM_API_KEY=$PLATINUM_KEY" "ALLOWED_SANDBOX_PROVIDERS=platinum"
fi

# ─── 5. Start ─────────────────────────────────────────────────────────────────
# `start` is the one subcommand that actually talks to the Docker daemon
# (pull/up), so it's the only one that needs DOCKER_SUDO when the current
# shell can't reach the socket yet (fresh docker-group membership needs a new
# login to take effect). init/env-set above only ever touch the config files.
log "starting the stack (pulling images — this can take a few minutes on first run)"
"${DOCKER_SUDO[@]}" "$KORTIX_BIN" self-host start --instance "$INSTANCE" --yes

cat <<SUMMARY

kortix self-host is up.

  Instance   $INSTANCE
  Status     kortix self-host status --instance $INSTANCE
  Logs       kortix self-host logs --instance $INSTANCE
  Doctor     kortix self-host doctor --instance $INSTANCE
  Configure  kortix self-host configure --instance $INSTANCE   (Platinum sandbox key, Composio)
  Update     kortix self-host update --instance $INSTANCE      (or let the in-compose updater do it — on by default)

SUMMARY
