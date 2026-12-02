#!/bin/sh
# Xcode Run Script phase: copy staged Safari Web Extension resources from
# dist/safari-extension/ into the app extension bundle.
#
# Pass --delete for macOS (whose resources live in Contents/Resources/).
# Do NOT pass --delete for iOS: an iOS .appex bundle places resources at the
# bundle root alongside the executable and Info.plist, so --delete would remove
# them. Use Clean Build Folder in Xcode before archiving iOS if files were
# deleted or renamed.
set -eu

DELETE=""
if [ "${1:-}" = "--delete" ]; then
  DELETE="--delete"
fi

ROOT="${PROJECT_DIR}/.."
SRC="${ROOT}/dist/safari-extension"
if [ ! -f "${SRC}/manifest.json" ]; then
  echo "error: Missing ${SRC}/manifest.json. Run './setup.sh && ./scripts/package-safari.sh' from the repository root first." >&2
  exit 1
fi

# Guard against archiving stale JavaScript/CSS/manifest after editing extension/
# or the Safari manifest generator.
if [ -n "$(find "${ROOT}/extension" "${ROOT}/tools/safari-manifest.mjs" -type f -not -name '.DS_Store' -newer "${SRC}/manifest.json" 2>/dev/null | head -n 1)" ]; then
  echo "error: ${SRC} is older than extension/ or tools/safari-manifest.mjs. Re-run './scripts/package-safari.sh' before building." >&2
  exit 1
fi

DEST="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}"
mkdir -p "${DEST}"
if [ -n "${DELETE}" ]; then
  rsync -a --delete --exclude='.DS_Store' "${SRC}/" "${DEST}/"
else
  rsync -a --exclude='.DS_Store' "${SRC}/" "${DEST}/"
fi
