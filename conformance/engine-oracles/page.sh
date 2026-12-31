set -euo pipefail
here=$(realpath "$(dirname "$0")")
cd "$PW"
cli=node_modules/@playwright/test/cli.js
export MW_PIPE_FORMAT=cbor MW_REQUIRE_CBOR=1 MW_LAZY_PAINT=1
MW_REAL_CHROME=$(node "$cli" install --dry-run chromium | awk '/Chrome Headless Shell/{getline;print $NF}')/chrome-headless-shell-linux64/chrome-headless-shell
export MW_REAL_CHROME
[[ $("$MW_REAL_CHROME" --version) == *151.0.7922.34* ]]
[[ $(git rev-parse HEAD) == 26a9e470a7b3c7822084b09fb7f13902c5f37b51 ]]
[[ $(node "$cli" --version) == 'Version 1.62.1' ]]
mkdir -p "$OUT"
for ARM in oracle candidate; do
  export ARM
  node "$cli" test -c "$here/playwright.config.cjs" "$@" || [[ $? == 1 ]]
  git diff --exit-code HEAD -- tests
  node -e 'const r=require(process.argv[1]); console.log(process.env.ARM,r.stats,r.errors); if(r.errors.length || (!r.suites.length && !r.config.shard)) process.exit(1)' "$OUT/$ARM.json"
done
