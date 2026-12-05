// Hidden Electron fixture. From desktop: bun run build && node --test e2e/focused-workshop.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
const run = mkdtempSync(join(process.env.ATTENDWELL_FIXTURE_TMP ?? tmpdir(), 'focus-'));
console.log(`Fixture files: ${run}`);
const kites = { id: 'fixture-kites', title: 'Paper Kites' };
const lanterns = { id: 'fixture-lanterns', title: 'Paper Lanterns' };

// Observe real IPC invocations, including duplicate requests, before the app starts.
function recordSwitches() {
  const { ipcMain } = require('electron');
  const register = ipcMain.handle;
  globalThis.workshopSwitches = { opened: [], leaves: 0 };
  ipcMain.handle = function (channel, handle) {
    return register.call(this, channel, (event, ...args) => {
      if (channel === 'attendwell:open-workshop') globalThis.workshopSwitches.opened.push(args[0]);
      if (channel === 'attendwell:session-action' && args[0]?.kind === 'leave') globalThis.workshopSwitches.leaves++;
      return handle(event, ...args);
    });
  };
}

const traceScript = join(run, 'record-switches.cjs');
writeFileSync(traceScript, `(${recordSwitches})();\n`);

async function launch(t) {
  const dir = mkdtempSync(join(run, 'case-'));
  const home = join(dir, 'home');
  const profile = join(dir, 'profile');
  const registers = join(dir, 'registers');
  mkdirSync(home);
  mkdirSync(profile);
  for (const workshop of [kites, lanterns]) {
    const folder = join(registers, workshop.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'workshop.json'), JSON.stringify({
      ...workshop, date: '2024-02-15', startTime: '13:00', endTime: '14:00', archived: false, names: 0, attended: 0,
    }));
    writeFileSync(join(folder, 'register.json'), JSON.stringify({ participants: [], conflicts: [] }));
  }
  writeFileSync(join(profile, 'app-state.json'), JSON.stringify({ version: 1, setupDone: true }));
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    format: 'bridle-settings', version: 2, app: 'attendwell',
    settings: { 'general.openLastWorkshop': false, 'updates.checkForNewVersions': false }, keys: {}, changes: [],
  }));
  const app = await electron.launch({
    args: ['-r', traceScript, root, '--use-mock-keychain'], cwd: root,
    env: {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
      ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: profile, ATTENDWELL_REGISTERS: registers,
    },
  });
  t.after(() => app.close());
  const page = await app.firstWindow({ timeout: 6000 });
  page.setDefaultTimeout(6000);
  assert.deepEqual(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => window.isVisible())), [false]);
  const library = page.getByRole('listbox', { name: 'Workshops list' });
  await library.getByRole('option').filter({ hasText: lanterns.title }).waitFor();
  return { app, page, library };
}

async function openSwitcher(page) {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+K' : 'Control+Shift+K');
  const dialog = page.getByRole('dialog', { name: 'Go to workshop' });
  await dialog.waitFor();
  const input = dialog.getByRole('textbox', { name: 'Search workshops' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search workshops');
  return { dialog, input };
}

async function tabTo(page, target, steps) {
  for (let i = 0; i < steps; i++) await page.keyboard.press('Tab');
  assert.ok(await target.evaluate((button) => button === document.activeElement), 'Tab must reach the intended button');
}

async function calls(app, page) {
  // Wait for earlier renderer invokes, including native click dispatch, to reach the main process.
  await page.evaluate(() => window.attendwell.sessionView());
  return app.evaluate(() => globalThis.workshopSwitches);
}

test('Tab then Enter opens the focused workshop once', async (t) => {
  const { app, page } = await launch(t);
  const { dialog } = await openSwitcher(page);
  const highlighted = dialog.getByRole('option', { selected: true });
  assert.match(await highlighted.textContent(), /Paper Kites/);
  await tabTo(page, dialog.getByRole('option', { name: /^Paper Lanterns/ }), 2);
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await calls(app, page)).opened, [lanterns.id], 'Enter must request the tab-focused workshop exactly once');
  await page.locator('.toolbar .wt b').filter({ hasText: lanterns.title }).waitFor();
});

test('Tab then Enter activates Show all workshops once', async (t) => {
  const { app, page, library } = await launch(t);
  const first = await openSwitcher(page);
  await first.dialog.getByRole('option', { name: /^Paper Lanterns/ }).click();
  await page.locator('.toolbar .wt b').filter({ hasText: lanterns.title }).waitFor();
  assert.deepEqual((await calls(app, page)).opened, [lanterns.id], 'Click must open the chosen workshop exactly once');

  const { dialog } = await openSwitcher(page);
  await tabTo(page, dialog.getByRole('option', { name: /^Show all workshops\b/ }), 3);
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await calls(app, page), { opened: [lanterns.id], leaves: 1 },
    'Enter on Show all workshops must leave the register once');
  await library.waitFor();
});

test('Search arrows select the workshop opened by Enter', async (t) => {
  const { app, page } = await launch(t);
  const { dialog, input } = await openSwitcher(page);
  const highlighted = dialog.getByRole('option', { selected: true });
  await page.keyboard.press('ArrowDown');
  assert.match(await highlighted.textContent(), /Paper Lanterns/);
  await page.keyboard.press('ArrowUp');
  assert.match(await highlighted.textContent(), /Paper Kites/);
  await page.keyboard.press('ArrowDown');
  assert.ok(await input.evaluate((field) => field === document.activeElement));
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await calls(app, page)).opened, [lanterns.id], 'Enter in search must request the highlighted workshop once');
  await page.locator('.toolbar .wt b').filter({ hasText: lanterns.title }).waitFor();
});

test('Narrowing the search makes Enter open the remaining workshop', async (t) => {
  const { app, page } = await launch(t);
  const { dialog, input } = await openSwitcher(page);
  const highlighted = dialog.getByRole('option', { selected: true });
  await page.keyboard.press('ArrowDown');
  assert.match(await highlighted.textContent(), /Paper Lanterns/);
  await input.fill('Kites');
  assert.match(await highlighted.textContent(), /Paper Kites/);
  assert.equal(await dialog.getByRole('option', { name: /^Paper Lanterns/ }).count(), 0);
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual((await calls(app, page)).opened, [kites.id]);
  await page.locator('.toolbar .wt b').filter({ hasText: kites.title }).waitFor();
});

test('Show all workshops works by keyboard with no matching workshops', async (t) => {
  const { app, page, library } = await launch(t);
  const first = await openSwitcher(page);
  await first.dialog.getByRole('option', { name: /^Paper Lanterns/ }).click();
  await page.locator('.toolbar .wt b').filter({ hasText: lanterns.title }).waitFor();

  const { dialog, input } = await openSwitcher(page);
  await input.fill('No fictional workshop matches');
  assert.equal(await dialog.getByRole('option').count(), 2, 'Only the two Go to actions should remain');
  const showAll = dialog.getByRole('option', { name: /^Show all workshops\b/ });
  await tabTo(page, showAll, 1);
  await page.keyboard.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await calls(app, page), { opened: [lanterns.id], leaves: 1 });
  await library.waitFor();
});

test('Escape from a focused result closes the switcher without opening a register', async (t) => {
  const { app, page, library } = await launch(t);
  const { dialog } = await openSwitcher(page);
  await tabTo(page, dialog.getByRole('option', { name: /^Paper Lanterns/ }), 2);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await calls(app, page), { opened: [], leaves: 0 });
  await library.waitFor();
});
