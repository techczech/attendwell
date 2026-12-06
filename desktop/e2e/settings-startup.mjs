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

function gateSettingsReads({ gatePicker, mainBundle, settingsFile, firstFile }) {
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
    settingsWrites: 0,
    pickerCalls: 0,
    nextFile: firstFile,
    readCounts: () => Object.fromEntries(Object.entries(reads).map(([channel, list]) => [channel, list.length])),
    async readAt(channel, index) {
      while (!reads[channel][index]) {
        await once(events, channel, { signal: AbortSignal.timeout(6000) });
      }
      return reads[channel][index];
    },
  };
  const fixture = globalThis.settingsFixture;
  const fs = require('node:fs/promises');
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (to === settingsFile) fixture.settingsWrites++;
  };

  if (gatePicker) {
    // Replace only the test-mode dialog stub in memory. The real host still validates IPC, reads the file, and applies its preview.
    const { registerHooks } = require('node:module');
    const { readFileSync } = require('node:fs');
    const { pathToFileURL } = require('node:url');
    const bundleUrl = pathToFileURL(mainBundle).href;
    const cancelStub = 'showOpenDialog: async () => ({ canceled: true, filePaths: [] })';
    fixture.pick = async () => {
      fixture.pickerCalls++;
      const file = fixture.nextFile;
      fixture.nextFile = null;
      return file ? { canceled: false, filePaths: [file] } : { canceled: true, filePaths: [] };
    };
    registerHooks({
      load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (url !== bundleUrl) return loaded;
        const source = readFileSync(mainBundle, 'utf8');
        if (source.split(cancelStub).length !== 2) throw new Error('Expected one test-mode picker stub in the desktop build');
        return { ...loaded, source: source.replace(cancelStub, 'showOpenDialog: globalThis.settingsFixture.pick') };
      },
    });
  }

  ipcMain.handle = function (channel, handler) {
    if (Object.hasOwn(reads, channel)) {
      const original = handler;
      handler = (event, ...args) => new Promise((release, reject) => {
        if (channel === picker) operations.push(channel);
        const reply = Promise.resolve(original(event, ...args));
        // The fixture will deliver this reply when instructed, including a real file-read rejection.
        void reply.catch(() => {});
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

async function launchSettings(t, { command = 'settings', gatePicker = false, firstPick } = {}) {
  const dir = mkdtempSync(join(scratch, 'settings-'));
  const home = join(dir, 'home');
  const profile = join(dir, 'profile');
  const registers = join(dir, 'registers');
  const stub = join(dir, 'settings-stub.cjs');
  for (const folder of [home, profile, registers]) mkdirSync(folder);
  const settingsFile = join(profile, 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({
    format: 'bridle-settings', version: 2, app: 'attendwell',
    settings: { 'updates.checkForNewVersions': false, 'workshops.registersFolder': registers }, keys: {}, changes: [],
  }));
  const files = {
    clean: join(dir, 'fictional-settings.json'),
    'refused file': join(dir, 'fictional-wrong-file.json'),
    'rejected IPC': join(dir, 'fictional-missing-file.json'),
  };
  writeFileSync(files.clean, JSON.stringify({
    format: 'bridle-settings-export', version: 1, app: 'attendwell',
    settings: { 'general.openLastWorkshop': true }, keys: {},
  }));
  writeFileSync(files['refused file'], JSON.stringify({ invented: true }));
  const gates = { gatePicker, mainBundle: join(root, 'out/main/index.js'), settingsFile, firstFile: files[firstPick] ?? null };
  writeFileSync(stub, `(${gateSettingsReads})(${JSON.stringify(gates)});\n`);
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
  if (command === 'import-settings') await runMenu(app, 'Import Settings…');
  else await main.evaluate(() => window.attendwell.runCommand('settings'));
  const page = await settingsWindow;
  page.setDefaultTimeout(6000);
  assert.deepEqual(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => window.isVisible())), [false, false]);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { app, main, page, errors, settingsFile, files };
}

async function runMenu(app, label) {
  await app.evaluate(({ Menu, BrowserWindow }, label) => {
    const item = Menu.getApplicationMenu().items.flatMap((menu) => menu.submenu?.items ?? [])
      .find((entry) => entry.label === label);
    if (!item?.enabled) throw new Error(`${label} must be available`);
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  }, label);
}

const settingsRead = 'bridle-settings:view';
const updateRead = 'attendwell:update';
const refusal = 'Fictional IPC refusal';
const retryImport = (page) => page.getByRole('button', { name: 'Retry import', exact: true });
const retrySettings = (page) => page.getByRole('button', { name: 'Retry settings', exact: true });
const retryUpdateStatus = (page) => page.getByRole('button', { name: 'Retry update status', exact: true });
const retryButtons = (page) => page.getByRole('button', { name: /^Retry(?: |$)/ });
const generalSetting = (page) => page.getByText('Open the last workshop at launch', { exact: true });

async function settle({ app, page }, channel, { index = 0, refused = false, patch } = {}) {
  await app.evaluate(async (_electron, { channel, index, refused, refusal, patch }) => {
    const read = await globalThis.settingsFixture.readAt(channel, index);
    if (refused) read.reject(new Error(refusal));
    else {
      try {
        const value = await read.reply;
        read.release(patch ? { ...value, ...patch } : value);
      } catch (error) {
        read.reject(error);
      }
    }
    await new Promise(setImmediate);
  }, { channel, index, refused, refusal, patch });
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
  assert.equal(await retrySettings(page).isVisible(), true, 'Settings view refusal must offer Retry');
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
  assert.equal(await retryUpdateStatus(page).count(), 0);
  await page.getByRole('button', { name: 'About', exact: true }).click();
  assert.match(await page.getByRole('alert').innerText(), /could not load update status/i);
  assert.equal(await retryUpdateStatus(page).isEnabled(), true);
  assert.deepEqual(errors, []);
});

const aboutSelected = (page) => page.locator('button[data-section="about"][aria-current="page"]');
const openAbout = (page) => page.getByRole('button', { name: 'About', exact: true }).click();
const picker = 'bridle-settings:importPreview';
const apply = 'bridle-settings:importApply';
const importFailed = (page) => page.getByRole('alert').filter({ hasText: /could not .*import/i });

const importTrace = ({ app }) => app.evaluate(() => {
  const { operations, pickerCalls, settingsWrites } = globalThis.settingsFixture;
  return { operations, pickerCalls, settingsWrites };
});

async function assertReadOnly(window, before, attempts) {
  assert.deepEqual(await importTrace(window), {
    operations: Array(attempts).fill(picker), pickerCalls: attempts, settingsWrites: 0,
  });
  assert.deepEqual(readFileSync(window.settingsFile), before, 'Import Settings changed the fictional settings file before Apply');
}

async function chooseFile({ app, files }, file) {
  await app.evaluate((_electron, path) => { globalThis.settingsFixture.nextFile = path; }, files[file]);
}

for (const outcome of ['cancelled', 'refused file', 'rejected IPC']) {
  test(`native import distinguishes ${outcome}`, async (t) => {
    const window = await launchSettings(t, { command: 'import-settings', gatePicker: true, firstPick: outcome });
    const { page, errors, settingsFile } = window;
    const before = readFileSync(settingsFile);
    await settle(window, updateRead);
    await settle(window, settingsRead);
    await settle(window, picker);

    t.diagnostic(JSON.stringify({
      outcome, ...await importTrace(window), unchanged: readFileSync(settingsFile).equals(before),
      visibleAlert: await page.getByRole('alert').allTextContents(),
      dialogs: await page.getByRole('dialog').allTextContents(), retry: await retryImport(page).count(),
    }));
    await assertReadOnly(window, before, 1);
    assert.equal(await page.getByRole('dialog').count(), outcome === 'refused file' ? 1 : 0);
    if (outcome === 'refused file') {
      assert.equal(await page.getByRole('dialog', { name: 'This file cannot be imported' }).isVisible(), true);
      assert.equal(await page.getByRole('button', { name: 'Choose another file…' }).isVisible(), true);
    } else {
      assert.equal(await generalSetting(page).isVisible(), true);
    }
    const rejected = outcome === 'rejected IPC';
    assert.equal(await importFailed(page).isVisible(), rejected, 'Only a rejected picker IPC must explain the import failure');
    assert.equal(await retryImport(page).count(), rejected ? 1 : 0);
    assert.deepEqual(errors, []);
  });
}

test('Retry import can cancel the picker and preview, and writes only after Apply', async (t) => {
  const window = await launchSettings(t, { gatePicker: true });
  const { app, page, errors, settingsFile } = window;
  const before = readFileSync(settingsFile);
  await settle(window, updateRead);
  await settle(window, settingsRead);

  await chooseFile(window, 'rejected IPC');
  await runMenu(app, 'Import Settings…');
  await settle(window, picker);
  assert.equal(await importFailed(page).isVisible(), true);
  await assertReadOnly(window, before, 1);

  await retryImport(page).click(); // The stub has no selected file for this attempt.
  await settle(window, picker, { index: 1 });
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await retryImport(page).count(), 0);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await assertReadOnly(window, before, 2);

  await chooseFile(window, 'rejected IPC');
  await runMenu(app, 'Import Settings…');
  await settle(window, picker, { index: 2 });
  assert.equal(await importFailed(page).isVisible(), true);
  await assertReadOnly(window, before, 3);

  await chooseFile(window, 'clean');
  await retryImport(page).click();
  await settle(window, picker, { index: 3 });
  const preview = page.getByRole('dialog', { name: 'Import settings', exact: true });
  t.diagnostic(JSON.stringify({ previewDialogs: await page.getByRole('dialog').allTextContents() }));
  await preview.waitFor();
  assert.match(await preview.innerText(), /Open the last workshop at launch/);
  assert.equal(await importFailed(page).count(), 0);
  await assertReadOnly(window, before, 4);

  await preview.getByRole('button', { name: 'Cancel', exact: true }).click();
  await preview.waitFor({ state: 'hidden' });
  assert.equal(await importFailed(page).count(), 0);
  assert.equal(await retryImport(page).count(), 0);
  await assertReadOnly(window, before, 4);

  await chooseFile(window, 'rejected IPC');
  await runMenu(app, 'Import Settings…');
  await settle(window, picker, { index: 4 });
  await chooseFile(window, 'clean');
  await retryImport(page).click();
  await settle(window, picker, { index: 5 });
  await preview.waitFor();
  await assertReadOnly(window, before, 6);
  t.diagnostic(JSON.stringify({ stage: 'before Apply', ...await importTrace(window) }));

  await preview.getByRole('button', { name: 'Import 1 setting', exact: true }).click();
  await page.locator('button[data-section="changes"][aria-current="page"]').waitFor();
  await page.getByRole('button', { name: 'General', exact: true }).click();
  await page.getByRole('switch', { name: 'Open the last workshop at launch', checked: true }).waitFor();
  const saved = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.equal(saved.settings['general.openLastWorkshop'], true);
  assert.equal(saved.changes.length, 1);
  assert.equal(saved.changes[0].who.kind, 'import');
  const trace = await importTrace(window);
  assert.deepEqual(trace, { operations: [...Array(6).fill(picker), apply], pickerCalls: 6, settingsWrites: 1 });
  t.diagnostic(JSON.stringify({ stage: 'after Apply', ...trace }));
  assert.deepEqual(errors, []);
});

