#!/usr/bin/env bash
# Submit a released MarkSyncr version to the browser stores.
#
# The steps of .github/workflows/release.yml (chrome-release, firefox-release,
# edge-release) as one script, so a release does not depend on GitHub Actions
# starting a job. It runs as the `publish` job of c0mpute.toml:
#
#   c0mpute ci run --job publish -e RELEASE_TAG=v1.2.3 \
#     -e CHROME_CLIENT_ID=... -e CHROME_CLIENT_SECRET=... \
#     -e CHROME_REFRESH_TOKEN=... -e CHROME_EXTENSION_ID=... \
#     -e FIREFOX_JWT_ISSUER=... -e FIREFOX_JWT_SECRET=...
#
# or by hand anywhere with Node 22, git, curl, zip and unzip.
#
# What it submits is the package attached to the GitHub release for that tag,
# never a fresh build: the stores get the files users of the release already
# have. Before anything is sent it rebuilds the tag from source and refuses to
# go on unless the result is file for file the released package. That is the
# comparison a Mozilla reviewer makes with the source archive.
#
# Safe to run again: a store that already has the version is left alone.
#
#   RELEASE_TAG   the tag to publish, e.g. v0.10.0. Unset: do nothing, exit 0.
#   STORES        which stores, default "chrome firefox edge"
#   DRY_RUN=1     verify the package and the credentials, read what each store
#                 holds, send nothing
#
# A store whose credentials are not in the environment is skipped and named.
# Exit 1 when a store that was attempted did not take the version.
set -euo pipefail

TAG="${RELEASE_TAG:-}"
if [ -z "$TAG" ]; then
  echo "RELEASE_TAG is not set: nothing to publish."
  exit 0
fi
VERSION="${TAG#v}"
STORES="${STORES:-chrome firefox edge}"
DRY_RUN="${DRY_RUN:-}"
REPO_URL="${REPO_URL:-https://github.com/profullstack/marksyncr.com}"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

step() { printf '\n===> %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# json <dotted.path>: read JSON on stdin, print that value (nothing if absent
# or if stdin is not JSON).
json() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let v;
      try { v = JSON.parse(s); } catch { return; }
      for (const k of process.argv[1].split(".")) v = v == null ? undefined : v[k];
      if (v != null) process.stdout.write(typeof v === "object" ? JSON.stringify(v) : String(v));
    });
  ' "$1"
}

for tool in node git curl zip unzip; do
  have "$tool" || { echo "error: $tool is not installed here"; exit 1; }
done

# ---------------------------------------------------------------------------
step "the packages attached to release $TAG"
for browser in chrome firefox; do
  curl -fsSL -o "$WORK/marksyncr-$browser.zip" \
    "$REPO_URL/releases/download/$TAG/marksyncr-$browser.zip"
  mkdir "$WORK/$browser"
  unzip -q "$WORK/marksyncr-$browser.zip" -d "$WORK/$browser"
  got="$(node -p 'require(process.argv[1]).version' "$WORK/$browser/manifest.json")"
  if [ "$got" != "$VERSION" ]; then
    echo "error: marksyncr-$browser.zip is version $got, the tag says $VERSION"
    exit 1
  fi
done
(cd "$WORK" && sha256sum marksyncr-chrome.zip marksyncr-firefox.zip)

# ---------------------------------------------------------------------------
step "rebuild $TAG from source and compare"
git clone -q --depth 1 --branch "$TAG" "$REPO_URL" "$WORK/src"
BUN_VERSION="$(node -p 'require(process.argv[1]).packageManager.split("@")[1]' "$WORK/src/package.json")"
if ! have bun; then
  npm install -g --silent "bun@$BUN_VERSION"
fi
(
  cd "$WORK/src"
  # The build-time values the release was built with: none set, so the build
  # takes its own defaults (see apps/extension/vite.config.js).
  unset NEXT_PUBLIC_APP_URL NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_ANON_KEY
  bun install --frozen-lockfile
  cd apps/extension
  NODE_ENV=production node scripts/build.js all > "$WORK/build.log" 2>&1 || {
    tail -40 "$WORK/build.log"
    exit 1
  }
)
for browser in chrome firefox; do
  if ! diff -r "$WORK/$browser" "$WORK/src/apps/extension/dist/$browser" > "$WORK/diff-$browser.txt"; then
    echo "error: the released $browser package is not what $TAG builds to:"
    head -40 "$WORK/diff-$browser.txt"
    exit 1
  fi
  echo "$browser: the released package is exactly what $TAG builds to"
