import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
assert.ok(process.argv[2], 'Pass a private scratch directory');
const scratch = resolve(process.argv[2]);

// Keep the Settings renderer and sandboxed preload real while replacing the connection IPC handlers.
function installConnectionStub() {
  const { ipcMain } = require('electron');
  const handle = ipcMain.handle;
  const attempts = [];
  let view = {
    tunnel: { state: 'online', url: 'https://check-in.invalid' },
    workshopTitle: null,
    testAvailable: true,
  };
  let settings;
  globalThis.connectionStub = {
    attempts,
    change(next) {
      view = { ...view, ...next };
      settings.send('attendwell:connection-changed', view);
    },
  };
  ipcMain.handle = function (channel, handler) {
    if (channel === 'attendwell:connection') {
      handler = ({ sender }) => {
        settings = sender;
        return view;
      };
    }
    if (channel === 'attendwell:connection-test') {
      handler = () => new Promise((resolve, reject) => attempts.push({ resolve, reject }));
    }
    return handle.call(this, channel, handler);
  };
}

async function launchSettings(t) {
  const dir = mkdtempSync(join(scratch, 'connection-'));
  const home = join(dir, 'home');
  const profile = join(dir, 'profile');
  const registers = join(dir, 'registers');
  const stub = join(dir, 'connection-stub.cjs');
  for (const folder of [home, profile, registers]) mkdirSync(folder);
  writeFileSync(stub, `(${installConnectionStub})();\n`);
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    format: 'bridle-settings', version: 2, app: 'attendwell',
    settings: { 'updates.checkForNewVersions': false }, keys: {}, changes: [],
  }));
  const app = await electron.launch({
    args: ['-r', stub, root, '--use-mock-keychain'], cwd: root, timeout: 15_000,
    env: {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
      ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: profile, ATTENDWELL_REGISTERS: registers,
    },
  });
  t.after(() => app.close());
  const main = await app.firstWindow({ timeout: 6000 });
  await main.waitForFunction(() => typeof window.attendwell?.runCommand === 'function', null, { timeout: 6000 });
  const settingsWindow = app.waitForEvent('window', { timeout: 6000 });
  await main.evaluate(() => window.attendwell.runCommand('settings'));
  const page = await settingsWindow;
  page.setDefaultTimeout(6000);
  assert.deepEqual(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => window.isVisible())), [false, false]);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('button', { name: 'Connection', exact: true }).click();
  await page.getByText('check-in.invalid', { exact: true }).waitFor();
  return { app, page, errors };
}

const testButton = (page) => page.getByRole('button', { name: 'Test connection', exact: true });
const retryButton = (page) => page.getByRole('button', { name: 'Test again', exact: true });
const testing = (page) => page.getByText('Testing…', { exact: true });

async function startAttempt(app, page, button, count) {
  await button.click();
  await testing(page).waitFor();
  assert.equal(await testButton(page).isDisabled(), true);
  await page.evaluate(() => window.attendwellConnection.view());
  assert.equal(await app.evaluate(() => globalThis.connectionStub.attempts.length), count);
}

async function settleAttempt(app, page, index, { refused = false, result } = {}) {
  await app.evaluate(async (_electron, { index, refused, result }) => {
    const attempt = globalThis.connectionStub.attempts[index];
    if (refused) attempt.reject(new Error('Fictional bridge refusal'));
    else attempt.resolve(result);
    await new Promise(setImmediate);
  }, { index, refused, result });
  await page.evaluate(async () => {
    // Cross the same bridge, then allow React to commit the preceding result.
    await window.attendwellConnection.view();
    await new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready)));
  });
}

test('a refused Settings connection test clears Testing and offers Test again', async (t) => {
  const { app, page, errors } = await launchSettings(t);
  await startAttempt(app, page, testButton(page), 1);
  await settleAttempt(app, page, 0, { refused: true });

  const pending = await testing(page).isVisible();
  const disabled = (await testButton(page).count()) > 0 && await testButton(page).isDisabled();
  const retry = await retryButton(page).isVisible();
  t.diagnostic(JSON.stringify({ pending, disabled, retry, errors }));
  assert.equal(pending, false, 'Testing… persisted after the bridge rejected');
  assert.equal(retry, true, 'A refused test must offer Test again');
  assert.equal(await retryButton(page).isEnabled(), true);
  assert.equal((await page.getByRole('alert').textContent())?.trim(), 'The test could not run. Try again.');
  assert.deepEqual(errors, [], 'The renderer must handle the rejection');
});

