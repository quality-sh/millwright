import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';

// Phase 3C Option B Witness Spec: Sharded Worker-Host SIGKILL Crash Containment.
// Executed by conformance/sharded-hosts-witness.js under:
//   --node-hosts=2 --v8-code-cache --retries=1 --workers=2

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, filePath);
}

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath))
      return true;
    await new Promise(r => setTimeout(r, 25));
  }
  return false;
}

test.describe.configure({ mode: 'parallel' });

// @provenance verification: examples
// @provenance rule: rule_mw_sharded_crash_containment
async function runCrasherWorker(context, page, testInfo) {
  const crashDir = process.env.SHARDED_CRASH_DIR;
  const crashUrl = process.env.SHARDED_CRASH_URL;
  if (!crashDir || !crashUrl) {
    throw new Error('SHARDED_CRASH_DIR and SHARDED_CRASH_URL must be set by sharded-hosts-witness.js');
  }

  const coordPid = Number(process.env.MILLWRIGHT_COORD_PID || '0');
  const hostId = process.env.MILLWRIGHT_WORKER_HOST_ID;
  const hostGen = Number(process.env.MILLWRIGHT_WORKER_HOST_GEN || '0');

  expect(coordPid).toBeGreaterThan(0);
  expect(process.pid).not.toBe(coordPid);
  expect(context.__bwV8Slot).toBeTruthy();

  const userDataDir = context.__bwV8Slot.userDataDir;
  expect(fs.existsSync(userDataDir)).toBe(true);

  await page.goto(crashUrl, { waitUntil: 'load' });
  await expect(page.locator('#title')).toHaveText('crash-test-ok');
  expect(await page.evaluate(() => window.__crashBundleOk)).toBe(true);

  const attempt0Path = path.join(crashDir, 'attempt0.json');
  const attempt1Path = path.join(crashDir, 'attempt1.json');
  const siblingReadyPath = path.join(crashDir, 'sibling-ready.json');

  if (testInfo.retry === 0) {
    writeJsonAtomic(attempt0Path, {
      pid: process.pid,
      coordPid,
      hostId,
      hostGen,
      userDataDir,
      retry: testInfo.retry,
    });

    // Wait until the sibling worker is actively running on the other host so both hosts overlap
    const siblingReady = await waitForFile(siblingReadyPath, 8000);
    expect(siblingReady).toBe(true);

    // Genuinely SIGKILL this child worker-host OS process!
    process.kill(process.pid, 'SIGKILL');
    await new Promise(() => {});
  }

  // Retry attempt MUST respect Playwright's retry budget (no silent replay)
  expect(testInfo.retry).toBe(1);
  const attempt0 = JSON.parse(fs.readFileSync(attempt0Path, 'utf8'));
  expect(process.pid).not.toBe(attempt0.pid);
  expect(hostId).toBe(attempt0.hostId);
  expect(hostGen).toBeGreaterThanOrEqual(2);

  writeJsonAtomic(attempt1Path, {
    pid: process.pid,
    coordPid,
    hostId,
    hostGen,
    userDataDir,
    retry: testInfo.retry,
  });
}

test('crasher-worker: SIGKILL own host on retry=0 and recover on respawned host on retry=1', async ({ context, page }, testInfo) => {
  await runCrasherWorker(context, page, testInfo);
});

test('sibling-survivor: stays uninterrupted on sibling host across other host SIGKILL and respawn', async ({ context, page }, testInfo) => {
  const crashDir = process.env.SHARDED_CRASH_DIR;
  const crashUrl = process.env.SHARDED_CRASH_URL;
  if (!crashDir || !crashUrl) {
    throw new Error('SHARDED_CRASH_DIR and SHARDED_CRASH_URL must be set by sharded-hosts-witness.js');
  }

  // Must pass on attempt 0 without ever being interrupted or retried
  expect(testInfo.retry).toBe(0);

  const coordPid = Number(process.env.MILLWRIGHT_COORD_PID || '0');
  const hostId = process.env.MILLWRIGHT_WORKER_HOST_ID;
  const hostGen = Number(process.env.MILLWRIGHT_WORKER_HOST_GEN || '0');
  expect(coordPid).toBeGreaterThan(0);
  expect(process.pid).not.toBe(coordPid);
  expect(context.__bwV8Slot).toBeTruthy();

  const userDataDir = context.__bwV8Slot.userDataDir;
  expect(fs.existsSync(userDataDir)).toBe(true);

  await page.goto(crashUrl, { waitUntil: 'load' });
  await expect(page.locator('#title')).toHaveText('crash-test-ok');
  await page.evaluate(() => {
    localStorage.setItem('sibling_state', 'intact');
  });

  const siblingReadyPath = path.join(crashDir, 'sibling-ready.json');
  const attempt1Path = path.join(crashDir, 'attempt1.json');
  const siblingDonePath = path.join(crashDir, 'sibling-done.json');

  writeJsonAtomic(siblingReadyPath, {
    pid: process.pid,
    coordPid,
    hostId,
    hostGen,
    userDataDir,
    retry: testInfo.retry,
  });

  // Hold this sibling slot open while the other host dies via SIGKILL and respawns for retry=1
  const respawned = await waitForFile(attempt1Path, 10000);
  expect(respawned).toBe(true);

  // Verify this sibling host and its page/storage survived completely uninterrupted
  await expect(page.locator('#title')).toHaveText('crash-test-ok');
  expect(await page.evaluate(() => localStorage.getItem('sibling_state'))).toBe('intact');

  writeJsonAtomic(siblingDonePath, {
    pid: process.pid,
    hostId,
    hostGen,
    retry: testInfo.retry,
  });
});
