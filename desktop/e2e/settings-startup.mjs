// Hidden Settings window with the real renderer and preload, and gated Settings IPC replies.
// Run after building desktop: node desktop/e2e/settings-startup.mjs <private-scratch>
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
assert.ok(process.argv[2], 'Pass a private scratch directory');
const scratch = resolve(process.argv[2]);

function gateSettingsReads() {
  const { app, ipcMain } = require('electron');
  app.on('browser-window-created', (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
  });
  const { EventEmitter, once } = require('node:events');
  const events = new EventEmitter();
  const handle = ipcMain.handle;
  const reads = { 'bridle-settings:view': [], 'attendwell:update': [] };
  globalThis.settingsFixture = {
    async readAt(channel, index) {
      while (!reads[channel][index]) {
        await once(events, channel, { signal: AbortSignal.timeout(6000) });
      }
      return reads[channel][index];
    },
  };
  ipcMain.handle = function (channel, handler) {
    if (Object.hasOwn(reads, channel)) {
      const original = handler;
      handler = (event, ...args) => new Promise((release, reject) => {
        const reply = Promise.resolve(original(event, ...args));
        reads[channel].push({ release, reject, reply });
        events.emit(channel);
      });
    }
    return handle.call(this, channel, handler);
  };
}

async function launchSettings(t) {
  const dir = mkdtempSync(join(scratch, 'settings-'));
  const home = join(dir, 'home');
  const profile = join(dir, 'profile');
  const registers = join(dir, 'registers');
  const stub = join(dir, 'settings-stub.cjs');
  for (const folder of [home, profile, registers]) mkdirSync(folder);
  writeFileSync(stub, `(${gateSettingsReads})();\n`);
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
  return { app, page, errors };
}

const settingsRead = 'bridle-settings:view';
const updateRead = 'attendwell:update';
const refusal = 'Fictional IPC refusal';
const retry = (page) => page.getByRole('button', { name: 'Retry', exact: true });
const generalSetting = (page) => page.getByText('Open the last workshop at launch', { exact: true });

async function settle({ app, page }, channel, { index = 0, refused = false } = {}) {
  await app.evaluate(async (_electron, { channel, index, refused, refusal }) => {
    const read = await globalThis.settingsFixture.readAt(channel, index);
    if (refused) read.reject(new Error(refusal));
    else read.release(await read.reply);
    await new Promise(setImmediate);
  }, { channel, index, refused, refusal });
  await page.evaluate(async () => {
    // Round-trip through the same preload, then allow the renderer to commit the settled reply.
    await window.attendwellConnection.view();
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
}

async function recordRenderer(t, { page, errors }) {
  t.diagnostic(JSON.stringify({ settingsText: (await page.locator('#root').innerText()).trim(), errors }));
}

test('a refused Settings view offers Retry without displaying editable defaults', async (t) => {
  const window = await launchSettings(t);
  const { page, errors } = window;
  await settle(window, updateRead);
  await settle(window, settingsRead, { refused: true });
  await recordRenderer(t, window);
  assert.equal(await retry(page).isVisible(), true, 'Settings view refusal must offer Retry');
  assert.match(await page.getByRole('alert').innerText(), /could not load settings/i);
  assert.equal(await generalSetting(page).count(), 0);
  assert.deepEqual(errors, []);
});

test('a refused update snapshot leaves Settings usable and offers Retry in About', async (t) => {
  const window = await launchSettings(t);
  const { page, errors } = window;
  await settle(window, settingsRead);
  await settle(window, updateRead, { refused: true });
  await recordRenderer(t, window);
  assert.equal(await generalSetting(page).isVisible(), true, 'Settings must open even when update status is unavailable');
  assert.equal(await retry(page).count(), 0);
  await page.getByRole('button', { name: 'About', exact: true }).click();
  assert.match(await page.getByRole('alert').innerText(), /could not load update status/i);
  assert.equal(await retry(page).isEnabled(), true);
  assert.deepEqual(errors, []);
});