done

failed=""
note() { printf '%s\n' "$*" >> "$WORK/summary.txt"; }

# ---------------------------------------------------------------------------
publish_chrome() {
  local id="${CHROME_EXTENSION_ID:-}"
  if [ -z "${CHROME_CLIENT_ID:-}" ] || [ -z "${CHROME_CLIENT_SECRET:-}" ] ||
    [ -z "${CHROME_REFRESH_TOKEN:-}" ] || [ -z "$id" ]; then
    note "Chrome: skipped, no CHROME_* credentials in the environment"
    return 0
  fi
  local api="https://www.googleapis.com"

  # What the store serves to browsers right now.
  local live
  live="$(curl -fsSL "https://clients2.google.com/service/update2/crx?response=xml&os=linux&arch=x64&prodversion=140.0&acceptformat=crx3&x=id%3D${id}%26uc" |
    grep -o '<updatecheck[^>]*' | grep -o 'version="[^"]*"' | cut -d'"' -f2 || true)"
  echo "live in the store: ${live:-unknown}"
  if [ "$live" = "$VERSION" ]; then
    note "Chrome: v$VERSION is already live"
    return 0
  fi

  local response token
  response="$(curl -sS -X POST "https://oauth2.googleapis.com/token" \
    --data-urlencode "client_id=$CHROME_CLIENT_ID" \
    --data-urlencode "client_secret=$CHROME_CLIENT_SECRET" \
    --data-urlencode "refresh_token=$CHROME_REFRESH_TOKEN" \
    -d "grant_type=refresh_token")"
  token="$(printf '%s' "$response" | json access_token)"
  if [ -z "$token" ]; then
    echo "error: no Chrome Web Store access token: $(printf '%s' "$response" | json error) $(printf '%s' "$response" | json error_description)"
    note "Chrome: FAILED, the credentials were refused"
    return 1
  fi

  local draft
  draft="$(curl -sS -H "Authorization: Bearer $token" -H "x-goog-api-version: 2" \
    "$api/chromewebstore/v1.1/items/$id?projection=DRAFT" | json crxVersion)"
  echo "draft in the store: ${draft:-unknown}"

  if [ -n "$DRY_RUN" ]; then
    note "Chrome: dry run, credentials ok, live ${live:-unknown}, draft ${draft:-unknown}, nothing sent"
    return 0
  fi

  if [ "$draft" = "$VERSION" ]; then
    echo "v$VERSION is already uploaded as the draft; not uploading again"
  else
    response="$(curl -sS -X PUT -H "Authorization: Bearer $token" -H "x-goog-api-version: 2" \
      -T "$WORK/marksyncr-chrome.zip" "$api/upload/chromewebstore/v1.1/items/$id")"
    local state
    state="$(printf '%s' "$response" | json uploadState)"
    if [ "$state" != "SUCCESS" ]; then
      echo "error: Chrome upload ended in state ${state:-none}"
      printf '%s\n' "$response" | head -c 2000
      note "Chrome: FAILED, the upload was refused (${state:-no state})"
      return 1
    fi
    echo "uploaded"
  fi

  response="$(curl -sS -X POST -H "Authorization: Bearer $token" -H "x-goog-api-version: 2" \
    -H "Content-Length: 0" "$api/chromewebstore/v1.1/items/$id/publish")"
  local status message
  status="$(printf '%s' "$response" | json status.0)"
  message="$(printf '%s' "$response" | json error.message)"
  echo "publish: status=${status:-none} ${message}"

  # ITEM_PENDING_REVIEW is what the publish call returns when the upload was
  # accepted and queued for review. That is a successful submission.
  case "$status" in
    OK | PUBLISHED_WITH_FRICTION_WARNING | PENDING_REVIEW | ITEM_PENDING_REVIEW)
      note "Chrome: v$VERSION submitted for review ($status)"
      return 0
      ;;
  esac

  # The package uploads fine and then Google refuses to submit it. The usual
  # cause is the Privacy practices form: Chrome invalidates the permission
  # justifications whenever the manifest's permission set changes, and only a
  # person in the dashboard can clear that. This is a failure, not a warning:
  # v0.8.37 and v0.8.39 sat unpublished for weeks behind a green tick.
  if printf '%s' "$message" | grep -qiE "publish condition not met|privacy"; then
    note "Chrome: FAILED, v$VERSION is uploaded as a draft but NOT submitted: $message"
    note "  Fix: https://chrome.google.com/webstore/devconsole, MarkSyncr, complete the Privacy practices tab (docs/CHROME_PRIVACY_PRACTICES.md has the text), then Submit for review. Running this again will not clear it."
    return 1
  fi
  printf '%s\n' "$response" | head -c 2000
  note "Chrome: FAILED, publish returned ${status:-no status} $message"
  return 1
}

