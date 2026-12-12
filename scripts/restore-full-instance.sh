#!/usr/bin/env bash
set -Ee -o pipefail
umask 077

[ -n "$ECC_DATA_DIR" ] || { echo "Set ECC_DATA_DIR." >&2; exit 1; }
[ -n "$ECC_BACKUP_SERVICE" ] || { echo "Set ECC_BACKUP_SERVICE." >&2; exit 1; }
[ -n "$AGE_IDENTITY_FILE" ] || { echo "Set AGE_IDENTITY_FILE." >&2; exit 1; }
[ -n "$ECC_BACKUP_FILE" ] || { echo "Set ECC_BACKUP_FILE." >&2; exit 1; }

for cmd in systemctl age tar sha256sum realpath mktemp date node find awk timeout stat; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing required command: $cmd" >&2; exit 1; }
done

systemctl cat "$ECC_BACKUP_SERVICE" >/dev/null 2>&1 || { echo "Unknown systemd service: $ECC_BACKUP_SERVICE" >&2; exit 1; }
if systemctl is-active --quiet "$ECC_BACKUP_SERVICE"; then
  echo "ECC service is active. Stop it before restoring data." >&2
  exit 1
fi

[ -r "$AGE_IDENTITY_FILE" ] || { echo "Age identity is not readable." >&2; exit 1; }

# Validate resource limits before hashing, decrypting or asking tar to inspect
# the archive. The decrypted archive cap also protects the temporary filesystem.
MAX_BYTES="${ECC_RESTORE_MAX_BYTES:-10737418240}"
MAX_ENTRIES="${ECC_RESTORE_MAX_ENTRIES:-100000}"
MAX_ARCHIVE_BYTES="${ECC_RESTORE_MAX_ARCHIVE_BYTES:-12884901888}"
LIST_TIMEOUT="${ECC_RESTORE_LIST_TIMEOUT_SECONDS:-120}"
EXTRACT_TIMEOUT="${ECC_RESTORE_EXTRACT_TIMEOUT_SECONDS:-1800}"
for setting in MAX_BYTES MAX_ENTRIES MAX_ARCHIVE_BYTES LIST_TIMEOUT EXTRACT_TIMEOUT; do
  value="${!setting}"
  [[ "$value" =~ ^[1-9][0-9]*$ ]] || { echo "$setting must be a positive integer." >&2; exit 1; }
done
(( MAX_ARCHIVE_BYTES <= 9007199254740991 )) || { echo "ECC_RESTORE_MAX_ARCHIVE_BYTES is too large." >&2; exit 1; }
MAX_ARCHIVE_BLOCKS=$(( (MAX_ARCHIVE_BYTES + 511) / 512 ))

BACKUP="$(realpath "$ECC_BACKUP_FILE")"
[ -f "$BACKUP" ] || { echo "Backup file not found." >&2; exit 1; }
BACKUP_SIZE="$(stat -c '%s' "$BACKUP")"
(( BACKUP_SIZE <= MAX_ARCHIVE_BYTES + 16777216 )) || { echo "Encrypted backup exceeds the configured archive size limit." >&2; exit 1; }
SIDECAR="$BACKUP.sha256"
[ -f "$SIDECAR" ] || { echo "Backup SHA-256 sidecar is missing." >&2; exit 1; }
read -r EXPECTED_DIGEST _ < "$SIDECAR"
[[ "$EXPECTED_DIGEST" =~ ^[a-fA-F0-9]{64}$ ]] || { echo "Invalid SHA-256 sidecar." >&2; exit 1; }
ACTUAL_DIGEST="$(sha256sum "$BACKUP" | awk '{print $1}')"
[ "$EXPECTED_DIGEST" = "$ACTUAL_DIGEST" ] || { echo "Backup SHA-256 mismatch." >&2; exit 1; }

TARGET="$(realpath -m "$ECC_DATA_DIR")"
[ "$TARGET" != "/" ] || { echo "Refusing to replace the filesystem root." >&2; exit 1; }
[ ! -L "$ECC_DATA_DIR" ] || { echo "Refusing to replace a symlink data directory." >&2; exit 1; }
case "$BACKUP" in
  "$TARGET/"*) echo "Restore backup must be outside ECC_DATA_DIR." >&2; exit 1 ;;
