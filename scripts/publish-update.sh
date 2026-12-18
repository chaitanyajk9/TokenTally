#!/bin/sh
# Publishes a ClaudeWatch release to the server's update folder, so agents on
# every PC update themselves (Windows, macOS) or offer the update (Linux).
#
#   scripts/publish-update.sh v0.2.0 [updates dir]
#
# Run it on the server host. The updates dir defaults to $TT_UPDATES_DIR, then
# ./updates (the server's default). Needs the GitHub CLI (gh), logged in with
# read access to the (private) repository: gh auth login.
#
# Files are downloaded to a temporary folder, checked against SHA256SUMS, and
# copied in; latest.json goes last, so a PC never sees a manifest that names
# a package that is not there yet.
set -eu

TAG="${1:-}"
DEST="${2:-${TT_UPDATES_DIR:-./updates}}"
REPO="${TT_GITHUB_REPO:-}"

if [ -z "$TAG" ]; then
  echo "usage: $0 <tag, e.g. v0.2.0> [updates dir]" >&2
  exit 64
fi
command -v gh >/dev/null 2>&1 || { echo "The GitHub CLI (gh) is required: https://cli.github.com" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading $TAG ..."
set -- --dir "$TMP" --pattern 'latest.json' --pattern 'SHA256SUMS' \
  --pattern '*.deb' --pattern '*.deb.sig' --pattern '*-setup.exe' --pattern '*-setup.exe.sig' \
  --pattern '*.msi' --pattern '*.msi.sig' --pattern '*.app.tar.gz' --pattern '*.app.tar.gz.sig'
if [ -n "$REPO" ]; then set -- "$@" --repo "$REPO"; fi
gh release download "$TAG" "$@"

[ -f "$TMP/latest.json" ] || { echo "This release has no latest.json (it was built without the updater key)." >&2; exit 1; }

echo "Checking checksums ..."
( cd "$TMP" && grep -E ' (latest\.json|.*\.(deb|exe|msi|tar\.gz|sig))$' SHA256SUMS | sha256sum -c --quiet - )

mkdir -p "$DEST"
for f in "$TMP"/*; do
  name="$(basename "$f")"
  case "$name" in latest.json|SHA256SUMS) continue ;; esac
  cp "$f" "$DEST/.$name.tmp" && mv -f "$DEST/.$name.tmp" "$DEST/$name"
done
cp "$TMP/latest.json" "$DEST/.latest.json.tmp" && mv -f "$DEST/.latest.json.tmp" "$DEST/latest.json"

echo "Published $TAG to $DEST. Agents pick it up within six hours (or at their next start)."
echo "Old packages are kept; delete them from $DEST when no PC needs them."
