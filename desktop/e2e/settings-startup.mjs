// Hidden Settings window with the real renderer and preload, and gated Settings IPC replies.
// Run after building desktop: node desktop/e2e/settings-startup.mjs <private-scratch>
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
assert.ok(process.argv[2], 'Pass a private scratch directory');
const scratch = resolve(process.argv[2]);

function gateSettingsReads(gatePicker) {
  const { app, ipcMain } = require('electron');
  app.on('browser-window-created', (_event, window) => {
    window.webContents.setBackgroundThrottling(false);
  });
  const { EventEmitter, once } = require('node:events');
  const events = new EventEmitter();
  const handle = ipcMain.handle;
  const reads = { 'bridle-settings:view': [], 'attendwell:update': [] };
  const picker = 'bridle-settings:importPreview';
  if (gatePicker) reads[picker] = [];
  const operations = [];
  globalThis.settingsFixture = {
    operations,
    readCounts: () => Object.fromEntries(Object.entries(reads).map(([channel, list]) => [channel, list.length])),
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
        if (channel === picker) operations.push(channel);
        const reply = Promise.resolve(original(event, ...args));
        reads[channel].push({ release, reject, reply, sender: event.sender });
        events.emit(channel);
      });
    } else if (channel.startsWith('bridle-settings:') || channel === 'attendwell:update-action') {
      const original = handler;
      handler = (...args) => {
        operations.push(channel);
        return original(...args);
      };
    }
    return handle.call(this, channel, handler);
  };
}