test('manual About navigation retires an existing import warning and Retry', async (t) => {
  const window = await launchSettings(t, { command: 'import-settings', gatePicker: true, firstPick: 'rejected IPC' });
  const { page, settingsFile, errors } = window;
  const before = readFileSync(settingsFile);
  await settle(window, updateRead, { refused: true });
  await settle(window, settingsRead);
  await settle(window, picker);
  assert.equal(await importFailed(page).isVisible(), true);
  assert.equal(await retryButtons(page).count(), 1);

  await openAbout(page);
  await aboutSelected(page).waitFor();
  const alerts = await page.getByRole('alert').allTextContents();
  const buttonLabels = await retryButtons(page).allTextContents();
  t.diagnostic(JSON.stringify({ alerts, retryButtons: buttonLabels, ...await importTrace(window) }));
  await assertReadOnly(window, before, 1);
  assert.deepEqual(errors, []);
  assert.equal(await importFailed(page).count(), 0, 'Manual About navigation left the earlier import warning visible');
  assert.equal(buttonLabels.length, 1, 'About should offer only its own update status Retry');
  assert.match(alerts.join(' '), /could not load update status/i);

  await page.getByRole('button', { name: 'General', exact: true }).click();
  await generalSetting(page).waitFor();
  assert.equal(await importFailed(page).count(), 0, 'Returning to General revived the retired import warning');
  assert.equal(await retryImport(page).count(), 0);
  await assertReadOnly(window, before, 1);
});

