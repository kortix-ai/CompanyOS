#!/usr/bin/env bash
# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║  Kortix CLI — one-click install                                              ║
# ║                                                                              ║
# ║      curl -fsSL https://kortix.com/install | bash                            ║
# ║                                                                              ║
# ║  Downloads the prebuilt `kortix` binary for your OS + arch from              ║
# ║  GitHub Releases and drops it on PATH.                                       ║
# ║                                                                              ║
# ║  Re-run any time to update (or use `kortix update`).                         ║
# ╚══════════════════════════════════════════════════════════════════════════════╝

set -euo pipefail

# ─── Config ───────────────────────────────────────────────────────────────────
REPO="${KORTIX_REPO:-kortix-ai/CompanyOS}"
INSTALL_HOME="${KORTIX_HOME:-$HOME/.kortix}"
BINARY_NAME="kortix"
CHANNEL="${KORTIX_CHANNEL:-prod}"
# Stable releases are tagged `vX.Y.Z` (unified version). The dev channel uses
# the mutable `dev-latest` prerelease.
DEV_TAG="dev-latest"
# Pinned cosign release used to verify SHA256SUMS when cosign is not on PATH.
# The SHA-256 digests below are the GitHub release asset digests.
COSIGN_VERSION="v3.1.7"

# ─── Colors ───────────────────────────────────────────────────────────────────
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  R=$'\033[0;31m'; G=$'\033[0;32m'; Y=$'\033[1;33m'; C=$'\033[0;36m'
  W=$'\033[1;37m'; B=$'\033[1m'; D=$'\033[2m'; F=$'\033[2;37m'; N=$'\033[0m'
else
  R='' G='' Y='' C='' W='' B='' D='' F='' N=''
fi

info()    { printf "  ${C}▸${N}  %s\n" "$*"; }
ok()      { printf "  ${G}✓${N}  %s\n" "$*"; }
warn()    { printf "  ${Y}!${N}  ${Y}%s${N}\n" "$*"; }
fatal()   { printf "  ${R}✗${N}  ${R}%s${N}\n" "$*" >&2; exit 1; }
section() { printf "\n  ${W}${B}%s${N}\n  ${F}%s${N}\n" "$1" "────────────────────────────────────────────────"; }

print_banner() {
  printf "\n"
  printf "${C}"
  cat <<'EOF'
    ██╗  ██╗ ██████╗ ██████╗ ████████╗██╗██╗  ██╗
    ██║ ██╔╝██╔═══██╗██╔══██╗╚══██╔══╝██║╚██╗██╔╝
    █████╔╝ ██║   ██║██████╔╝   ██║   ██║ ╚███╔╝
    ██╔═██╗ ██║   ██║██╔══██╗   ██║   ██║ ██╔██╗
    ██║  ██╗╚██████╔╝██║  ██║   ██║   ██║██╔╝ ██╗
    ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═╝   ╚═╝   ╚═╝╚═╝  ╚═╝
EOF
  printf "${N}\n"
  printf "    ${W}The open-source CompanyOS${N}\n"
  printf "    ${F}One-click CLI installer${N}\n"
  printf "\n"
}

# ─── Detect platform + arch ──────────────────────────────────────────────────
detect_platform() {
  local uname_s uname_m
  uname_s="$(uname -s)"
  uname_m="$(uname -m)"
  case "$uname_s" in
    Darwin) OS=darwin ;;
    Linux)  OS=linux ;;
    *) fatal "Unsupported OS: $uname_s. Kortix CLI builds for darwin + linux only." ;;
  esac
  case "$uname_m" in
    x86_64|amd64) ARCH=x64 ;;
    arm64|aarch64) ARCH=arm64 ;;
    *) fatal "Unsupported architecture: $uname_m. Need x86_64 or arm64." ;;
  esac
  ASSET="${BINARY_NAME}-${OS}-${ARCH}"
}

