module.exports = {
  fullyParallel: true,
  testDir: 'grafana/e2e-playwright',
  testMatch: [
    /dashboards-suite\/(adhoc-|dashboard-(export|keybindings|links|live|public|share|templating|time)|embedded-|general-|import-|load-|new-|repeating-|set-|snapshot-|templating-|textbox-).*\.spec\.ts$/,
    /panels-suite\/(canvas-|geomap-|panelEdit_|gauge|heatmap|timeseries|state-timeline|status-history).*\.spec\.ts$/,
  ],
  timeout: 90000,
  expect: { timeout: 10000 },
  use: {
    baseURL: process.env.RELAY,
    storageState: 'auth.json',
    permissions: ['clipboard-read', 'clipboard-write'],
    provisioningRootDir: require('node:path').resolve('grafana/conf/provisioning'),
  },
};