esac
PARENT="$(dirname "$TARGET")"
mkdir -p "$PARENT"
WORK="$(mktemp -d "$PARENT/.ecc-restore.XXXXXX")"
STAGING="$WORK/data"
mkdir -m 700 "$STAGING"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ROLLBACK="$TARGET.pre-restore-$STAMP"
MOVED_OLD=0
cleanup() {
  if [ "$MOVED_OLD" -eq 1 ] && [ ! -e "$TARGET" ] && [ -e "$ROLLBACK" ]; then
    mv "$ROLLBACK" "$TARGET"
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# Limit the decrypted compressed archive size even if the encrypted input
# passes its checksum. Bash ulimit uses 512-byte blocks on Linux.
if ! (ulimit -f "$MAX_ARCHIVE_BLOCKS" || exit 1; age -d -i "$AGE_IDENTITY_FILE" -o "$WORK/backup.tar.gz" "$BACKUP"); then
  echo "Backup decryption failed or exceeded ECC_RESTORE_MAX_ARCHIVE_BYTES." >&2
  exit 1
fi

ARCHIVE_LIST="$WORK/archive.list"
# GNU tar listing must finish within a wall-clock budget and may emit no more
# than MAX_ENTRIES names. Validate paths in the same bounded pass.
if ! timeout --signal=TERM --kill-after=5s "${LIST_TIMEOUT}s" tar --quoting-style=escape -tzf "$WORK/backup.tar.gz" |
  awk -v max_entries="$MAX_ENTRIES" '
    {
      entries++
      if (entries > max_entries) {
        print "Archive exceeds ECC_RESTORE_MAX_ENTRIES." > "/dev/stderr"
        exit 1
      }
      entry = $0
      if (entry ~ /^\// || entry ~ /(^|\/)\.\.(\/|$)/) {
        print "Archive contains an unsafe path." > "/dev/stderr"
        exit 1
      }
      print entry
    }
  ' > "$ARCHIVE_LIST"; then
  echo "Backup archive listing failed path, entry-count or time-limit validation; refusing restore." >&2
  exit 1
fi

if timeout --signal=TERM --kill-after=5s "${LIST_TIMEOUT}s" tar -tvzf "$WORK/backup.tar.gz" | awk -v max_bytes="$MAX_BYTES" -v max_entries="$MAX_ENTRIES" '
  $1 !~ /^[-d]/ { bad_type = 1 }
  {
    entries++
    if (entries > max_entries) too_many = 1
    if ($1 ~ /^-/) {
      if ($3 !~ /^[0-9]+$/) bad_size = 1
      else total_bytes += $3
    }
    if (total_bytes > max_bytes) too_large = 1
  }
  END {
    if (bad_type) { print "Archive contains a link or special file." > "/dev/stderr"; exit 1 }
    if (bad_size) { print "Archive contains an invalid file size." > "/dev/stderr"; exit 1 }
    if (too_many) { print "Archive exceeds ECC_RESTORE_MAX_ENTRIES." > "/dev/stderr"; exit 1 }
    if (too_large) { print "Archive exceeds ECC_RESTORE_MAX_BYTES." > "/dev/stderr"; exit 1 }
  }'; then
  :
else
  echo "Backup archive failed safety or resource-limit validation; refusing extraction." >&2
  exit 1
fi

timeout --signal=TERM --kill-after=5s "${EXTRACT_TIMEOUT}s" tar --no-same-owner -xzf "$WORK/backup.tar.gz" -C "$STAGING"
[ -f "$STAGING/ecc_store.json" ] || { echo "Archive does not contain ecc_store.json at its root." >&2; exit 1; }
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$STAGING/ecc_store.json"
find "$STAGING" -type d -exec chmod 700 {} +
find "$STAGING" -type f -exec chmod 600 {} +

if [ -e "$TARGET" ]; then
  [ ! -e "$ROLLBACK" ] || { echo "Rollback path already exists: $ROLLBACK" >&2; exit 1; }
  MOVED_OLD=1
  mv "$TARGET" "$ROLLBACK"
fi
mv "$STAGING" "$TARGET"
MOVED_OLD=0

echo "Full-instance restore completed into: $TARGET"
if [ -e "$ROLLBACK" ]; then
  echo "Previous data directory retained for rollback: $ROLLBACK"
fi
echo "Start ECC only after verifying secrets, application version and restored data."