# ─── Resolve target version ──────────────────────────────────────────────────
resolve_version() {
  if [ -n "${KORTIX_VERSION:-}" ]; then
    # Tolerate either `0.9.0` or `v0.9.0`.
    case "$KORTIX_VERSION" in
      v*) VERSION="$KORTIX_VERSION" ;;
      *)  VERSION="v${KORTIX_VERSION}" ;;
    esac
    info "Pinned version (from \$KORTIX_VERSION): $VERSION"
    return
  fi

  case "$CHANNEL" in
    prod|"")
      ;;
    dev)
      VERSION="$DEV_TAG"
      info "Dev channel selected (from \$KORTIX_CHANNEL): $VERSION"
      return
      ;;
    *)
      fatal "Unsupported KORTIX_CHANNEL: $CHANNEL. Use 'prod' or 'dev'."
      ;;
  esac

  info "Resolving latest release from GitHub…"
  # The latest non-prerelease GitHub Release is the unified `vX.Y.Z` build.
  local api_url="https://api.github.com/repos/${REPO}/releases/latest"
  local tag
  tag=$(curl -fsSL --connect-timeout 5 "$api_url" 2>/dev/null \
    | grep -E '"tag_name":' \
    | head -1 \
    | sed -E 's/.*"tag_name": *"([^"]+)".*/\1/' || true)
  if [ -z "$tag" ]; then
    fatal "Could not find a vX.Y.Z release on github.com/${REPO}. Pin one with \`KORTIX_VERSION=0.9.0 …\` or use the dev channel (\`KORTIX_CHANNEL=dev\`)."
  fi
  VERSION="$tag"
  ok "Latest release: $VERSION"
}

# ─── Checksum helper ─────────────────────────────────────────────────────────
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    # macOS ships shasum, not sha256sum.
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# ─── A pinned cosign to verify the manifest signature ────────────────────────
# SHA256SUMS and the binary come over the same channel, so on its own the
# checksum proves only that the download was not corrupted. The release
# publishes SHA256SUMS.bundle (Sigstore keyless, built by the release workflow
# — scripts/ci/cosign-sign-blob.sh), which binds the manifest to the workflow's
# OIDC identity. Signature verification is mandatory: if cosign is not on PATH
# the installer fetches a pinned, SHA-256-verified copy, and fails closed when
# it cannot.
cosign_asset_and_sha256() {
  case "${OS}-${ARCH}" in
    linux-x64)
      COSIGN_ASSET="cosign-linux-amd64"
      COSIGN_SHA256="51c91de4d1a42872db0067b48518175e8cb08f6c1d53c21bdc8cb1c552f53afe"
      ;;
    linux-arm64)
      COSIGN_ASSET="cosign-linux-arm64"
      COSIGN_SHA256="c84ae4e7cf6e53144927a255cc74f160d737d916332d2e78eec681ec33b90977"
      ;;
    darwin-x64)
      COSIGN_ASSET="cosign-darwin-amd64"
      COSIGN_SHA256="95e7b4de8ede9874d7e3550e80ba792341490fa6ad33b8dd704dec9fa86943b6"
      ;;
    darwin-arm64)
      COSIGN_ASSET="cosign-darwin-arm64"
      COSIGN_SHA256="b631fe3891235e5359c0564b789b958862b36cb16ef476954caac7e57c150522"
      ;;
    *)
      return 1
      ;;
  esac
}

ensure_cosign() {
  if command -v cosign >/dev/null 2>&1; then
    COSIGN_BIN="$(command -v cosign)"
    return 0
  fi
  if ! cosign_asset_and_sha256; then
    fatal "No pinned cosign build for ${OS}-${ARCH}. Install cosign and re-run."
  fi
  local cache="$INSTALL_HOME/bin/cosign"
  if [ -x "$cache" ] && [ "$(sha256_file "$cache")" = "$COSIGN_SHA256" ]; then
    COSIGN_BIN="$cache"
    return 0
  fi
  local tmp
  tmp="$(mktemp -t kortix-cosign.XXXXXX)"
  info "Downloading cosign ${COSIGN_VERSION} to verify SHA256SUMS…"
  if ! curl -fsSL "https://github.com/sigstore/cosign/releases/download/${COSIGN_VERSION}/${COSIGN_ASSET}" -o "$tmp"; then
    rm -f "$tmp"
    fatal "Could not download cosign ${COSIGN_VERSION}. Install cosign and re-run."
  fi
  if [ "$(sha256_file "$tmp")" != "$COSIGN_SHA256" ]; then
    rm -f "$tmp"
    fatal "Checksum mismatch for cosign ${COSIGN_VERSION}; refusing to run it."
  fi
  mkdir -p "$INSTALL_HOME/bin"
  chmod +x "$tmp"
  mv "$tmp" "$cache"
  COSIGN_BIN="$cache"
  ok "cosign ${COSIGN_VERSION} verified"
}