test('a structured unsuccessful Settings connection test already settles', async (t) => {
  const { app, page, errors } = await launchSettings(t);
  await startAttempt(app, page, testButton(page), 1);
  const advice = 'The fictional check-in address did not answer.';
  await settleAttempt(app, page, 0, { result: { ok: false, reason: 'fixture-timeout', advice } });

  assert.equal((await page.getByRole('alert').textContent())?.trim(), advice);
  assert.equal(await testing(page).isVisible(), false);
  assert.equal(await retryButton(page).isEnabled(), true);
  assert.deepEqual(errors, []);
});

test('a rejection for an old address leaves the replacement test pending', async (t) => {
  const { app, page, errors } = await launchSettings(t);
  await startAttempt(app, page, testButton(page), 1);
  await app.evaluate(() => globalThis.connectionStub.change({
    tunnel: { state: 'online', url: 'https://replacement.invalid' },
  }));
  await page.getByText('replacement.invalid', { exact: true }).waitFor();
  await startAttempt(app, page, testButton(page), 2);

  await settleAttempt(app, page, 0, { refused: true });
  assert.equal(await testing(page).isVisible(), true, 'The current attempt must stay pending');
  assert.equal(await testButton(page).isDisabled(), true);
  assert.equal(await page.getByRole('alert').count(), 0, 'The earlier rejection must not show advice');

  await settleAttempt(app, page, 1, { result: { ok: true } });
  await page.getByText('The check-in address reached this laptop just now.', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('a successful retry after a refusal restores the existing success message', async (t) => {
  const { app, page, errors } = await launchSettings(t);
  await startAttempt(app, page, testButton(page), 1);
  await settleAttempt(app, page, 0, { refused: true });
  await startAttempt(app, page, retryButton(page), 2);
  await settleAttempt(app, page, 1, { result: { ok: true } });

  await page.getByText('The check-in address reached this laptop just now.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await testing(page).isVisible(), false);
  assert.equal(await retryButton(page).isEnabled(), true);
  assert.deepEqual(errors, []);
});

test('a result from before reconnect cannot replace the new test result', async (t) => {
  const { app, page, errors } = await launchSettings(t);
  await startAttempt(app, page, testButton(page), 1);
  await app.evaluate(() => globalThis.connectionStub.change({
    tunnel: { state: 'reconnecting', url: 'https://check-in.invalid', attempt: 1 },
    testAvailable: false,
  }));
  await page.getByRole('status').filter({ hasText: 'Reconnecting… attempt 1' }).waitFor();
  await testing(page).waitFor({ state: 'hidden' });
  assert.equal(await testButton(page).isDisabled(), true);

  await app.evaluate(() => globalThis.connectionStub.change({
    tunnel: { state: 'online', url: 'https://check-in.invalid' },
    testAvailable: true,
  }));
  await page.getByRole('status').filter({ hasText: /^Online$/ }).waitFor();
  assert.equal(await testButton(page).isEnabled(), true);
  await startAttempt(app, page, testButton(page), 2);

  const advice = 'The connection test after reconnect did not answer.';
  await settleAttempt(app, page, 1, { result: { ok: false, reason: 'fixture-timeout', advice } });
  assert.equal((await page.getByRole('alert').textContent())?.trim(), advice);
  await settleAttempt(app, page, 0, { result: { ok: true } });
  assert.equal((await page.getByRole('alert').textContent())?.trim(), advice);
  assert.equal(await page.getByText('The check-in address reached this laptop just now.', { exact: true }).count(), 0);
  assert.equal(await retryButton(page).isEnabled(), true);
  assert.deepEqual(errors, []);
});
