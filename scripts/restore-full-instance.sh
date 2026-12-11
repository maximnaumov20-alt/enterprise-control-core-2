#!/usr/bin/env bash
set -Ee -o pipefail
umask 077

[ -n "$ECC_DATA_DIR" ] || { echo "Set ECC_DATA_DIR." >&2; exit 1; }
[ -n "$ECC_BACKUP_SERVICE" ] || { echo "Set ECC_BACKUP_SERVICE." >&2; exit 1; }
[ -n "$AGE_IDENTITY_FILE" ] || { echo "Set AGE_IDENTITY_FILE." >&2; exit 1; }
[ -n "$ECC_BACKUP_FILE" ] || { echo "Set ECC_BACKUP_FILE." >&2; exit 1; }

for cmd in systemctl age tar sha256sum realpath mktemp date node find; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing required command: $cmd" >&2; exit 1; }
done

systemctl cat "$ECC_BACKUP_SERVICE" >/dev/null 2>&1 || { echo "Unknown systemd service: $ECC_BACKUP_SERVICE" >&2; exit 1; }
if systemctl is-active --quiet "$ECC_BACKUP_SERVICE"; then
  echo "ECC service is active. Stop it before restoring data." >&2
  exit 1
fi

[ -r "$AGE_IDENTITY_FILE" ] || { echo "Age identity is not readable." >&2; exit 1; }
BACKUP="$(realpath "$ECC_BACKUP_FILE")"
[ -f "$BACKUP" ] || { echo "Backup file not found." >&2; exit 1; }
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

age -d -i "$AGE_IDENTITY_FILE" -o "$WORK/backup.tar.gz" "$BACKUP"
while IFS= read -r ENTRY; do
  case "/$ENTRY/" in
    *"/../"*) echo "Unsafe path in backup archive: $ENTRY" >&2; exit 1 ;;
  esac
  case "$ENTRY" in
    /*) echo "Absolute path in backup archive: $ENTRY" >&2; exit 1 ;;
  esac
done < <(tar -tzf "$WORK/backup.tar.gz")

if tar -tvzf "$WORK/backup.tar.gz" | awk '$1 !~ /^[-d]/ { bad = 1 } END { exit bad }'; then
  :
else
  echo "Backup archive contains a link or special file; refusing extraction." >&2
  exit 1
fi

tar --no-same-owner -xzf "$WORK/backup.tar.gz" -C "$STAGING"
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
