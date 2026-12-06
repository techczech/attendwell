// Run against the built app with a private scratch directory from agent-run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
assert.ok(process.argv[2], 'Pass a private scratch directory');
const scratch = resolve(process.argv[2]);
const names = 'River Example, river@example.org\nMorgan Example';
const refusal = 'The fictional register could not be read.';
const rejectedPreview = 'The preview could not be loaded. Try again.';

async function launchPaste(t) {
  const dir = mkdtempSync(join(scratch, 'aw-paste-'));
  const home = join(dir, 'home');
  const profile = join(dir, 'profile');
  const registers = join(dir, 'registers');
  for (const folder of [home, profile, registers]) mkdirSync(folder);
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    format: 'bridle-settings', version: 2, app: 'attendwell',
    settings: { 'updates.checkForNewVersions': false }, keys: {}, changes: [],
  }));
  const app = await electron.launch({
    args: [root, '--use-mock-keychain'], cwd: root, timeout: 15_000,
    env: {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
      ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: profile, ATTENDWELL_REGISTERS: registers,
    },
  });
  t.after(() => app.close());
  const page = await app.firstWindow({ timeout: 6000 });
  page.setDefaultTimeout(6000);
  await page.getByText('Set up AttendWell', { exact: true }).click();
  await page.getByText('Continue', { exact: true }).click();
  await page.locator('#wf-title').fill('Fictional paste retry workshop');
  await page.locator('#wf-start').fill('00:01');
  await page.locator('#wf-end').fill('23:00');
  await page.getByRole('button', { name: 'Create workshop' }).click();
  await page.getByRole('button', { name: 'Start check-in' }).waitFor();

  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    if (BrowserWindow.getAllWindows().some((window) => window.isVisible())) throw new Error('Test window must be hidden');
    const channel = 'attendwell:session-action';
    const handle = ipcMain._invokeHandlers.get(channel);
    if (!handle) throw new Error('Missing session action handler');
    const previews = [];
    const adds = [];
    globalThis.pasteFixture = { previews, adds };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, action) => {
      if (action.kind === 'names-add') adds.push(action.token);
      if (action.kind !== 'names-paste' || !action.text) return handle(event, action);
      // Keep the real planner and tokens, with controlled delivery to the renderer.
      const answer = await handle(event, action);
      return new Promise((resolve, reject) => previews.push({ text: action.text, answer, resolve, reject }));
    });
  });

  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const sheet = page.getByRole('dialog', { name: 'Paste names' });
  const input = sheet.locator('#names-text');
  const add = sheet.locator('button.primary');
  const retry = sheet.getByRole('button', { name: 'Retry preview', exact: true });
  const open = async () => {
    await page.getByRole('button', { name: 'Paste names…', exact: true }).click();
    await sheet.waitFor();
  };
  await open();
  return { app, page, sheet, input, add, retry, open, errors };
}

async function waitForPreview(app, index, text) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const received = await app.evaluate((_electron, i) => globalThis.pasteFixture.previews[i]?.text, index);
    if (received !== undefined) {
      assert.equal(received, text);
      return;
    }
    await delay(25);
  }
  assert.fail(`Did not receive paste preview ${index + 1}`);
}

async function answerPreview({ app, page }, index, outcome = 'success') {
  await app.evaluate(async (_electron, { index, outcome, refusal }) => {
    const { answer, resolve, reject } = globalThis.pasteFixture.previews[index];
    if (outcome === 'rejection') reject(new Error('Fictional preview IPC rejection'));
    else resolve(outcome === 'refusal' ? { ok: false, error: refusal } : answer);
    await new Promise(setImmediate);
  }, { index, outcome, refusal });
  // Cross the same bridge and let the renderer commit the preceding answer.
  await page.evaluate(async () => {
    await window.attendwell.sessionView();
    await new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready)));
  });
}

for (const [outcome, message] of [['refusal', refusal], ['rejection', rejectedPreview]]) {
  test(`a paste preview ${outcome} keeps the text and offers Retry preview without adding`, async (t) => {
    const ui = await launchPaste(t);
    const { app, sheet, input, add, retry, errors } = ui;
    await input.fill(names);
    await waitForPreview(app, 0, names);
    await answerPreview(ui, 0, outcome);

    const alerts = await sheet.getByRole('alert').allTextContents();
    const canRetry = await retry.isVisible();
    const addDisabled = await add.isDisabled();
    // Even a direct button click should issue no Add while the preview is refused.
    await add.evaluate((button) => button.click());
    const adds = await app.evaluate(() => globalThis.pasteFixture.adds);
    t.diagnostic(JSON.stringify({ alerts, canRetry, addDisabled, adds, errors }));
    assert.equal(await input.inputValue(), names);
    assert.equal(addDisabled, true);
    assert.deepEqual(adds, []);
    assert.ok(alerts.includes(message), 'The failure should be visible in the sheet');
    assert.equal(canRetry, true, 'Retry preview should be available without editing the text');
    assert.equal(await retry.isEnabled(), true);
    assert.deepEqual(errors, [], 'The renderer must handle the rejection');
  });
}