# ---------------------------------------------------------------------------
amo_jwt() {
  node -e '
    const { createHmac, randomUUID } = require("node:crypto");
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: "HS256", typ: "JWT" });
    const body = b64({ iss: process.env.FIREFOX_JWT_ISSUER, jti: randomUUID(), iat: now, exp: now + 120 });
    const sig = createHmac("sha256", process.env.FIREFOX_JWT_SECRET).update(head + "." + body).digest("base64url");
    process.stdout.write(head + "." + body + "." + sig);
  '
}

publish_firefox() {
  if [ -z "${FIREFOX_JWT_ISSUER:-}" ] || [ -z "${FIREFOX_JWT_SECRET:-}" ]; then
    note "Firefox: skipped, no FIREFOX_JWT_* credentials in the environment"
    return 0
  fi
  export FIREFOX_JWT_ISSUER FIREFOX_JWT_SECRET
  local guid
  guid="$(node -p 'require(process.argv[1]).browser_specific_settings.gecko.id' "$WORK/firefox/manifest.json")"

  local code
  code="$(curl -sS -o "$WORK/amo-versions.json" -w '%{http_code}' \
    -H "Authorization: JWT $(amo_jwt)" -H "Accept: application/json" \
    "https://addons.mozilla.org/api/v5/addons/addon/$guid/versions/?filter=all_with_unlisted&page_size=50")"
  if [ "$code" != 200 ]; then
    echo "error: addons.mozilla.org answered HTTP $code to the version list"
    head -c 600 "$WORK/amo-versions.json" || true
    note "Firefox: FAILED, could not read the add-on's versions (HTTP $code)"
    return 1
  fi
  local have_it newest
  have_it="$(node -e '
    const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const v = (d.results || []).find((x) => x.version === process.argv[2]);
    if (v) process.stdout.write(v.channel + " " + ((v.file || {}).status || "?"));
  ' "$WORK/amo-versions.json" "$VERSION")"
  newest="$(node -e '
    const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const v = (d.results || [])[0];
    if (v) process.stdout.write(v.version + " (" + ((v.file || {}).status || "?") + ")");
  ' "$WORK/amo-versions.json")"
  echo "newest on addons.mozilla.org: ${newest:-none}"
  if [ -n "$have_it" ]; then
    note "Firefox: v$VERSION is already on addons.mozilla.org ($have_it)"
    return 0
  fi

  # Mozilla requires the sources of a bundled add-on, with instructions that
  # rebuild the same files. The archive is the tag itself plus that README.
  if ! (cd "$WORK/src" && apps/extension/scripts/amo-source-archive.sh "$WORK/marksyncr-source.zip"); then
    note "Firefox: FAILED, could not build the source archive"
    return 1
  fi

  if [ -n "$DRY_RUN" ]; then
    note "Firefox: dry run, credentials ok, newest ${newest:-none}, source archive built, nothing sent"
    return 0
  fi

  if npx --yes web-ext@8 sign \
    --source-dir "$WORK/firefox" \
    --artifacts-dir "$WORK/artifacts" \
    --api-key "$FIREFOX_JWT_ISSUER" \
    --api-secret "$FIREFOX_JWT_SECRET" \
    --channel listed \
    --upload-source-code "$WORK/marksyncr-source.zip" \
    --approval-timeout 0 > "$WORK/web-ext.log" 2>&1; then
    cat "$WORK/web-ext.log"
    note "Firefox: v$VERSION submitted to addons.mozilla.org with its source archive (review queue)"
    return 0
  fi
  cat "$WORK/web-ext.log"
  # Mozilla revises its developer agreement from time to time, and until the
  # account owner accepts the new text every upload is refused with a 403.
  # Reads still work, so the credentials look fine right up to the upload.
  if grep -q "Distribution Agreement" "$WORK/web-ext.log"; then
    note "Firefox: FAILED, Mozilla wants the account owner to accept its Add-on Distribution Agreement before it takes v$VERSION"
    note "  Fix: sign in at https://addons.mozilla.org/en-US/developers/addon/api/key/ and accept it, then run this again with STORES=firefox."
    return 1
  fi
  note "Firefox: FAILED, web-ext sign did not submit v$VERSION (its output is above)"
  return 1
}

