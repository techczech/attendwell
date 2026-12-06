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
const previewDelay = 200;

async function launchPaste(t, { controlledClock = false } = {}) {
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
    const calls = [];
    globalThis.pasteFixture = { previews, adds, calls };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, action) => {
      if (action.kind === 'names-add') adds.push(action.token);
      if (action.kind === 'names-paste') calls.push({ kind: action.kind, text: action.text });
      if (action.kind === 'names-close') calls.push({ kind: action.kind });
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
  if (controlledClock) {
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 60_000);
  }
  const open = async () => {
    const button = page.getByRole('button', { name: 'Paste names…', exact: true });
    if (controlledClock) await button.evaluate((element) => element.click());
    else await button.click();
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

async function deliverPreview(app, index, outcome) {
  await app.evaluate(async (_electron, { index, outcome, refusal }) => {
    const { answer, resolve, reject } = globalThis.pasteFixture.previews[index];
    if (outcome === 'rejection') reject(new Error('Fictional preview IPC rejection'));
    else resolve(outcome === 'refusal' ? { ok: false, error: refusal } : answer);
    await new Promise(setImmediate);
  }, { index, outcome, refusal });
}

async function answerPreview({ app, page }, index, outcome = 'success') {
  await deliverPreview(app, index, outcome);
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

const pendingPreview = (sheet) => sheet.getByRole('status').filter({ hasText: 'Updating preview…' });
const addCalls = (app) => app.evaluate(() => globalThis.pasteFixture.adds);
const pasteCall = (text) => ({ kind: 'names-paste', text });
const closeCall = { kind: 'names-close' };

async function pasteCalls({ app, page }) {
  // An IPC round trip from the same renderer drains calls sent before the read.
  await page.evaluate(() => window.attendwell.sessionView());
  return app.evaluate(() => globalThis.pasteFixture.calls);
}

async function runMenu(app, menu, label) {
  await app.evaluate(({ Menu, BrowserWindow }, { menu, label }) => {
    const item = Menu.getApplicationMenu().items.find((entry) => entry.label === menu)
      ?.submenu.items.find((entry) => entry.label === label);
    if (!item?.enabled) throw new Error(`${menu} → ${label} must be available`);
    item.click(item, BrowserWindow.getAllWindows()[0], {});
  }, { menu, label });
}

const exits = [
  {
    name: 'Cancel',
    sendsClose: true,
    leave: ({ sheet }) => sheet.getByRole('button', { name: 'Cancel', exact: true }).evaluate((button) => button.click()),
  },
  {
    name: 'Replacing the overlay with Command palette',
    sendsClose: false,
    leave: async ({ app, page }) => {
      await runMenu(app, 'View', 'Command palette');
      await page.getByRole('dialog', { name: 'Command palette', exact: true }).waitFor();
    },
  },
];

for (const { name, sendsClose, leave } of exits) {
  test(`${name} drops the queued paste preview and reopens without the old Add token`, async (t) => {
    const ui = await launchPaste(t, { controlledClock: true });
    const { app, page, sheet, input, add, errors } = ui;
    const emptyPreview = sheet.getByText('Paste a list to see who will be added.');
    await page.clock.runFor(1);
    await emptyPreview.waitFor();
    assert.deepEqual(await pasteCalls(ui), [pasteCall('')]);

    // Establish an Add token before queuing a different preview.
    await input.fill(names);
    await page.clock.runFor(previewDelay);
    await waitForPreview(app, 0, names);
    await deliverPreview(app, 0, 'success');
    await sheet.getByRole('button', { name: 'Add 2 people' }).waitFor();
    assert.equal(await add.isEnabled(), true);

    const retired = 'Retired Example';
    await input.fill(retired);
    assert.equal(await input.inputValue(), retired);
    assert.equal(await pendingPreview(sheet).isVisible(), true);
    assert.equal(await add.isDisabled(), true);
    await page.clock.runFor(previewDelay - 1);
    const beforeExit = [pasteCall(''), pasteCall(names)];
    assert.deepEqual(await pasteCalls(ui), beforeExit, 'The typed preview must still be queued');

    await leave(ui);
    await sheet.waitFor({ state: 'detached' });
    const atExit = await pasteCalls(ui);
    if (sendsClose) {
      assert.deepEqual(atExit, [...beforeExit, closeCall], 'Main must receive names-close before advancing the clock');
    } else {
      assert.deepEqual(atExit.filter(({ kind }) => kind === 'names-paste'), beforeExit);
    }

    await page.clock.runFor(previewDelay);
    assert.deepEqual(await pasteCalls(ui), atExit, 'The retired preview must never reach main after the sheet exits');

    await runMenu(app, 'File', 'Paste a name list…');
    await sheet.waitFor();
    await page.clock.runFor(1);
    await emptyPreview.waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await add.isDisabled(), true);
    await add.evaluate((button) => button.click());
    assert.deepEqual(await addCalls(app), []);
    assert.deepEqual(await pasteCalls(ui), [...atExit, pasteCall('')]);

    const fresh = 'Taylor Example';
    await input.fill(fresh);
    assert.equal(await pendingPreview(sheet).isVisible(), true);
    assert.equal(await add.isDisabled(), true);
    await add.evaluate((button) => button.click());
    assert.deepEqual(await addCalls(app), []);
    const beforeFreshPreview = [...atExit, pasteCall('')];
    await page.clock.runFor(previewDelay - 1);
    assert.deepEqual(await pasteCalls(ui), beforeFreshPreview, 'The fresh preview is still queued at 199 ms');
    await page.clock.runFor(1);
    await waitForPreview(app, 1, fresh);
    await deliverPreview(app, 1, 'success');
    await sheet.getByRole('button', { name: 'Add 1 person' }).waitFor();
    assert.equal(await add.isEnabled(), true);
    assert.deepEqual(await pasteCalls(ui), [...beforeFreshPreview, pasteCall(fresh)], 'The clock and bridge observe a mounted preview at 200 ms');

    const [oldToken, freshToken] = await app.evaluate(() => globalThis.pasteFixture.previews.map(({ answer }) => answer.value.token));
    assert.ok(oldToken);
    assert.ok(freshToken);
    assert.notEqual(freshToken, oldToken);
    await add.evaluate((button) => button.click());
    await sheet.waitFor({ state: 'detached' });
    assert.deepEqual(await addCalls(app), [freshToken]);
    assert.deepEqual(errors, []);
  });
}

test('editing while Retry preview is pending retires the older success', async (t) => {
  const ui = await launchPaste(t);
  const { app, sheet, input, add, retry, errors } = ui;
  await input.fill(names);
  await waitForPreview(app, 0, names);
  await answerPreview(ui, 0, 'refusal');
  await retry.click();
  await waitForPreview(app, 1, names);

  const edited = `${names}\nTaylor Example`;
  await input.fill(edited);
  await waitForPreview(app, 2, edited);
  await answerPreview(ui, 1);
  assert.equal(await input.inputValue(), edited);
  assert.equal(await pendingPreview(sheet).isVisible(), true, 'The earlier success must leave the current attempt pending');
  assert.equal(await add.isDisabled(), true);
  assert.equal(await sheet.getByRole('alert').count(), 0);
  assert.deepEqual(await addCalls(app), []);

  await answerPreview(ui, 2);
  assert.equal(await add.textContent(), 'Add 3 people');
  assert.equal(await add.isEnabled(), true);
  assert.deepEqual(errors, []);
});

test('closing Paste names while Retry preview is pending retires the old rejection', async (t) => {
  const ui = await launchPaste(t);
  const { app, sheet, input, add, retry, errors, open } = ui;
  await input.fill(names);
  await waitForPreview(app, 0, names);
  await answerPreview(ui, 0, 'refusal');
  await retry.click();
  await waitForPreview(app, 1, names);
  await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
  await sheet.waitFor({ state: 'detached' });

  await open();
  assert.equal(await input.inputValue(), '');
  const replacement = 'Taylor Example';
  await input.fill(replacement);
  await waitForPreview(app, 2, replacement);
  await answerPreview(ui, 1, 'rejection');
  assert.equal(await pendingPreview(sheet).isVisible(), true);
  assert.equal(await sheet.getByRole('alert').count(), 0);
  assert.equal(await add.isDisabled(), true);
  assert.deepEqual(await addCalls(app), []);

  await answerPreview(ui, 2);
  assert.equal(await add.textContent(), 'Add 1 person');
  assert.equal(await add.isEnabled(), true);
  assert.deepEqual(errors, []);
});

test('a valid same-text retry adds only its current preview and keeps no-change and duplicate states', async (t) => {
  const ui = await launchPaste(t);
  const { app, page, sheet, input, add, retry, errors } = ui;
  const workshopId = await page.evaluate(async () => (await window.attendwell.sessionView()).workshopId);
  assert.ok(workshopId);
  await sheet.getByText('Paste a list to see who will be added.').waitFor();
  assert.equal(await add.isDisabled(), true);

  const withDuplicate = `${names}\nRiver Example, river@example.org`;
  await input.fill(withDuplicate);
  await waitForPreview(app, 0, withDuplicate);
  await answerPreview(ui, 0);
  assert.equal(await add.isEnabled(), true);

  const alternate = 'Earlier Example';
  await input.fill(alternate);
  await waitForPreview(app, 1, alternate);
  await input.fill(withDuplicate);
  assert.equal(await add.isDisabled(), true, 'Returning to a previously previewed text must withdraw its old token');
  await waitForPreview(app, 2, withDuplicate);
  await answerPreview(ui, 1);
  assert.equal(await add.isDisabled(), true);
  await answerPreview(ui, 2, 'refusal');
  assert.equal(await add.isDisabled(), true);
  await retry.click();
  await waitForPreview(app, 3, withDuplicate);
  assert.equal(await input.inputValue(), withDuplicate);
  assert.equal(await pendingPreview(sheet).isVisible(), true);
  assert.equal(await sheet.getByRole('alert').count(), 0);
  assert.equal(await retry.isVisible(), false);
  assert.equal(await add.isDisabled(), true);
  await add.evaluate((button) => button.click());
  assert.deepEqual(await addCalls(app), []);

  await answerPreview(ui, 3, 'rejection');
  await sheet.getByText(rejectedPreview, { exact: true }).waitFor();
  assert.equal(await add.isDisabled(), true);
  assert.deepEqual(await addCalls(app), []);

  await retry.click();
  await waitForPreview(app, 4, withDuplicate);
  assert.equal(await add.isDisabled(), true);
  await answerPreview(ui, 4);
  assert.equal(await pendingPreview(sheet).isVisible(), false);
  await sheet.getByText('duplicate merged: River Example (same email)', { exact: true }).waitFor();
  assert.equal(await add.textContent(), 'Add 2 people');
  await add.click();
  await sheet.waitFor({ state: 'detached' });

  const actual = await app.evaluate((_electron, id) => {
    const { previews, adds } = globalThis.pasteFixture;
    const fake = globalThis.__attendwellFake;
    return {
      adds,
      alternateToken: previews[1].answer.value.token,
      retryToken: previews[4].answer.value.token,
      people: fake.register(id).people.map(({ name }) => name).sort(),
    };
  }, workshopId);
  assert.equal(await page.evaluate(async () => (await window.attendwell.sessionView()).workshopId), workshopId);
  assert.ok(actual.retryToken);
  assert.notEqual(actual.retryToken, actual.alternateToken);
  assert.deepEqual(actual.adds, [actual.retryToken]);
  assert.deepEqual(actual.people, ['Morgan Example', 'River Example']);

  await page.getByRole('option').filter({ hasText: 'River Example' }).waitFor();
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const paste = Menu.getApplicationMenu().items.find((menu) => menu.label === 'File')
      ?.submenu.items.find((item) => item.label === 'Paste a name list…');
    if (!paste?.enabled) throw new Error('Paste a name list must be available after adding names');
    paste.click(paste, BrowserWindow.getAllWindows()[0], {});
  });
  await sheet.waitFor();
  await input.fill(withDuplicate);
  await waitForPreview(app, 5, withDuplicate);
  await answerPreview(ui, 5);
  await sheet.getByText('This list was already added. Adding it again changes nothing.', { exact: true }).waitFor();
  assert.equal(await add.isDisabled(), true);
  assert.equal(await retry.isVisible(), false);
  await add.evaluate((button) => button.click());
  assert.deepEqual(await addCalls(app), [actual.retryToken]);
  assert.deepEqual(errors, []);
});
