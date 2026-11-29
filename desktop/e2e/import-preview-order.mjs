// Hidden Electron, invented CSV, real import service and preload over the fake organiser register.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
const scratch = process.env.ATTENDWELL_PREVIEW_TEST_ROOT;
if (!scratch) throw new Error('Set ATTENDWELL_PREVIEW_TEST_ROOT to a private scratch directory.');
const userData = mkdtempSync(join(scratch, 'aw-map-'));
const home = join(userData, 'home');
mkdirSync(home);
const csv = join(userData, 'invented.csv');
writeFileSync(csv, 'Name,Other name,Email,Other email\r\nRiver Example,Morgan Example,river@example.org,morgan@example.org\r\n');
const app = await electron.launch({
  args: [root, '--use-mock-keychain'], cwd: root,
  env: {
    ...process.env, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
    ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: userData,
    ATTENDWELL_REGISTERS: join(userData, 'registers'), ATTENDWELL_TEST_NAMES_FILE: csv,
  },
});
try {
  const page = await app.firstWindow({ timeout: 15_000 });
  page.setDefaultTimeout(5000);
  await page.getByText('Set up AttendWell', { exact: true }).click();
  await page.getByText('Continue', { exact: true }).click();
  await page.locator('#wf-title').fill('Invented column mapping workshop');
  await page.locator('#wf-start').fill('00:01');
  await page.locator('#wf-end').fill('23:00');
  await page.getByRole('button', { name: 'Create workshop' }).click();
  await page.getByRole('button', { name: 'Start check-in' }).waitFor();
  const workshopId = await page.evaluate(async () => (await window.attendwell.sessionView()).workshopId);
  assert.ok(workshopId);
  await page.keyboard.press('Meta+Shift+I');

  const sheet = page.getByRole('dialog', { name: 'Import names' });
  const add = sheet.locator('button.primary');
  const nameColumn = sheet.locator('#map-name');
  const emailColumn = sheet.locator('#map-email');
  const preview = sheet.getByRole('table', { name: 'Rows' });
  await preview.getByText('river@example.org', { exact: true }).waitFor();

  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    if (BrowserWindow.getAllWindows().some((window) => window.isVisible())) throw new Error('Test window must be hidden');
    const channel = 'attendwell:session-action';
    // Wrap the registered handler to control delivery order while retaining real preview planning and Add.
    const handle = ipcMain._invokeHandlers.get(channel);
    if (!handle) throw new Error('Missing session action handler');
    globalThis.mappingRace = { previews: [], added: [] };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, action) => {
      if (action.kind === 'names-add') globalThis.mappingRace.added.push(action.token);
      const answer = await handle(event, action);
      if (action.kind !== 'names-map') return answer;
      return new Promise((release) => globalThis.mappingRace.previews.push({ answer, release }));
    });
  });
  const awaitReplies = async (count) => {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await app.evaluate(() => globalThis.mappingRace.previews.length) === count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Expected ${count} staged previews`);
  };
  const release = async (index, fail = false) => {
    await app.evaluate((_electron, { index, fail }) => {
      const { answer, release } = globalThis.mappingRace.previews[index];
      release(fail ? { ok: false, error: 'Synthetic late preview failure' } : answer);
    }, { index, fail });
    // Round-trip through the same renderer and main process before observing the rendered state.
    await page.evaluate(async () => { await window.attendwell.sessionView(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  const mapping = async (name, email) => {
    await nameColumn.selectOption(String(name));
    await emailColumn.selectOption(String(email));
  };
  const assertPreview = async (name, email, nameIndex, emailIndex) => {
    await preview.getByText(email, { exact: true }).waitFor();
    assert.equal(await preview.getByText(name, { exact: true }).count(), 1);
    assert.equal(await nameColumn.inputValue(), String(nameIndex));
    assert.equal(await emailColumn.inputValue(), String(emailIndex));
    assert.equal(await add.isEnabled(), true);
  };

  await mapping(1, 3);
  await awaitReplies(2);
  await release(0);
  assert.equal(await add.isDisabled(), true, 'An older success must not unlock Add while the latest preview is pending');
  await release(1);
  await assertPreview('Morgan Example', 'morgan@example.org', 1, 3);

  await mapping(0, 2);
  await awaitReplies(4);
  await release(3);
  await assertPreview('River Example', 'river@example.org', 0, 2);
  await release(2);
  await assertPreview('River Example', 'river@example.org', 0, 2);

  await mapping(1, 3);
  await awaitReplies(6);
  await release(5);
  await assertPreview('Morgan Example', 'morgan@example.org', 1, 3);
  await release(4, true);
  assert.equal(await sheet.getByText('Synthetic late preview failure').count(), 0);
  await assertPreview('Morgan Example', 'morgan@example.org', 1, 3);
  await add.click();
  await sheet.waitFor({ state: 'detached' });
  const observed = await app.evaluate((_electron, id) => {
    const { previews, added } = globalThis.mappingRace;
    const fake = globalThis.__attendwellFake;
    return {
      added, token: previews[5].answer.value.token,
      rows: fake.register(id).people.map((person) => [person.name, person.email]),
    };
  }, workshopId);
  assert.ok(observed.token);
  assert.deepEqual(observed.added, [observed.token]);
  assert.deepEqual(observed.rows, [['Morgan Example', 'morgan@example.org']]);
  console.log('PASS import preview order');
} finally {
  await app.close();
}