async function launchSettings(t, { command = 'settings', gatePicker = false } = {}) {
  const dir = mkdtempSync(join(scratch, 'settings-'));
  const home = join(dir, 'home');
  const profile = join(dir, 'profile');
  const registers = join(dir, 'registers');
  const stub = join(dir, 'settings-stub.cjs');
  for (const folder of [home, profile, registers]) mkdirSync(folder);
  writeFileSync(stub, `(${gateSettingsReads})(${gatePicker});\n`);
  const settingsFile = join(profile, 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({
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
  await main.evaluate((id) => window.attendwell.runCommand(id), command);
  const page = await settingsWindow;
  page.setDefaultTimeout(6000);
  assert.deepEqual(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => window.isVisible())), [false, false]);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { app, main, page, errors, settingsFile };
}

const settingsRead = 'bridle-settings:view';
const updateRead = 'attendwell:update';
const refusal = 'Fictional IPC refusal';
const retry = (page) => page.getByRole('button', { name: 'Retry', exact: true });
const generalSetting = (page) => page.getByText('Open the last workshop at launch', { exact: true });

async function settle({ app, page }, channel, { index = 0, refused = false, patch, result } = {}) {
  await app.evaluate(async (_electron, { channel, index, refused, refusal, patch, result }) => {
    const read = await globalThis.settingsFixture.readAt(channel, index);
    if (refused) read.reject(new Error(refusal));
    else if (result !== undefined) read.release(result);
    else read.release(patch ? { ...await read.reply, ...patch } : await read.reply);
    await new Promise(setImmediate);
  }, { channel, index, refused, refusal, patch, result });
  await rendererTurn(page);
}

async function rendererTurn(page) {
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

const aboutSelected = (page) => page.locator('button[data-section="about"][aria-current="page"]');
const picker = 'bridle-settings:importPreview';
const importFailed = (page) => page.getByRole('alert').filter({ hasText: /could not .*import/i });
const refusedFile = {
  fileName: 'fictional-wrong-file.json',
  preview: {
    changes: [], skipped: [], alreadyMatch: 0,
    refused: { code: 'wrong-format', message: 'This is not a settings export' },
  },
};

for (const outcome of ['cancelled', 'refused file', 'rejected IPC']) {
  test(`native import distinguishes ${outcome}`, async (t) => {
    const window = await launchSettings(t, { command: 'import-settings', gatePicker: true });
    const { app, page, errors, settingsFile } = window;
    const before = readFileSync(settingsFile);
    await settle(window, updateRead);
    await settle(window, settingsRead);
    await settle(window, picker, {
      refused: outcome === 'rejected IPC',
      result: outcome === 'refused file' ? refusedFile : undefined,
    });

    const operations = await app.evaluate(() => globalThis.settingsFixture.operations);
    const unchanged = readFileSync(settingsFile).equals(before);
    t.diagnostic(JSON.stringify({
      outcome, operations, settingsWriteCalls: operations.filter((channel) => channel !== picker).length, unchanged,
      visibleAlert: await page.getByRole('alert').allTextContents(),
      dialogs: await page.getByRole('dialog').allTextContents(), retry: await retry(page).count(),
    }));
    assert.deepEqual(operations, [picker]);
    assert.equal(unchanged, true, 'Opening Import Settings changed the fictional settings file');
    assert.equal(await page.getByRole('dialog').count(), outcome === 'refused file' ? 1 : 0);
    if (outcome === 'refused file') {
      assert.equal(await page.getByRole('dialog', { name: 'This file cannot be imported' }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: 'Choose another file…' }).isVisible(), true);
    } else {
      assert.equal(await generalSetting(page).isVisible(), true);
    }
    const rejected = outcome === 'rejected IPC';
    assert.equal(await importFailed(page).isVisible(), rejected, 'Only a rejected picker IPC must explain the import failure');
    assert.equal(await retry(page).count(), rejected ? 1 : 0);
    assert.deepEqual(errors, []);
  });
}

async function sendSection({ app, page }, request) {
  await app.evaluate(async (_electron, { request, settingsRead }) => {
    const { sender } = await globalThis.settingsFixture.readAt(settingsRead, 0);
    sender.send('bridle-settings:section', request);
  }, { request, settingsRead });
  await rendererTurn(page);
}

test('repeated read-only retries recover to the latest requested section and keep one import listener', async (t) => {
  const window = await launchSettings(t);
  const { app, main, page, errors, settingsFile } = window;
  await settle(window, settingsRead, { refused: true });
  await settle(window, updateRead, { refused: true });
  const before = readFileSync(settingsFile);
  const operations = () => app.evaluate(() => globalThis.settingsFixture.operations);

  await sendSection(window, { section: 'general', action: 'import' });
  assert.deepEqual(await operations(), [picker]);
  await retry(page).click();
  await settle(window, settingsRead, { index: 1, refused: true });
  await retry(page).click();
  await main.evaluate(() => window.attendwell.runCommand('app.about'));
  await rendererTurn(page);
  await settle(window, settingsRead, { index: 2, patch: { request: { section: 'general', action: 'import' } } });
  assert.equal(await aboutSelected(page).isVisible(), true, 'Retry replaced the latest section with its older request');
  assert.deepEqual(await operations(), [picker], 'Settings Retry replayed the picker or wrote a setting');

  await retry(page).click();
  await settle(window, updateRead, { index: 1, refused: true });
  await retry(page).click();
  await settle(window, updateRead, { index: 2 });
  assert.equal(await page.locator('[data-about-version]').isVisible(), true);
  assert.equal(await retry(page).count(), 0);
  assert.deepEqual(await operations(), [picker], 'Update Retry invoked a write or update action');

  await sendSection(window, { section: 'general', action: 'import' });
  assert.deepEqual(await operations(), [picker, picker], 'One section request must open one picker after repeated retries');
  assert.deepEqual(await app.evaluate(() => globalThis.settingsFixture.readCounts()), { [settingsRead]: 3, [updateRead]: 3 });
  assert.deepEqual(readFileSync(settingsFile), before, 'Retry changed the fictional settings file');
  assert.deepEqual(errors, []);
});

test('Settings Retry can use the recovered section from the view without running its import action', async (t) => {
  const window = await launchSettings(t);
  const { app, page, errors } = window;
  await settle(window, updateRead);
  await settle(window, settingsRead, { refused: true });
  await retry(page).click();
  await settle(window, settingsRead, { index: 1, patch: { request: { section: 'about', action: 'import' } } });

  assert.equal(await aboutSelected(page).isVisible(), true);
  assert.deepEqual(await app.evaluate(() => globalThis.settingsFixture.operations), []);
  assert.deepEqual(errors, []);
});

test('late initial replies preserve newer Settings and update events', async (t) => {
  const window = await launchSettings(t);
  const { app, main, page, errors } = window;
  await app.evaluate(async (_electron, { settingsRead, updateRead }) => {
    const fixture = globalThis.settingsFixture;
    const { reply: viewReply, sender } = await fixture.readAt(settingsRead, 0);
    const view = await viewReply;
    const update = await (await fixture.readAt(updateRead, 0)).reply;
    const state = { ...view.state, settings: { ...view.state.settings, 'general.openLastWorkshop': true } };
    sender.send('bridle-settings:changed', { ...view, state });
    sender.send('attendwell:update-changed', { ...update, running: '9.8.7' });
  }, { settingsRead, updateRead });
  await main.evaluate(() => window.attendwell.runCommand('app.about'));
  const version = page.locator('[data-about-version]');
  await version.filter({ hasText: '9.8.7' }).waitFor();

  await settle(window, settingsRead, { patch: { request: { section: 'general' } } });
  assert.equal(await aboutSelected(page).isVisible(), true, 'A late view changed the active section');
  await settle(window, updateRead);
  assert.match(await version.innerText(), /9\.8\.7/, 'A late snapshot replaced the pushed update version');
  await page.getByRole('button', { name: 'General', exact: true }).click();
  const openLast = page.getByRole('switch', { name: 'Open the last workshop at launch', exact: true });
  assert.equal(await openLast.getAttribute('aria-checked'), 'true', 'A late view replaced the pushed setting');
  assert.deepEqual(errors, []);
});
