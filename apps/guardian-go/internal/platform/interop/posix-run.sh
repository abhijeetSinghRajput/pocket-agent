#!/usr/bin/env bash
# Runs posix.test.ts (the Go platform layer against the Node modules) on Linux, with Node's own
# TypeScript support (no pnpm install needed): stages the TS sources it imports in a temp folder,
# with their relative `.js` imports turned into `.ts`, then runs the test.
#   apps/guardian-go/internal/platform/interop/posix-run.sh [--only=lock,proc,disk,http,keeper,store]
# Needs node >= 22.7 and go on PATH, git for the xplat-supervision sources (keepers, the realpath
# lock names; or XPLAT_SRC=<folder with those src files>). Uses temp homes, uniquely named units and crontab lines it removes; never linger.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../../.." && pwd)
stage=$(mktemp -d /tmp/pa-posix-ts-XXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/main/guardian" "$stage/xplat/keepers"
src="$repo/apps/local-agent/src"
cp "$src/instance-lock.ts" "$src/proc.ts" "$src/secret-store.ts" "$stage/main/"
cp "$src/guardian/identity.ts" "$src/guardian/paths.ts" "$stage/main/guardian/"
ref=${XPLAT_REF:-xplat-supervision}
for f in instance-lock.ts proc.ts keepers/types.ts keepers/index.ts keepers/systemd.ts keepers/cron.ts keepers/launchd.ts; do
  if [ -n "${XPLAT_SRC:-}" ]; then cp "$XPLAT_SRC/$f" "$stage/xplat/$f" # pre-extracted (a worktree git can't read here, e.g. from WSL)
  else git -C "$repo" show "$ref:apps/local-agent/src/$f" > "$stage/xplat/$f"; fi
done
find "$stage" -name '*.ts' -exec sed -i -E "s#(from '\.{1,2}/[^']*)\.js'#\1.ts'#" {} +
echo '{"type":"module"}' > "$stage/package.json"
cp "$here/posix.test.ts" "$stage/posix.test.ts"
PA_GO_MODULE="$repo/apps/guardian-go" node --experimental-transform-types --no-warnings "$stage/posix.test.ts" "$@"