# ─── Verify the checksum manifest's signature ────────────────────────────────
verify_manifest_signature() {
  local sums_url="$1" sums="$2" bundle
  bundle="$(mktemp -t kortix-sums-bundle.XXXXXX)"
  if ! curl -fsSL "${sums_url}.bundle" -o "$bundle"; then
    rm -f "$bundle" "$sums" "$TMP_BIN"
    fatal "Release ${VERSION} publishes no SHA256SUMS.bundle. Refusing to install without a verified signature."
  fi
  info "Verifying SHA256SUMS signature…"
  if "$COSIGN_BIN" verify-blob "$sums" \
    --bundle "$bundle" \
    --certificate-identity-regexp "^https://github.com/${REPO}/" \
    --certificate-oidc-issuer "https://token.actions.githubusercontent.com" >/dev/null 2>&1; then
    rm -f "$bundle"
    ok "SHA256SUMS signature verified (Sigstore)"
  else
    rm -f "$bundle" "$sums" "$TMP_BIN"
    fatal "SHA256SUMS signature verification failed for ${VERSION}. The manifest was not signed by github.com/${REPO} — refusing to install."
  fi
}

# ─── Download the binary to a temp file ──────────────────────────────────────
download_binary() {
  local url="https://github.com/${REPO}/releases/download/${VERSION}/${ASSET}"
  local sums_url="https://github.com/${REPO}/releases/download/${VERSION}/SHA256SUMS"
  local sums expected actual
  ensure_cosign
  sums="$(mktemp -t kortix-sums.XXXXXX)"
  TMP_BIN="$(mktemp -t kortix-install.XXXXXX)"
  # Verify before anything becomes executable (same rule as the TUI downloader,
  # apps/cli/src/tui-bin.ts): the release publishes SHA256SUMS for every asset,
  # so refuse to install anything the manifest does not cover or that does not
  # match. Fail closed on a missing manifest, a missing line, or a mismatch.
  info "Fetching SHA256SUMS…"
  if ! curl -fsSL "$sums_url" -o "$sums"; then
    rm -f "$sums" "$TMP_BIN"
    fatal "Release ${VERSION} publishes no SHA256SUMS. Refusing to install an unverified binary."
  fi
  expected="$(awk -v asset="$ASSET" '{ name=$2; sub(/^\.\//, "", name); if (name == asset) { print $1; exit } }' "$sums")"
  if [ -z "$expected" ]; then
    rm -f "$sums" "$TMP_BIN"
    fatal "SHA256SUMS lists no checksum for ${ASSET}. Refusing to install an unverified binary."
  fi
  verify_manifest_signature "$sums_url" "$sums"
  info "Downloading ${ASSET}…"
  printf "    ${F}from ${url}${N}\n"
  if ! curl -fsSL "$url" -o "$TMP_BIN"; then
    rm -f "$sums" "$TMP_BIN"
    fatal "Failed to download $url. Check the release page on github.com/${REPO}/releases."
  fi
  actual="$(sha256_file "$TMP_BIN")"
  if [ "$actual" != "$expected" ]; then
    rm -f "$sums" "$TMP_BIN"
    fatal "Checksum mismatch for ${ASSET}: expected ${expected}, got ${actual}. The download is corrupt or tampered with — refusing to install."
  fi
  rm -f "$sums"
  ok "Checksum verified (${expected})"
  chmod +x "$TMP_BIN"
  ok "Downloaded ($(du -h "$TMP_BIN" | awk '{print $1}'))"
}

# ─── Install the binary ──────────────────────────────────────────────────────
install_binary() {
  mkdir -p "$INSTALL_HOME"
  local target="$INSTALL_HOME/$BINARY_NAME"
  mv "$TMP_BIN" "$target"
  chmod +x "$target"
  ok "Installed binary at ${target}"
}

