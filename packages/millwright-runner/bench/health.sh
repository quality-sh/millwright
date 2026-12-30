set -euo pipefail
TARGET_URL=$1
[[ "$TARGET_URL" == https://mw-bench.quality.sh ]]
: "${CF_BENCH_AUTH:?}"
status=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' "$TARGET_URL/api/health")
echo "Unauthenticated health: HTTP $status"
[[ "$status" == 403 ]]
deadline=$((SECONDS + $2))
for n in {1..30}; do
  remaining=$((deadline - SECONDS))
  if ((remaining <= 0)); then break; fi
  if status=$(timeout "$remaining" curl -fsS --max-time 15 -H @- -o /dev/null -w '%{http_code}' \
      "$TARGET_URL/api/health" <<<"x-mw-bench-auth: $CF_BENCH_AUTH") && [[ "$status" == 200 ]]; then
    echo "Authenticated health: HTTP 200"
    exit 0
  fi
  if ((SECONDS < deadline)); then sleep 1; fi
done
exit 1
