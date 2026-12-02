#!/usr/bin/env bash
# Run the unit tests' parity and quality floors (tests/unit/parity.test.mjs)
# with a candidate model in place of the shipped one, in a scratch git worktree,
# so this checkout's extension/model is never touched.
#
#   tools/student/unit.sh MODEL.onnx [REF]    # defaults to the measured #70 revision
#   ALL=1 tools/student/unit.sh MODEL.onnx    # the whole unit suite, not only parity.test.mjs
#
# Needs this checkout set up (setup.sh --dev: extension/vendor, tests/.venv,
# node_modules and tests/node_modules).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
MODEL=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
REF=${2:-e61c7a5cb4918d1c0cff74aaf0cff17eddfd3990}
if ! git -C "$ROOT" rev-parse --verify --quiet "$REF^{commit}" >/dev/null; then
  echo "Missing test revision $REF. Fetch refs/pull/70/head from upstream, or pass a local test revision." >&2
  exit 2
fi
WORK=$(mktemp -d "${TMPDIR:-/tmp}/student-unit.XXXXXX")
trap 'git -C "$ROOT" worktree remove --force "$WORK" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT
git -C "$ROOT" worktree add --detach "$WORK" "$REF" >/dev/null
mkdir -p "$WORK/extension/model" "$WORK/extension/vendor"
cp "$ROOT"/extension/vendor/* "$WORK/extension/vendor/"
cp "$MODEL" "$WORK/extension/model/spleeter-2stems.onnx"
ln -s "$ROOT/tests/.venv" "$WORK/tests/.venv"
for modules in node_modules tests/node_modules; do
  [[ -d "$ROOT/$modules" ]] && ln -s "$ROOT/$modules" "$WORK/$modules"
done
echo "tests at $(git -C "$WORK" rev-parse --short HEAD), model $(shasum -a 256 "$MODEL" | cut -c1-12) $MODEL"
cd "$WORK/tests"
if [[ "${ALL:-}" == 1 ]]; then
  node --test unit/*.test.mjs  # the whole unit suite (npm run unit)
else
  node --test unit/parity.test.mjs
fi