# ---------------------------------------------------------------------------
publish_edge() {
  if [ -z "${EDGE_API_KEY:-}" ] || [ -z "${EDGE_CLIENT_ID:-}" ] || [ -z "${EDGE_PRODUCT_ID:-}" ]; then
    note "Edge: skipped, no EDGE_API_KEY, EDGE_CLIENT_ID and EDGE_PRODUCT_ID in the environment"
    return 0
  fi
  if [ -n "$DRY_RUN" ]; then
    note "Edge: dry run, nothing sent (the Edge API has no read-only call to test the key with)"
    return 0
  fi
  local api="https://api.addons.microsoftedge.microsoft.com/v1/products/$EDGE_PRODUCT_ID/submissions"
  local code operation
  # Edge takes the Chrome package unchanged.
  code="$(curl -sS -o "$WORK/edge-upload.txt" -D "$WORK/edge-headers.txt" -w '%{http_code}' -X POST \
    -H "Authorization: ApiKey $EDGE_API_KEY" -H "X-ClientID: $EDGE_CLIENT_ID" \
    -H "Content-Type: application/zip" -T "$WORK/marksyncr-chrome.zip" "$api/draft/package")"
  if [ "$code" = 401 ] || [ "$code" = 403 ]; then
    note "Edge: skipped, the credentials were refused (HTTP $code); nothing shipped"
    return 0
  fi
  if [ "$code" != 202 ] && [ "$code" != 200 ]; then
    head -c 1000 "$WORK/edge-upload.txt" || true
    note "Edge: FAILED, upload returned HTTP $code"
    return 1
  fi
  operation="$(json operationID < "$WORK/edge-upload.txt")"
  if [ -z "$operation" ]; then
    operation="$(grep -i '^location:' "$WORK/edge-headers.txt" | tr -d '\r' | awk '{print $2}' | sed 's|.*/||' || true)"
  fi
  if [ -n "$operation" ]; then
    local i status
    for i in $(seq 1 30); do
      sleep 10
      status="$(curl -sS -H "Authorization: ApiKey $EDGE_API_KEY" -H "X-ClientID: $EDGE_CLIENT_ID" \
        "$api/draft/package/operations/$operation" | json status)"
      echo "Edge upload processing, attempt $i of 30: ${status:-no status}"
      [ "$status" = "Succeeded" ] && break
      if [ "$status" = "Failed" ]; then
        note "Edge: FAILED, the store could not process the upload"
        return 1
      fi
    done
  fi
  code="$(curl -sS -o "$WORK/edge-publish.txt" -w '%{http_code}' -X POST \
    -H "Authorization: ApiKey $EDGE_API_KEY" -H "X-ClientID: $EDGE_CLIENT_ID" \
    -H "Content-Type: application/json" -d '{}' "$api")"
  if [ "$code" != 202 ] && [ "$code" != 200 ]; then
    head -c 1000 "$WORK/edge-publish.txt" || true
    note "Edge: FAILED, publish returned HTTP $code"
    return 1
  fi
  note "Edge: v$VERSION submitted for review"
}

# ---------------------------------------------------------------------------
: > "$WORK/summary.txt"
for store in $STORES; do
  step "$store"
  case "$store" in
    chrome | firefox | edge)
      if ! "publish_$store"; then
        failed="$failed $store"
      fi
      ;;
    *)
      echo "error: unknown store '$store' (chrome, firefox, edge)"
      failed="$failed $store"
      ;;
  esac
done

step "MarkSyncr $VERSION"
cat "$WORK/summary.txt"
if [ -n "$failed" ]; then
  echo
  echo "FAILED:$failed"
  exit 1
fi
