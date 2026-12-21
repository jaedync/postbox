#!/usr/bin/env bash
# WAL-safe SQLite snapshot and optional restic backup helper for Postbox.
# The restic backup also holds the files of artifacts. The key of file links stays out:
# a hub without the key makes a new one, and then old links end.
# Never prints secrets, tokens, or restic passwords.

set -euo pipefail
umask 077

DATA_DIR="${POSTBOX_DATA_DIR:-/var/lib/postbox}"
BACKUP_DIR="${POSTBOX_BACKUP_DIR:-}"
POSTBOX_BIN="${POSTBOX_BIN:-}"
RESTIC_PRUNE="${POSTBOX_RESTIC_PRUNE:-0}"
KEEP_DAILY="${RESTIC_KEEP_DAILY:-14}"
KEEP_WEEKLY="${RESTIC_KEEP_WEEKLY:-8}"
KEEP_MONTHLY="${RESTIC_KEEP_MONTHLY:-6}"

usage() {
  cat <<'EOF'
Usage: deploy/postbox-backup.sh [options]

Create a WAL-safe SQLite snapshot of Postbox and optionally upload it to restic.
The restic upload also includes the artifact files in <data-dir>/blobs.
A snapshot in --backup-dir holds the database only.

Options:
  --data-dir <path>      Postbox data directory (default: POSTBOX_DATA_DIR or /var/lib/postbox)
  --backup-dir <path>    Optional local directory to keep a timestamped snapshot copy
  --postbox-bin <path>   Path to the postbox binary (optional; falls back to sqlite3 .backup)
  -h, --help             Show this help text

Environment variables:
  POSTBOX_DATA_DIR       Source data directory containing postbox.db
  POSTBOX_BACKUP_DIR     Local directory for timestamped snapshot copies
  POSTBOX_BIN            Path to postbox executable
  RESTIC_REPOSITORY      When set, uploads the verified snapshot and the artifact files with restic
  RESTIC_PASSWORD_FILE   Path to restic password file (handled by restic; never printed)
  POSTBOX_RESTIC_PRUNE   Set to 1 to run restic forget --prune after backup
EOF
}

die() {
  printf 'postbox-backup error: %s\n' "$1" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir)
      [[ $# -ge 2 ]] || die "--data-dir requires a value"
      DATA_DIR="$2"
      shift 2
      ;;
    --backup-dir)
      [[ $# -ge 2 ]] || die "--backup-dir requires a value"
      BACKUP_DIR="$2"
      shift 2
      ;;
    --postbox-bin)
      [[ $# -ge 2 ]] || die "--postbox-bin requires a value"
      POSTBOX_BIN="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

if [[ -z "$BACKUP_DIR" && -z "${RESTIC_REPOSITORY:-}" ]]; then
  die "set POSTBOX_BACKUP_DIR (--backup-dir) or RESTIC_REPOSITORY so the snapshot has a destination"
fi

DB_PATH="${DATA_DIR}/postbox.db"
[[ -f "$DB_PATH" ]] || die "SQLite database not found at ${DB_PATH}"

if [[ -z "$POSTBOX_BIN" ]]; then
  if command -v postbox >/dev/null 2>&1; then
    POSTBOX_BIN="$(command -v postbox)"
  elif [[ -x /usr/local/bin/postbox ]]; then
    POSTBOX_BIN="/usr/local/bin/postbox"
  fi
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/postbox-backup.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SNAPSHOT_PATH="${TMP_DIR}/postbox.db"

if [[ "$SNAPSHOT_PATH" == *"'"* || "$SNAPSHOT_PATH" == *$'\n'* ]]; then
  die "unsafe temporary snapshot path"
fi

# Prefer native `postbox backup`; fall back to `sqlite3 .backup` for older binaries.
if [[ -n "$POSTBOX_BIN" && -x "$POSTBOX_BIN" ]] && "$POSTBOX_BIN" backup --help >/dev/null 2>&1; then
  "$POSTBOX_BIN" backup "$SNAPSHOT_PATH" --data-dir "$DATA_DIR"
elif command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB_PATH" ".timeout 5000" ".backup '${SNAPSHOT_PATH}'"
else
  die "neither 'postbox backup' nor 'sqlite3' is available"
fi

[[ -f "$SNAPSHOT_PATH" ]] || die "snapshot file was not created"
chmod 0600 "$SNAPSHOT_PATH"

if command -v sqlite3 >/dev/null 2>&1; then
  CHECK_RESULT="$(sqlite3 "$SNAPSHOT_PATH" "PRAGMA quick_check;" | tr -d '\r')"
  if [[ "$CHECK_RESULT" != "ok" ]]; then
    die "SQLite integrity check failed: ${CHECK_RESULT}"
  fi
fi

if [[ -n "$BACKUP_DIR" ]]; then
  mkdir -p "$BACKUP_DIR"
  DEST_FILE="${BACKUP_DIR}/postbox-${TIMESTAMP}.db"
  STAGE_FILE="${BACKUP_DIR}/.postbox-${TIMESTAMP}.db.tmp.$$"
  cp "$SNAPSHOT_PATH" "$STAGE_FILE"
  chmod 0600 "$STAGE_FILE"
  mv -f "$STAGE_FILE" "$DEST_FILE"
  printf 'Saved local Postbox backup to %s\n' "$DEST_FILE"
fi

if [[ -n "${RESTIC_REPOSITORY:-}" ]]; then
  command -v restic >/dev/null 2>&1 || die "RESTIC_REPOSITORY is set but restic is not installed"
  restic backup \
    --tag postbox \
    --stdin \
    --stdin-filename postbox.db \
    < "$SNAPSHOT_PATH"
  printf 'Uploaded Postbox snapshot (%s) to restic repository.\n' "$TIMESTAMP"

  # The files go after the database: a file that the snapshot names is then in the backup.
  # A stored file never changes. "tmp" holds uploads that are not complete.
  BLOBS_DIR="${DATA_DIR%/}/blobs"
  if [[ -d "$BLOBS_DIR" ]]; then
    restic backup \
      --tag postbox \
      --exclude "${BLOBS_DIR}/tmp" \
      "$BLOBS_DIR"
    printf 'Uploaded Postbox artifact files (%s) to restic repository.\n' "$TIMESTAMP"
  fi

  if [[ "$RESTIC_PRUNE" == "1" ]]; then
    restic forget \
      --tag postbox \
      --keep-daily "$KEEP_DAILY" \
      --keep-weekly "$KEEP_WEEKLY" \
      --keep-monthly "$KEEP_MONTHLY" \
      --prune
  fi
fi
