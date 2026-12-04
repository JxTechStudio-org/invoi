#!/usr/bin/env bash
# Checks one n8n analytics workflow against docs/analytics-n8n-contract.md (section 6).
#
# Usage:
#   export N8N_WEBHOOK_BASE_URL=https://<n8n-host>/webhook/invoi
#   export N8N_SHARED_SECRET=...        # e.g. read -rs N8N_SHARED_SECRET; export N8N_SHARED_SECRET
#   docs/analytics-n8n/test-webhook.sh <type>
#
# CURL picks the curl binary (default: curl). On Windows Git Bash use the Windows curl:
#   CURL=/c/Windows/System32/curl.exe bash docs/analytics-n8n/test-webhook.sh <type>
#
# The secret is sent to curl on stdin, so it never appears in the process list,
# and this script never prints it or the webhook URL.
set -uo pipefail

CURL="${CURL:-curl}"

for tool in "$CURL" jq; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: '$tool' is required but not installed" >&2
    exit 2
  fi
done

if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <type>   (for example: $0 ap_summary)" >&2
  exit 2
fi
type="$1"
if ! [[ "$type" =~ ^[a-z_]+$ ]]; then
  echo "error: type must contain only lowercase letters and underscores" >&2
  exit 2
fi

if [ -z "${N8N_WEBHOOK_BASE_URL:-}" ]; then
  echo "error: N8N_WEBHOOK_BASE_URL is not set" >&2
  exit 2
fi
if [ -z "${N8N_SHARED_SECRET:-}" ]; then
  echo "error: N8N_SHARED_SECRET is not set" >&2
  exit 2
fi

dir="$(cd "$(dirname "$0")" && pwd)"
url="${N8N_WEBHOOK_BASE_URL%/}/$type"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# File paths handed to curl. A Windows curl.exe can't open /tmp/... paths, so on Git Bash
# (where cygpath exists) they become C:/... paths, which every curl build accepts.
native_path() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi
}

# Writes the sample body with the requested type (and a question for custom_question).
prepare_body() {
  jq --arg t "$type" '
    .type = $t
    | if $t == "custom_question" then .question = (.question // "ما هو إجمالي المستحق للموردين؟") else del(.question) end
  ' "$1" > "$2"
}

# post <body file> <secret> <response file> -> prints the HTTP status code.
post() {
  printf 'X-Invoi-Secret: %s\n' "$2" | "$CURL" -sS -o "$(native_path "$3")" -w '%{http_code}' \
    --max-time 200 \
    -X POST \
    -H 'Content-Type: application/json' \
    -H @- \
    --data-binary "@$(native_path "$1")" \
    "$url" 2>"$tmp/curl.err" || true  # on connection errors curl itself prints 000
}

# Same rules as validateResponse in backend/src/analytics/analytics.service.ts.
# Prints one line per problem; prints nothing when the response is valid.
validate_response() {
  jq -r --arg t "$type" '
    if type != "object" then "response is not a single JSON object (got \(type))"
    else
      (if .type != $t then "type is \(.type | tojson), expected \"\($t)\"" else empty end),
      (if ((.title | type) != "string") or ((.title // "" | tostring | gsub("^\\s+|\\s+$"; "")) == "") then "title must be a non-empty string" else empty end),
      (if (.generatedAt | type) != "string" then "generatedAt is missing (the UI needs it)" else empty end),
      (
        ((.kpis | type) == "array") as $k
        | (((.chart | type) == "object") and ((.chart.items | type) == "array")) as $c
        | (((.report | type) == "string") and ((.report | gsub("^\\s+|\\s+$"; "")) != "")) as $r
        | if ($k or $c or $r) | not then "needs at least one of kpis, chart.items or a non-empty report" else empty end
      ),
      (if (.kpis | type) == "array" then
         .kpis[] | select((type != "object") or ((.label | type) != "string") or (has("value") | not))
         | "kpi item without a string label and a value: \(tojson)"
       else empty end),
      (if ((.chart | type) == "object") and ((.chart.items | type) == "array") then
         .chart.items[] | select((type != "object") or ((.label | type) != "string") or ((.value | type) != "number"))
         | "chart item without a string label and a numeric value: \(tojson)"
       else empty end),
      (if has("costUsd") and (((.costUsd | type) != "number") or (.costUsd < 0)) then "costUsd is present but not a number >= 0 (ignored by the backend)" else empty end)
    end
  ' "$1" 2>/dev/null || echo "response is not valid JSON"
}

failures=0

# check <name> <expected status> <body file> <secret> [validate]
check() {
  local name="$1" expected="$2" body="$3" secret="$4" validate="${5:-}"
  local out="$tmp/response.json"
  : > "$out"
  local status
  status="$(post "$body" "$secret" "$out")"
  local result="PASS"
  local problems=""
  if [ "$status" != "$expected" ]; then
    result="FAIL"
  elif [ -n "$validate" ]; then
    problems="$(validate_response "$out")"
    [ -n "$problems" ] && result="FAIL"
  fi
  printf '%-4s  %-28s status %s (expected %s)\n' "$result" "$name" "$status" "$expected"
  if [ "$status" = "000" ] && [ -s "$tmp/curl.err" ]; then
    echo "      curl: $(head -n 1 "$tmp/curl.err" | sed 's#https\?://[^ ]*#<url>#g')"
  fi
  if [ -n "$problems" ]; then
    printf '%s\n' "$problems" | sed 's/^/      /'
  fi
  [ "$result" = "PASS" ] || failures=$((failures + 1))
}

prepare_body "$dir/sample-request.json" "$tmp/full.json"
prepare_body "$dir/sample-request-empty.json" "$tmp/empty.json"
prepare_body "$dir/sample-request-invalid.json" "$tmp/invalid.json"

echo "Checking workflow '$type'"
check "1. wrong secret"   403 "$tmp/full.json"    "invalid-$(date +%s)"
check "2. invalid body"   400 "$tmp/invalid.json" "$N8N_SHARED_SECRET"
check "3. empty invoices" 200 "$tmp/empty.json"   "$N8N_SHARED_SECRET" validate
check "4. full sample"    200 "$tmp/full.json"    "$N8N_SHARED_SECRET" validate

if [ "$failures" -eq 0 ]; then
  echo "All 4 checks passed."
else
  echo "$failures of 4 checks failed."
  exit 1
fi
