set -euo pipefail
TARGET_URL=$1
deadline=$((SECONDS + $2))
for n in {1..30}; do
  remaining=$((deadline - SECONDS))
  if ((remaining <= 0)); then break; fi
  if timeout "$remaining" curl -fsS --max-time 15 "${TARGET_URL}/api/health" >/dev/null; then exit 0; fi
  sleep 2
done
exit 1
