process.env.PWTEST_UNDER_TEST = '1'
const { PW, BIN, ARM, OUT } = process.env
const candidate = ARM === 'candidate'
module.exports = {
  testDir: `${PW}/tests`,
  testMatch: /\/(page\/.*|library\/(chromium\/(session|oopif)|download|tracing|tap|popup|capabilities|browsercontext-(viewport(-mobile)?|device|csp)))\.spec\.ts$/,
  outputDir: `${OUT}/work-${ARM}`,
  updateSnapshots: 'none',
  snapshotPathTemplate: '{testDir}/{testFilePath}-snapshots/{arg}-chromium{ext}',
  workers: 1,
  retries: 0,
  timeout: 30000,
  expect: { timeout: 10000 },
  reporter: [['json', { outputFile: `${OUT}/${ARM}.json` }]],
  use: {
    browserName: 'chromium',
    headless: true,
    launchOptions: {
      executablePath: candidate ? `${BIN}/mw-cdp-shim` : process.env.MW_REAL_CHROME
    }
  }
}
