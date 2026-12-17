#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
tools="${BUILD_TOOLS:-$sdk/build-tools/35.0.0}"
platform="${ANDROID_JAR:-$sdk/platforms/android-35/android.jar}"
web="${WEB_DIST:-../dist}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/assets" "$work/classes" "$work/generated"
test -f "$web/index.html" || { echo "Build the web app first (npm run build)" >&2; exit 1; }
cp -R "$web"/. "$work/assets/"
cp bridge.js "$work/assets/android.js"
python3 - "$work/assets/index.html" <<'PY'
from pathlib import Path
import sys
html = Path(sys.argv[1])
source = html.read_text()
if "<head>" not in source:
    raise SystemExit("Missing index.html head")
html.write_text(source.replace("<head>", '<head><script src="./android.js"></script>', 1))
PY

"$tools/aapt2" compile --dir res -o "$work/res.zip"
"$tools/aapt2" link -I "$platform" --manifest AndroidManifest.xml -A "$work/assets" \
    -o "$work/base.apk" "$work/res.zip"
javac -encoding UTF-8 -source 8 -target 8 -bootclasspath "$platform" \
    -cp "$tools/core-lambda-stubs.jar" -d "$work/classes" src/*.java
jar cf "$work/classes.jar" -C "$work/classes" .
"$tools/d8" --min-api 26 --lib "$platform" --output "$work" "$work/classes.jar"
(cd "$work" && zip -q -0 base.apk classes.dex)
"$tools/zipalign" -f 4 "$work/base.apk" "$work/aligned.apk"

# Never reuse other apps' signing identities. Keep both generated files private.
if [ ! -f signing.p12 ] && [ ! -f signing.pass ]; then
    (
        umask 077
        openssl rand -hex 24 > signing.pass
        keytool -genkeypair -storetype PKCS12 -keystore signing.p12 \
            -storepass:file signing.pass -alias dropsend -keyalg RSA -keysize 3072 \
            -validity 10000 -dname "CN=DropSend"
    )
fi
"$tools/apksigner" sign --ks signing.p12 --ks-pass file:signing.pass \
    --out DropSend.apk "$work/aligned.apk"
"$tools/apksigner" verify --verbose --print-certs DropSend.apk
"$tools/zipalign" -c 4 DropSend.apk
shasum -a 256 DropSend.apk