for (const [navigation, open] of [
  ['the native About command', ({ app }) => runMenu(app, 'About AttendWell')],
  ['manual About navigation', ({ page }) => openAbout(page)],
]) {
  for (const outcome of ['clean', 'rejected IPC']) {
    test(`${navigation} supersedes an import reply with ${outcome}`, async (t) => {
      const window = await launchSettings(t, { gatePicker: true });
      const { app, page, errors, settingsFile } = window;
      const before = readFileSync(settingsFile);
      await settle(window, updateRead);
      await settle(window, settingsRead);

      await chooseFile(window, outcome);
      await runMenu(app, 'Import Settings…');
      const replyKind = await app.evaluate(async (_electron, picker) => {
        const read = await globalThis.settingsFixture.readAt(picker, 0);
        // Let main finish; the IPC reply to the renderer stays gated until after About opens.
        return read.reply.then(
          (picked) => picked && !picked.preview.refused ? 'clean' : 'unexpected preview',
          () => 'rejected IPC',
        );
      }, picker);
      assert.equal(replyKind, outcome);
      await open(window);
      await aboutSelected(page).waitFor();
      await settle(window, picker);

      t.diagnostic(JSON.stringify({
        lateReply: outcome,
        aboutSelected: await aboutSelected(page).isVisible(),
        alerts: await page.getByRole('alert').allTextContents(),
        dialogs: await page.getByRole('dialog').allTextContents(),
        ...await importTrace(window),
      }));
      await assertReadOnly(window, before, 1);
      assert.deepEqual(errors, []);
      assert.equal(await aboutSelected(page).isVisible(), true, 'The earlier import reply displaced About');
      assert.equal(await page.getByRole('dialog').count(), 0, 'The earlier import reply opened a sheet');
      assert.equal(await importFailed(page).count(), 0, 'The earlier import reply showed a stale failure');
      assert.equal(await retryButtons(page).count(), 0);
    });
  }
}

