# Integrity helpers for the self-host EC2 bootstrap.
#
# Rendered into the cloud-init user-data script by templates/user-data.sh.tftpl
# and sourced directly by the unit tests. Functions only: sourcing this file
# changes nothing on the box.

# verify_gpg_key_fingerprint <key-file> <expected-fingerprint>
# Refuses a public key whose first primary fingerprint is not the pinned one.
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
    echo "FATAL: GPG key fingerprint mismatch for $key_file (expected ${expected:-none}, got ${actual:-none}, primary keys ${pub_count})" >&2
    return 1
  fi
}

# fetch_sha256_verified <url> <destination> <expected-sha256>
# Downloads <url> and keeps it only when its SHA-256 matches the pinned digest.
fetch_sha256_verified() {
  local url="$1" dest="$2" expected="$3" actual
  rm -f "$dest"
  if ! curl --fail --silent --show-error --location --retry 3 "$url" --output "$dest"; then
    rm -f "$dest"
    echo "FATAL: failed to download $url" >&2
    return 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$dest" | awk '{print $1}')"
  else
    actual="$(shasum -a 256 "$dest" | awk '{print $1}')"
  fi
  expected="$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')"
  if [ "$actual" != "$expected" ]; then
    rm -f "$dest"
    echo "FATAL: SHA-256 mismatch for $url (expected $expected, got $actual)" >&2
    return 1
  fi
}

# fetch_gpg_verified <file-url> <key-url> <expected-key-fingerprint> <destination>
# Pins the signer key fingerprint, downloads <file-url>.sig and the file, and
# keeps the file only when its detached GPG signature verifies.
fetch_gpg_verified() {
  local url="$1" key_url="$2" expected_fingerprint="$3" dest="$4"
  local sig="${dest}.sig" key="${dest}.key" homedir rc=0 verify_output expected_normalized
  expected_normalized="$(printf '%s' "$expected_fingerprint" | tr -d '[:space:]' | tr '[:lower:]' '[:upper:]')"
  homedir="$(mktemp -d)"
  rm -f "$dest" "$sig" "$key"
  if ! curl --fail --silent --show-error --location --retry 3 "$key_url" --output "$key"; then
    echo "FATAL: failed to download GPG key $key_url" >&2
    rc=1
  elif ! verify_gpg_key_fingerprint "$key" "$expected_fingerprint"; then
    rc=1
  elif ! curl --fail --silent --show-error --location --retry 3 "${url}.sig" --output "$sig"; then
    echo "FATAL: failed to download signature ${url}.sig" >&2
    rc=1
  elif ! curl --fail --silent --show-error --location --retry 3 "$url" --output "$dest"; then
    echo "FATAL: failed to download $url" >&2
    rc=1
  elif ! gpg --batch --quiet --homedir "$homedir" --import "$key"; then
    echo "FATAL: failed to import GPG key $key_url" >&2
    rc=1
  elif ! verify_output="$(gpg --batch --quiet --homedir "$homedir" --status-fd=1 --verify "$sig" "$dest" 2>&1)"; then
    echo "FATAL: GPG signature verification failed for $url" >&2
    rc=1
  elif ! printf '%s\n' "$verify_output" | awk -v fpr="$expected_normalized" '$1 == "[GNUPG:]" && $2 == "VALIDSIG" { for (i = 3; i <= NF; i++) if (toupper($i) == fpr) found = 1 } END { exit !found }'; then
    echo "FATAL: GPG signature for $url was not made by the pinned key" >&2
    rc=1
  fi
  rm -rf "$homedir"
  rm -f "$sig" "$key"
  if [ "$rc" -ne 0 ]; then
    rm -f "$dest"
  fi
  return "$rc"
}
