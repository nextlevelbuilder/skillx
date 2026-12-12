#!/bin/bash
# Bulk recompute leaderboard scores via admin API.
# Supports resume — just re-run if interrupted.
# Usage: ADMIN_SECRET=xxx ./scripts/run-recompute.sh [batch_size]

set -euo pipefail

API_URL="${API_URL:-https://skillx.sh/api/admin/recompute}"
BATCH_SIZE="${1:-10}"
SECRET="${ADMIN_SECRET:?ADMIN_SECRET env var required}"
DELAY="${DELAY:-1}" # seconds between batches

# The endpoint clamps batch to 1..500 (apps/web/app/lib/admin/batch-limit.ts); refuse
# anything else here instead of letting the server silently substitute its default.
if ! [[ "$BATCH_SIZE" =~ ^[0-9]{1,3}$ ]] || [ "$BATCH_SIZE" -lt 1 ] || [ "$BATCH_SIZE" -gt 500 ]; then
  echo "batch_size must be an integer from 1 to 500 (got: $BATCH_SIZE)" >&2
  exit 2
fi

# One run id for every request, so the server's lease covers this whole run and a
# second copy of the script is refused between our requests too. DELAY must stay
# well under the 2-minute lease staleness.
# After an interruption, re-run with RECOMPUTE_RUN_ID set to the id printed at start
# to take the lease straight back instead of waiting for it to go stale.
RUN_ID="${RECOMPUTE_RUN_ID:-$(python3 -c 'import uuid; print(uuid.uuid4())')}"

echo "Starting recompute (batch=$BATCH_SIZE, resume=true, run=$RUN_ID)"
echo "API: $API_URL"
echo ""

TOTAL_PROCESSED=0
BATCH_NUM=0
NEXT_OFFSET=""

# First call with resume=true to pick up from checkpoint
RESUME_FLAG="resume=true"

while true; do
  BATCH_NUM=$((BATCH_NUM + 1))

  if [ -n "$NEXT_OFFSET" ]; then
    URL="${API_URL}?batch=${BATCH_SIZE}&offset=${NEXT_OFFSET}"
  else
    URL="${API_URL}?batch=${BATCH_SIZE}&${RESUME_FLAG}"
  fi

  if ! RESPONSE=$(curl -sS -X POST -H "X-Admin-Secret: ${SECRET}" -H "X-Recompute-Run: ${RUN_ID}" "$URL"); then
    echo "ERROR at batch $BATCH_NUM: request failed. Resume with: RECOMPUTE_RUN_ID=${RUN_ID} $0 ${BATCH_SIZE}" >&2
    exit 1
  fi

  # Check for error
  ERROR=$(echo "$RESPONSE" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('error',''))" 2>/dev/null || echo "parse_error")

  if [ -n "$ERROR" ] && [ "$ERROR" != "" ]; then
    echo "ERROR at batch $BATCH_NUM: $ERROR"
    echo "Details: $(echo "$RESPONSE" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('message') or d.get('details',''))" 2>/dev/null)"
    if [ "$ERROR" = "recompute_in_progress" ]; then
      echo "Another recompute run holds the lease. Wait for it to finish (or its heartbeat to go stale after 2 minutes), then re-run."
    else
      echo "State saved in KV. Resume with: RECOMPUTE_RUN_ID=${RUN_ID} $0 ${BATCH_SIZE}"
    fi
    exit 1
  fi

  PROCESSED=$(echo "$RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin)['processed'])" 2>/dev/null)
  TOTAL=$(echo "$RESPONSE" | python3 -c "import sys,json; print(json.load(sys.stdin)['total'])" 2>/dev/null)
  NEXT_OFFSET=$(echo "$RESPONSE" | python3 -c "import sys,json; v=json.load(sys.stdin)['nextOffset']; print(v if v else '')" 2>/dev/null)
  TOTAL_PROCESSED=$((TOTAL_PROCESSED + PROCESSED))

  printf "Batch %d: processed %d | total %d/%d\n" "$BATCH_NUM" "$PROCESSED" "$TOTAL_PROCESSED" "$TOTAL"

  # Check if done
  if [ -z "$NEXT_OFFSET" ] || [ "$NEXT_OFFSET" = "None" ] || [ "$NEXT_OFFSET" = "null" ]; then
    echo ""
    echo "Recompute complete! Total processed: $TOTAL_PROCESSED / $TOTAL"
    break
  fi

  sleep "$DELAY"
done
