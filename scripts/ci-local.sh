#!/usr/bin/env bash
# What CI checks, run on this machine.
#
# For when GitHub Actions will not start a job (an account lock refuses every
# one with zero steps), and for a faster answer than pushing and waiting.
# From a clean checkout of the commit to check:
#
#   gh-local-gate -- scripts/ci-local.sh
#
# which posts a `local-gate` commit status that stands in for the refused
# checks. On its own, `scripts/ci-local.sh` just runs the checks.
#
# It runs the steps of .github/workflows/ci.yml and security.yml, the
# credential gate of threatcrush-scan.yml where that tool is installed, and
# three things no workflow runs: lint, both test suites and the extension
# build. Set GATE_E2E=1 to also drive the built extension in a real browser
# (apps/extension/e2e, about two minutes, needs a Chromium).
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n===> %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

step "bun install --frozen-lockfile"
bun install --frozen-lockfile

step "lint"
bun run lint

step "vault tests"
(cd packages/vault && bunx vitest run)

step "extension tests"
(cd apps/extension && bunx vitest run)

step "extension build (all three targets, with its own packaging checks)"
(cd apps/extension && node scripts/build.js all)

if [ "${GATE_E2E:-}" = 1 ]; then
  step "extension in a real browser"
  (cd apps/extension && node e2e/run.mjs)
fi

# ci.yml: the web app builds, and its standalone server boots and answers.
step "web build"
NEXT_PUBLIC_SUPABASE_URL=https://placeholder.supabase.co \
NEXT_PUBLIC_SUPABASE_ANON_KEY=ci-placeholder-anon-key \
NEXT_PUBLIC_APP_URL=http://127.0.0.1:3000 \
  bunx turbo build --filter=@marksyncr/web

step "standalone server answers its health check"
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
log=$(mktemp)
cp -r apps/web/public apps/web/.next/standalone/apps/web/
cp -r apps/web/.next/static apps/web/.next/standalone/apps/web/.next/
(cd apps/web/.next/standalone && PORT=$port HOSTNAME=127.0.0.1 exec bun apps/web/server.js) > "$log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; rm -f "$log"' EXIT
ok=0
for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/health" || true)
  if [ "$code" = 200 ]; then
    echo "/api/health -> $code"
    ok=1
    break
  fi
  sleep 1
done
if [ "$ok" != 1 ]; then
  cat "$log"
  exit 1
fi

# security.yml
step "bun audit --audit-level=critical"
bun audit --audit-level=critical

# The workflow scans the whole history with a pinned gitleaks and does not
# block on it (continue-on-error). Here the commits this branch adds are
# scanned, and that does block: a finding in an old commit cannot be fixed by a
# pull request, and a newer gitleaks flags old false positives the pinned one
# does not (.gitleaksignore records the ones already looked at).
if have gitleaks; then
  step "gitleaks: the commits this branch adds"
  gitleaks detect --source . --redact --no-banner --exit-code 1 --log-opts "origin/master..HEAD"
else
  step "gitleaks: not installed here, skipped"
fi

# threatcrush-scan.yml. The saved gate lifts the deciding step out of the
# workflow file in this checkout, so it cannot drift from it.
scan="${XDG_CONFIG_HOME:-$HOME/.config}/gh-local-gate/gates/scan.sh"
if [ -x "$scan" ] && have threatcrush; then
  step "threatcrush: credentials in the files this branch changes"
  "$scan" origin/master
else
  step "threatcrush: not installed here, skipped"
fi

step "the local gate passed"