# ─── Symlink it onto $PATH ───────────────────────────────────────────────────
link_onto_path() {
  local target="$INSTALL_HOME/$BINARY_NAME"
  # The bin dir defaults to /usr/local/bin, exactly as before. KORTIX_BIN_DIR
  # exists so a test can drive this installer without touching the box's real
  # PATH (see .agents/skills/learnings 2026-10-03: a fixture write to the real
  # bin dir shadows the installed CLI).
  local bin_dir="${KORTIX_BIN_DIR:-/usr/local/bin}"
  if [ -d "$bin_dir" ] && [ -w "$bin_dir" ]; then
    ln -sf "$target" "${bin_dir}/${BINARY_NAME}"
    ln -sf "$target" "${bin_dir}/${BINARY_NAME}t"
    ok "Symlinked ${bin_dir}/${BINARY_NAME} → ${target}"
    return
  fi
  # Fallback: ~/.local/bin if it exists.
  local local_bin="$HOME/.local/bin"
  if [ -d "$local_bin" ]; then
    mkdir -p "$local_bin"
    ln -sf "$target" "${local_bin}/${BINARY_NAME}"
    ln -sf "$target" "${local_bin}/${BINARY_NAME}t"
    ok "Symlinked ${local_bin}/${BINARY_NAME} → ${target}"
    case ":$PATH:" in
      *":${local_bin}:"*) ;;
      *)
        warn "${local_bin} isn't on your PATH. Add this to your shell rc:"
        printf "    ${C}export PATH=\"\$HOME/.local/bin:\$PATH\"${N}\n"
        ;;
    esac
    return
  fi
  # Last resort: try sudo for /usr/local/bin.
  if command -v sudo >/dev/null 2>&1; then
    info "Linking via sudo (you may be prompted for your password)…"
    if sudo ln -sf "$target" "/usr/local/bin/${BINARY_NAME}" && sudo ln -sf "$target" "/usr/local/bin/${BINARY_NAME}t"; then
      ok "Symlinked /usr/local/bin/${BINARY_NAME} → ${target}"
      return
    fi
  fi
  warn "Could not put kortix on PATH automatically."
  printf "    Run this when convenient:\n"
  printf "    ${C}sudo ln -sf ${target} /usr/local/bin/kortix${N}\n"
}

# ─── Verify installed binary works ───────────────────────────────────────────
verify_install() {
  local target
  target="$(command -v "$BINARY_NAME" 2>/dev/null || true)"
  if [ -z "$target" ]; then
    target="$INSTALL_HOME/$BINARY_NAME"
  fi
  if ! "$target" version >/dev/null 2>&1; then
    warn "Binary installed but \`kortix version\` failed. Try running it directly: $target"
    return
  fi
  ok "kortix --version → $("$target" version | head -1 | sed 's/^[[:space:]]*//')"
}

print_next_steps() {
  printf "\n"
  printf "  ${W}${B}Get started:${N}\n\n"
  printf "    ${C}kortix login${N}             ${F}browser opens — one click to authorize${N}\n"
  printf "    ${C}kortix workspaces ls${N}     ${F}list your workspaces${N}\n"
  printf "    ${C}kortix workspaces link${N}   ${F}bind this directory to a workspace${N}\n"
  printf "    ${C}kortix --help${N}            ${F}every command${N}\n"
  printf "\n"
  printf "  ${F}Update later:${N} ${C}kortix update${N}\n"
  printf "  ${F}Remove:${N}      ${C}kortix uninstall${N}\n"
  printf "\n"
}

# ─── Main ────────────────────────────────────────────────────────────────────
main() {
  print_banner
  section "Preflight"
  command -v curl >/dev/null 2>&1 || fatal "curl is required."
  ok "curl available"
  detect_platform
  ok "Platform detected: ${OS}-${ARCH}"

  section "Fetching binary"
  resolve_version
  download_binary

  section "Installing"
  install_binary
  link_onto_path

  section "Verifying"
  verify_install

  print_next_steps
}

main "$@"