for (const outcome of ['clean', 'rejected IPC']) {
  test(`manual About navigation supersedes an in-page import reply with ${outcome}`, async (t) => {
    const window = await launchSettings(t, { gatePicker: true, firstPick: outcome });
    const { app, page, errors, settingsFile } = window;
    const before = readFileSync(settingsFile);
    await settle(window, updateRead);
    await settle(window, settingsRead);
    await page.getByRole('button', { name: 'Import settings…', exact: true }).click();
    await app.evaluate(async (_electron, picker) => { await globalThis.settingsFixture.readAt(picker, 0); }, picker);
    await openAbout(page);
    await aboutSelected(page).waitFor();
    await settle(window, picker);

    t.diagnostic(JSON.stringify({
      lateReply: outcome, alerts: await page.getByRole('alert').allTextContents(),
      dialogs: await page.getByRole('dialog').allTextContents(), ...await importTrace(window),
    }));
    await assertReadOnly(window, before, 1);
    assert.deepEqual(errors, []);
    assert.equal(await aboutSelected(page).isVisible(), true);
    assert.equal(await page.getByRole('dialog').count(), 0, 'The earlier in-page import reply opened a sheet');
    assert.equal(await page.getByRole('alert').count(), 0, 'The earlier in-page import reply showed a stale failure');
  });
}

