#!/usr/bin/env bash
# Publish only the static client and signed APK, without switching branches.
set -euo pipefail
cd "$(dirname "$0")/.."
test -f dist/index.html && test -f dist/sw.js && test -f android/DropSend.apk || {
  echo "Run npm run build and bash android/build.sh first." >&2
  exit 1
}
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/site"
cp -R dist/. "$tmp/site/"
cp android/DropSend.apk "$tmp/site/"
touch "$tmp/site/.nojekyll"
(cd "$tmp/site" && shasum -a 256 DropSend.apk > DropSend.apk.sha256)
# Refuse to mix versions, publish unexpected files, or include signing material.
python3 - "$tmp/site" <<'PY'
from pathlib import Path
from zipfile import ZipFile
import re, sys
root = Path(sys.argv[1])
allowed = {'.nojekyll', 'DropSend.apk', 'DropSend.apk.sha256', 'index.html', 'app.webmanifest',
           'flight.svg', 'mark.svg', 'icon-192.png', 'icon-512.png', 'maskable.png', 'sw.js'}
with ZipFile(root / 'DropSend.apk') as apk:
    for p in sorted(root.rglob('*')):
        name = p.relative_to(root).as_posix()
        if p.is_symlink(): raise SystemExit('Refusing symlink: '+name)
        if p.is_dir(): continue
        if name not in allowed and not re.fullmatch(r'assets/[a-zA-Z0-9_-]+\.(css|woff2|js)',name):
            raise SystemExit('Unexpected site file: '+name)
        if name in ('.nojekyll','DropSend.apk','DropSend.apk.sha256'): continue
        actual = apk.read('assets/'+name)
        if name == 'index.html': actual = actual.replace(b'<script src="./android.js"></script>', b'', 1)
        if actual != p.read_bytes(): raise SystemExit('Rebuild APK, different asset: '+name)
    if apk.read('assets/android.js') != Path('android/bridge.js').read_bytes():
        raise SystemExit('Rebuild APK with current Android bridge')
PY
export GIT_INDEX_FILE="$tmp/index"
# Use an isolated temporary index to leave all tracked and staged work intact.
git --work-tree="$tmp/site" add --force --all
tree="$(git write-tree)"
git ls-tree -r --name-only "$tree"
if [[ ${1:-} != --publish ]]; then
  echo 'Checked release. Pass --publish to push to origin/gh-pages.'
  exit 0
fi
parents=()
if [[ -n "$(git ls-remote --heads origin gh-pages)" ]]; then
  git fetch origin refs/heads/gh-pages
  parents+=(-p "$(git rev-parse FETCH_HEAD)")
fi
commit="$(git commit-tree "$tree" ${parents[@]+"${parents[@]}"} -m "Publish DropSend web client and signed Android app")"
git push origin "$commit:refs/heads/gh-pages"
