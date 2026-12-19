#!/bin/sh
# Run from a clean build tree. Only a new directory can be staged.
set -eu
umask 027
target=${1:?Specify a new absolute path outside the checkout}
case "$target" in
    /*) ;;
    *) echo "Use an absolute path for the runtime." >&2; exit 1 ;;
esac
case "$(realpath -m "$target")/" in
    "$(pwd -P)"/*) echo "Stage the runtime outside the checkout." >&2; exit 1 ;;
esac

gateway=${CARGO_TARGET_DIR:-gateway/target}/release/family-matrix-gateway
test -x "$gateway"
test -s dist/server/index.js
test -s dist/web/index.html
test -s dist/source.tar.gz
mkdir "$target"
mkdir "$target/bin" "$target/dist"
cp -R dist/server dist/web dist/source.tar.gz "$target/dist/"
cp package.json package-lock.json "$target/"
install -m 0755 "$gateway" "$target/bin/family-matrix-gateway"
if [ -n "${CODEX_DIST:-}" ]; then
    test -x "$CODEX_DIST/bin/codex"
    test -x "$CODEX_DIST/bin/codex-code-mode-host"
    test -x "$CODEX_DIST/bin/codex-exec-server"
    test -x "$CODEX_DIST/codex-resources/bwrap"
    test -x "$CODEX_DIST/codex-path/rg"
    test -s "$CODEX_DIST/codex-package.json"
    mkdir "$target/codex"
    cp -R "$CODEX_DIST/bin" "$CODEX_DIST/codex-resources" "$CODEX_DIST/codex-path" \
        "$CODEX_DIST/codex-package.json" "$target/codex/"
fi
(cd "$target" && npm ci --omit=dev --no-audit --no-fund)
