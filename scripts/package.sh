#!/usr/bin/env bash
# Package the extension for release:
#   ./scripts/package.sh           writes dist/musicless-<version>.zip (Chrome/Edge)
#                                  and dist/musicless-<version>-firefox.zip (Firefox)
#   ./scripts/package.sh --safari  stages dist/safari-extension/ with Safari's manifest
#
# Run ./setup.sh first: the model and the runtime are built, not committed.
# Packages hold the files git tracks in extension/ plus the built files,
# so nothing else in the folder can slip in. In a source archive (git
# archive, as submitted to Mozilla) the files in extension/ are the tracked
# ones. Test diagnostics live under tests/. Sorted entries and fixed
# timestamps make the zips reproducible.
set -euo pipefail
cd "$(dirname "$0")/.."

MODE="zips"
if [ "${1:-}" = "--safari" ]; then
  MODE="safari"
  shift
fi
if [ "$#" -ne 0 ]; then
  echo "Usage: $0 [--safari]" >&2
  exit 1
fi

# Always rebuild: source changes cannot leave a stale content script.
npm run build

python3 - "$MODE" <<'PY'
import hashlib, json, os, re, shutil, subprocess, sys, zipfile

mode = sys.argv[1]
BUILT = ["content.bundle.js", "model/spleeter-2stems.onnx", "vendor/ort.wasm.min.mjs",
         "vendor/ort-wasm-simd-threaded.mjs", "vendor/ort-wasm-simd-threaded.wasm"]
SAFARI_ONLY = {"safari-silence.js"}
for name in BUILT:
    if not os.path.isfile(os.path.join("extension", name)):
        sys.exit(f"Missing extension/{name}: run ./setup.sh first.")
if os.path.exists(".git"):
    listed = subprocess.run(["git", "ls-files", "-z", "extension"], check=True, capture_output=True, text=True).stdout
    tracked = {os.path.relpath(path, "extension") for path in listed.split("\0") if path}
else:
    tracked = {os.path.relpath(os.path.join(folder, name), "extension")
               for folder, _, names in os.walk("extension") for name in names}
    tracked = {name for name in tracked if not name.startswith(("model/", "vendor/", ".")) and "/." not in name}
files = sorted(tracked | set(BUILT))

# Only the tested build goes out: the model setup.sh builds, and no test key.
manifest = json.load(open("extension/manifest.json"))
if "musicless_test" in manifest:
    sys.exit("extension/manifest.json has the test harness's musicless_test key.")
expected = json.load(open("tools/dependencies.json"))["model_sha256"]
model = hashlib.sha256(open("extension/model/spleeter-2stems.onnx", "rb").read()).hexdigest()
if model != expected:
    sys.exit(f"extension/model/spleeter-2stems.onnx is not the model setup.sh builds (sha256 {model}).")

version = manifest["version"]
os.makedirs("dist", exist_ok=True)

if mode == "safari":
    pbxproj_path = "safari/Musicless.xcodeproj/project.pbxproj"
    if os.path.isfile(pbxproj_path):
        pbxproj = open(pbxproj_path, encoding="utf8").read()
        versions = set(re.findall(r"\bMARKETING_VERSION\s*=\s*([^;\s]+)\s*;", pbxproj))
        if versions != {version}:
            sys.exit(
                f"safari/Musicless.xcodeproj MARKETING_VERSION ({sorted(versions)}) "
                f"does not match extension/manifest.json version ({version})."
            )
    safari_manifest = subprocess.run(
        ["node", "tools/safari-manifest.mjs", "extension/manifest.json"],
        check=True,
        capture_output=True,
    ).stdout
    out = os.path.join("dist", "safari-extension")
    staging = os.path.join("dist", ".safari-extension.tmp")
    if os.path.exists(staging):
        shutil.rmtree(staging)
    os.makedirs(staging)
    try:
        for name in files:
            dest = os.path.join(staging, name)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            if name == "manifest.json":
                with open(dest, "wb") as target:
                    target.write(safari_manifest)
            else:
                shutil.copy2(os.path.join("extension", name), dest)
        if os.path.exists(out):
            shutil.rmtree(out)
        os.replace(staging, out)
    except Exception:
        if os.path.exists(staging):
            shutil.rmtree(staging)
        raise
    size = sum(os.path.getsize(os.path.join("extension", name)) for name in files) / 2**20
    print(f"{out}: {len(files)} files, {size:.1f} MiB staged for Safari")
    sys.exit(0)

zip_files = [name for name in files if name not in SAFARI_ONLY]

def package(out, manifest_json=None):
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in zip_files:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            if name == "manifest.json" and manifest_json:
                data = manifest_json
            else:
                with open(os.path.join("extension", name), "rb") as source:
                    data = source.read()
            archive.writestr(info, data, compresslevel=9)
    digest = hashlib.sha256(open(out, "rb").read()).hexdigest()
    size = os.path.getsize(out) / 2**20
    print(f"{out}: {len(zip_files)} files, {size:.1f} MiB\nsha256 {digest}")

unpacked = sum(os.path.getsize(os.path.join("extension", name)) for name in zip_files) / 2**20
print(f"{len(zip_files)} files, {unpacked:.1f} MiB unpacked")
package(f"dist/musicless-{version}.zip")
# Firefox's manifest comes from tools/firefox-manifest.mjs, which the browser
# tests use too.
package(f"dist/musicless-{version}-firefox.zip", subprocess.run(
    ["node", "tools/firefox-manifest.mjs", "extension/manifest.json"], check=True, capture_output=True).stdout)
PY
