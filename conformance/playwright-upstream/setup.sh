#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
sha=$(node -p 'require("./manifest.json").sha')
if [[ ! -d upstream ]]; then
  git init -q upstream
  git -C upstream fetch --depth=1 https://github.com/microsoft/playwright.git "$sha"
  git -C upstream checkout --detach FETCH_HEAD
fi
test "$(git -C upstream rev-parse HEAD)" = "$sha"
git -C upstream diff --exit-code HEAD -- tests/playwright-test
mkdir -p .runner
cp ../../packages/millwright-runner/package*.json .runner/
cp -R ../../packages/millwright-runner/src .runner/
diff -r ../../packages/millwright-runner/src .runner/src
npm ci --prefix .runner
(
  cd upstream
  npm ci
  npm run build
  cd tests/playwright-test/stable-test-runner
  npm install --no-save --package-lock=false @playwright/test@1.62.1
)
git -C upstream diff --exit-code HEAD -- tests/playwright-test
node .runner/node_modules/@playwright/test/cli.js install "$@" chromium
node --input-type=module -e '
  import { chromium } from "./.runner/node_modules/playwright/index.mjs";
  const browser = await chromium.launch();
  const version = browser.version();
  await browser.close();
  console.log(process.version, version);
  if (version !== "151.0.7922.34") process.exit(1);
'
