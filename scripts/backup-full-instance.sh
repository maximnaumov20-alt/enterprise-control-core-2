#!/usr/bin/env bash
set -Ee -o pipefail
umask 077

[ -n "$ECC_DATA_DIR" ] || { echo "Set ECC_DATA_DIR." >&2; exit 1; }
[ -n "$ECC_BACKUP_DIR" ] || { echo "Set ECC_BACKUP_DIR." >&2; exit 1; }
[ -n "$ECC_BACKUP_SERVICE" ] || { echo "Set ECC_BACKUP_SERVICE to the systemd unit running ECC." >&2; exit 1; }
[ -n "$AGE_RECIPIENT" ] || { echo "Set AGE_RECIPIENT." >&2; exit 1; }

for cmd in systemctl age tar sha256sum realpath mktemp date; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing required command: $cmd" >&2; exit 1; }
done

systemctl cat "$ECC_BACKUP_SERVICE" >/dev/null 2>&1 || { echo "Unknown systemd service: $ECC_BACKUP_SERVICE" >&2; exit 1; }
if systemctl is-active --quiet "$ECC_BACKUP_SERVICE"; then
  echo "ECC service is active. Stop it before taking a consistent full-instance backup." >&2
  exit 1
fi

SOURCE="$(realpath "$ECC_DATA_DIR")"
[ -d "$SOURCE" ] || { echo "ECC_DATA_DIR does not exist: $SOURCE" >&2; exit 1; }
[ -f "$SOURCE/ecc_store.json" ] || { echo "ecc_store.json not found in ECC_DATA_DIR." >&2; exit 1; }
[[ "$AGE_RECIPIENT" == age1* ]] || { echo "AGE_RECIPIENT must be an age public recipient." >&2; exit 1; }

mkdir -p "$ECC_BACKUP_DIR"
chmod 700 "$ECC_BACKUP_DIR"
DEST="$(realpath "$ECC_BACKUP_DIR")"
[ "$DEST" != "$SOURCE" ] || { echo "Backup destination must be outside ECC_DATA_DIR." >&2; exit 1; }
case "$DEST/" in
  "$SOURCE/"*) echo "Backup destination must be outside ECC_DATA_DIR." >&2; exit 1 ;;
esac

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_DIR="$(mktemp -d "$DEST/.ecc-backup.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
# Include the unique mktemp suffix so two backups started in the same second
# cannot overwrite one another.
RUN_ID="${TMP_DIR##*.ecc-backup.}"
NAME="ecc-full-$STAMP-$RUN_ID.tar.gz.age"
FINAL="$DEST/$NAME"
TMP_ARCHIVE="$TMP_DIR/$NAME"

tar -czf - -C "$SOURCE" . | age -r "$AGE_RECIPIENT" -o "$TMP_ARCHIVE"
chmod 600 "$TMP_ARCHIVE"
DIGEST="$(sha256sum "$TMP_ARCHIVE" | awk '{print $1}')"
printf '%s  %s\n' "$DIGEST" "$NAME" > "$TMP_DIR/$NAME.sha256"
chmod 600 "$TMP_DIR/$NAME.sha256"
# Publish the checksum first and the archive last. The archive is the visible
# completion marker, so consumers never see a final archive without its sidecar.
mv "$TMP_DIR/$NAME.sha256" "$FINAL.sha256"
mv "$TMP_ARCHIVE" "$FINAL"

echo "Encrypted full-instance backup created: $FINAL"
echo "SHA-256 sidecar: $FINAL.sha256"
