#!/usr/bin/env bash
# Stage the built Safari Web Extension resources into dist/safari-extension/
# using Safari's manifest (tools/safari-manifest.mjs). Run ./setup.sh first.
set -euo pipefail
exec "$(dirname "$0")/package.sh" --safari "$@"
