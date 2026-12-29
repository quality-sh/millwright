#!/bin/bash
set -euo pipefail
pin=2da7d6a9871d9071ec91eee9aa4714bdadccd990
here=$(dirname "$(realpath "$0")")
mkdir -p "$1"
git archive "$pin" packages/millwright packages/millwright-webdriver bench/spa-wait | tar -xC "$1"
cd "$1/packages/millwright-webdriver"
npm ci --no-audit --no-fund
npm run build
cp "$here/adapter.mjs" .
sed "s|./dist/server.js|./adapter.mjs|" interop.mjs > rust-interop.mjs
# Keep the journey body and assertions intact. Only externalize the servers
# and select the matching shell for the upstream driver.
sed -e '/^import { startSpaServer }/d' \
    -e "s|import { start } from './dist/server.js';|import chrome from 'selenium-webdriver/chrome.js';|" \
    -e 's/const site = await startSpaServer();/const site = {baseUrl:process.env.BASE_URL};/' \
    -e 's/const wd = await start(0, mode, site.baseUrl);/const wd = {url:process.env.WD_URL};/' \
    -e "s/const d = await new Builder().forBrowser('chrome').usingServer(wd.url).build();/const builder = new Builder().forBrowser('chrome').usingServer(wd.url);\\n  if (mode === 'upstream') builder.setChromeOptions(new chrome.Options().setChromeBinaryPath(process.env.CHROME_BIN).addArguments('--no-sandbox','--disable-dev-shm-usage'));\\n  const d = await builder.build();/" \
    -e '/^await wd.close();/d' -e '/^site.server.close();/d' journeys.mjs > remote.mjs
grep -q setChromeBinaryPath remote.mjs
