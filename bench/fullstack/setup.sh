set -euo pipefail
sudo apt-get update -qq
sudo apt-get install -y nginx
sudo systemctl stop nginx
mkdir -p /tmp/mw-results "$RUNNER_TEMP/web"
if [[ ${MW_STOCK_DIAGNOSTIC:-0} != 1 ]]; then
  git clone --depth=1 https://github.com/Denoff13333/opencart-selenium-pytest "$RUNNER_TEMP/selenium"
  git -C "$RUNNER_TEMP/selenium" fetch --depth=1 origin "$SELENIUM_SHA"
  git -C "$RUNNER_TEMP/selenium" checkout --detach "$SELENIUM_SHA"
  python3 -m venv "$RUNNER_TEMP/venv"
  "$RUNNER_TEMP/venv/bin/pip" install pytest==8.3.5 selenium==4.35.0 webdriver-manager==4.0.2 Faker==30.8.1
  "$RUNNER_TEMP/venv/bin/python" -c 'from webdriver_manager.chrome import ChromeDriverManager; ChromeDriverManager().install()'
fi
cd "$RUNNER_TEMP/web"
git clone --depth=1 --branch v12.4.0 --filter=blob:none --sparse https://github.com/grafana/grafana grafana
git -C grafana sparse-checkout set --skip-checks e2e-playwright conf/provisioning scripts/tsconfig.base.json
test "$(git -C grafana rev-parse HEAD)" = "$GRAFANA_SHA"
npm init -y
npm pkg set type=module
npm install --no-audit --no-fund @playwright/test@1.62.1 @grafana/plugin-e2e@3.2.0 date-fns@4.1.0
cp "$GITHUB_WORKSPACE/bench/fullstack/playwright.config.cjs" .
npx playwright install --with-deps chromium-headless-shell ffmpeg
shell="$HOME/.cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell"
"$shell" --version | tee /tmp/mw-results/chromium | grep -F "$CFT"
echo "MW_REAL_CHROME=$shell" >> "$GITHUB_ENV"
if [[ ${MW_STOCK_DIAGNOSTIC:-0} == 1 ]]; then
  node -e 'for (const name of ["@grafana/plugin-e2e", "@grafana/e2e-selectors", "@playwright/test"]) console.log(name, require(name + "/package.json").version)' > /tmp/mw-results/packages
  exit 0
fi
curl -fsSL --retry 3 "https://storage.googleapis.com/chrome-for-testing-public/$CFT/linux64/chromedriver-linux64.zip" -o "$RUNNER_TEMP/driver.zip"
unzip -q "$RUNNER_TEMP/driver.zip" -d "$RUNNER_TEMP"
ln -s "$shell" "$RUNNER_TEMP/chromedriver-linux64/chrome"
"$RUNNER_TEMP/chromedriver-linux64/chromedriver" --version | tee /tmp/mw-results/chromedriver | grep -F "ChromeDriver $CFT "
cd "$GITHUB_WORKSPACE"
npm ci --prefix packages/millwright-runner
npm ci
npm run build
cargo build --locked --release -p millwright-engine -p millwright-scheduler -p millwright-webdriver
git diff --exit-code "$GITHUB_SHA" -- packages crates Cargo.toml Cargo.lock package.json package-lock.json