async function sendSection({ app, page }, request) {
  await app.evaluate(async (_electron, { request, settingsRead }) => {
    const { sender } = await globalThis.settingsFixture.readAt(settingsRead, 0);
    sender.send('bridle-settings:section', request);
  }, { request, settingsRead });
  await rendererTurn(page);
}

async function activateByKeyboard(page, button) {
  await button.waitFor();
  for (let steps = 0; steps < 40; steps++) {
    if (await button.evaluate((element) => element === document.activeElement)) {
      await page.keyboard.press('Enter');
      return;
    }
    await page.keyboard.press('Tab');
  }
  assert.fail(`Could not reach ${await button.innerText()} by keyboard`);
}

test('simultaneous import and update failures have independent keyboard retries', async (t) => {
  const window = await launchSettings(t, { gatePicker: true, firstPick: 'rejected IPC' });
  const { app, page, errors, settingsFile } = window;
  const before = readFileSync(settingsFile);
  await settle(window, settingsRead);
  await settle(window, updateRead, { refused: true });
  // Exercise two failures in one visit via a section request scoped to About.
  await sendSection(window, { section: 'about', action: 'import' });
  await settle(window, picker);
  assert.equal(await aboutSelected(page).isVisible(), true);
  assert.equal(await retryImport(page).isVisible(), true);
  assert.equal(await retryUpdateStatus(page).isVisible(), true);
  const readCounts = () => app.evaluate(() => globalThis.settingsFixture.readCounts());

  await activateByKeyboard(page, retryUpdateStatus(page));
  await settle(window, updateRead, { index: 1, refused: true });
  assert.equal(await retryImport(page).isVisible(), true);
  assert.deepEqual(await readCounts(), { [settingsRead]: 1, [updateRead]: 2, [picker]: 1 });
  await assertReadOnly(window, before, 1);

  await activateByKeyboard(page, retryImport(page)); // No selection, so the picker is cancelled.
  await settle(window, picker, { index: 1 });
  assert.equal(await retryUpdateStatus(page).isVisible(), true);
  assert.equal(await retryImport(page).count(), 0);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(await readCounts(), { [settingsRead]: 1, [updateRead]: 2, [picker]: 2 });
  await assertReadOnly(window, before, 2);

  await activateByKeyboard(page, retryUpdateStatus(page));
  await settle(window, updateRead, { index: 2 });
  assert.equal(await page.locator('[data-about-version]').isVisible(), true);
  assert.equal(await retryButtons(page).count(), 0);
  assert.deepEqual(await readCounts(), { [settingsRead]: 1, [updateRead]: 3, [picker]: 2 });
  await assertReadOnly(window, before, 2);
  assert.deepEqual(errors, []);
});

test('repeated read-only retries recover to the latest requested section and keep one import listener', async (t) => {
  const window = await launchSettings(t);
  const { app, main, page, errors, settingsFile } = window;
  await settle(window, settingsRead, { refused: true });
  await settle(window, updateRead, { refused: true });
  const before = readFileSync(settingsFile);
  const operations = () => app.evaluate(() => globalThis.settingsFixture.operations);

  await sendSection(window, { section: 'general', action: 'import' });
  assert.deepEqual(await operations(), [picker]);
  await retrySettings(page).click();
  await settle(window, settingsRead, { index: 1, refused: true });
  await retrySettings(page).click();
  await main.evaluate(() => window.attendwell.runCommand('app.about'));
  await rendererTurn(page);
  await settle(window, settingsRead, { index: 2, patch: { request: { section: 'general', action: 'import' } } });
  assert.equal(await aboutSelected(page).isVisible(), true, 'Retry replaced the latest section with its older request');
  assert.deepEqual(await operations(), [picker], 'Settings Retry replayed the picker or wrote a setting');

  await retryUpdateStatus(page).click();
  await settle(window, updateRead, { index: 1, refused: true });
  await retryUpdateStatus(page).click();
  await settle(window, updateRead, { index: 2 });
  assert.equal(await page.locator('[data-about-version]').isVisible(), true);
  assert.equal(await retryUpdateStatus(page).count(), 0);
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
  await retrySettings(page).click();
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
