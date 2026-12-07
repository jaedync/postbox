#!/bin/sh
# Install a verified prebuilt Postbox release binary from GitHub Releases.
# Checks SHA256SUMS.txt before extracting any archive.

set -eu

REPO="${POSTBOX_REPO:-jaedync/postbox}"
INSTALL_DIR="${POSTBOX_INSTALL_DIR:-${HOME}/.local/bin}"
VERSION="${POSTBOX_VERSION:-}"

die() {
  printf 'postbox install error: %s\n' "$1" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1
}

download() {
  url="$1"
  out="$2"
  if need_cmd curl; then
    curl -fsSL --proto '=https' --tlsv1.2 -o "$out" "$url"
  elif need_cmd wget; then
    wget -q --https-only -O "$out" "$url"
  else
    die "curl or wget is required"
  fi
}

sha256_file() {
  file="$1"
  if need_cmd sha256sum; then
    sha256sum "$file" | awk '{ print $1 }'
  elif need_cmd shasum; then
    shasum -a 256 "$file" | awk '{ print $1 }'
  else
    die "sha256sum or shasum is required to verify release checksums"
  fi
}

# Validate REPO format to prevent URL manipulation.
case "$REPO" in
  *[!A-Za-z0-9._/-]* | "" | /* | */ | */*/*)
    die "invalid POSTBOX_REPO value: $REPO"
    ;;
  */*) ;;
  *)
    die "POSTBOX_REPO must be in owner/repo format: $REPO"
    ;;
esac

# Detect OS and CPU architecture.
OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Linux) OS_TARGET="unknown-linux-gnu" ;;
  Darwin) OS_TARGET="apple-darwin" ;;
  *) die "unsupported operating system: $OS_RAW" ;;
esac

case "$ARCH_RAW" in
  x86_64 | amd64) ARCH_TARGET="x86_64" ;;
  aarch64 | arm64) ARCH_TARGET="aarch64" ;;
  *) die "unsupported CPU architecture: $ARCH_RAW" ;;
esac

TARGET="${ARCH_TARGET}-${OS_TARGET}"

need_cmd tar || die "tar is required"
need_cmd mktemp || die "mktemp is required"

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

# Resolve latest release tag when POSTBOX_VERSION is unset.
if [ -z "$VERSION" ]; then
  API_URL="https://api.github.com/repos/${REPO}/releases/latest"
  download "$API_URL" "${TMP_DIR}/release.json"
  VERSION="$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${TMP_DIR}/release.json" | head -n 1)"
  [ -n "$VERSION" ] || die "failed to resolve latest release tag from ${API_URL}"
fi

# Validate release version tag format.
case "$VERSION" in
  v*[!A-Za-z0-9._-]*)
    die "invalid release version tag: $VERSION"
    ;;
  v?*) ;;
  *)
    die "release version tag must start with 'v': $VERSION"
    ;;
esac

ARCHIVE="postbox-${VERSION}-${TARGET}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"

printf 'Downloading %s (%s)...\n' "$ARCHIVE" "$VERSION"
download "${BASE_URL}/${ARCHIVE}" "${TMP_DIR}/${ARCHIVE}"
download "${BASE_URL}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"

EXPECTED_SHA="$(awk -v file="$ARCHIVE" '$2 == file || $2 == ("*" file) { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt")"
[ -n "$EXPECTED_SHA" ] || die "checksum entry for ${ARCHIVE} not found in SHA256SUMS.txt"

ACTUAL_SHA="$(sha256_file "${TMP_DIR}/${ARCHIVE}")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  die "SHA-256 mismatch for ${ARCHIVE}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}"
fi

printf 'Verified SHA-256 checksum for %s.\n' "$ARCHIVE"

tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "$TMP_DIR"

EXTRACTED_BIN=""
if [ -f "${TMP_DIR}/postbox-${VERSION}-${TARGET}/postbox" ]; then
  EXTRACTED_BIN="${TMP_DIR}/postbox-${VERSION}-${TARGET}/postbox"
elif [ -f "${TMP_DIR}/postbox" ]; then
  EXTRACTED_BIN="${TMP_DIR}/postbox"
else
  die "postbox binary not found inside ${ARCHIVE}"
fi

mkdir -p "$INSTALL_DIR"
STAGE_BIN="${INSTALL_DIR}/.postbox.tmp.$$"
cp "$EXTRACTED_BIN" "$STAGE_BIN"
chmod 0755 "$STAGE_BIN"
mv -f "$STAGE_BIN" "${INSTALL_DIR}/postbox"

printf 'Installed postbox to %s/postbox\n' "$INSTALL_DIR"
"${INSTALL_DIR}/postbox" --version

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    printf 'Add %s to your PATH:\n  export PATH="%s:$PATH"\n' "$INSTALL_DIR" "$INSTALL_DIR"
    ;;
esac
