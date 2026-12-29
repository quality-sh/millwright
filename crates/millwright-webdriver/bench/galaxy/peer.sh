set -euo pipefail
for attempt in {1..120}; do
  if gh run download "$GITHUB_RUN_ID" -n "$1-$CELL" -D peer 2>/dev/null; then
    test -s peer/id.pub
    test -s peer/boot
    if cmp -s peer/boot results/boot; then
      echo "::error::Refusing same-VM peer"
      exit 1
    fi
    cp peer/boot results/peer-boot
    exit 0
  fi
  sleep 5
done
echo "::error::No peer for $CELL"
exit 1
