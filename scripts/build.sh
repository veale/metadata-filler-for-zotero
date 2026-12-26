#!/usr/bin/env bash
# Builds metadata-filler-for-zotero-<version>.xpi and update.json into dist/.
# On an Apple silicon Mac with the macOS 26 SDK this also builds the Apple
# Intelligence helper. Set MF_REQUIRE_HELPER=1 to fail if that isn't possible.
set -euo pipefail
cd "$(dirname "$0")/.."

field() { node -p "const m=require('./manifest.json');m.$1"; }
VERSION=$(field version)
ID=$(field applications.zotero.id)
XPI="metadata-filler-for-zotero-$VERSION.xpi"

if [ "$(uname -sm)" = "Darwin arm64" ] && xcode-select -p >/dev/null 2>&1 \
  && swift build --package-path native -c release --arch arm64; then
  mkdir -p bin
  cp "$(swift build --package-path native -c release --arch arm64 --show-bin-path)/mf-helper" bin/mf-helper
  codesign --sign - --force --timestamp=none bin/mf-helper
fi

if [ ! -x bin/mf-helper ]; then
  if [ "${MF_REQUIRE_HELPER:-0}" = 1 ]; then echo "The Mac helper wasn't built." >&2; exit 1; fi
  echo "Building without the Mac helper, so Apple Intelligence won't be offered."
fi

mkdir -p dist
rm -f "dist/$XPI"
zip -qr "dist/$XPI" manifest.json bootstrap.js src ui locale $([ -x bin/mf-helper ] && echo bin/mf-helper) -x "*.DS_Store"

cat > dist/update.json <<JSON
{
  "addons": {
    "$ID": {
      "updates": [
        {
          "version": "$VERSION",
          "update_link": "https://github.com/veale/metadata-filler-for-zotero/releases/download/v$VERSION/$XPI",
          "update_hash": "sha256:$(shasum -a 256 "dist/$XPI" | cut -d' ' -f1)",
          "applications": {
            "zotero": {
              "strict_min_version": "$(field applications.zotero.strict_min_version)",
              "strict_max_version": "$(field applications.zotero.strict_max_version)"
            }
          }
        }
      ]
    }
  }
}
JSON
echo "Built dist/$XPI"
