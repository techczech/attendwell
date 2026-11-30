import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

// Run against the built development app. All inputs and browser data belong to this fixture.
const root = resolve(import.meta.dirname, '..');
const scratch = process.argv[2];
assert.ok(scratch, 'Pass a private scratch directory');
const run = mkdtempSync(join(resolve(scratch), 'print-'));
const home = join(run, 'home');
const registers = join(run, 'registers');
mkdirSync(home);

const workshop = { id: 'fictional-print', title: 'Fictional Paper Lab', date: '2024-02-15', startTime: '10:00', endTime: '11:00' };
const person = (id, name, props = {}) => ({
  id, name, email: `${id}@example.invalid`, booking: 'confirmed', admitted: false,
  present: false, version: 1, updatedAt: null, ...props,
});
const people = [
  person('cancelled', 'Cancel Cloud', { booking: 'cancelled' }),
  person('manual-walkin', 'Walkin Cloud', { email: '', present: true, updatedAt: '2024-02-15T10:12:00Z' }),
  person('held', 'Held Moon'),
  person('pending', 'Pending Cloud'),
];
const conflicts = [{ participantId: 'held', name: 'Held Moon', reason: 'changed', queuedAt: null, receivedAt: null, count: 1 }];

function seed(w, participants, conflicts = []) {
  const folder = join(registers, w.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'workshop.json'), JSON.stringify({
    ...w, archived: false, names: participants.length, attended: participants.filter((p) => p.present).length,
  }));
  writeFileSync(join(folder, 'register.json'), JSON.stringify({ participants, conflicts }));
}
seed(workshop, people, conflicts);

const app = await electron.launch({
  args: [root, '--use-mock-keychain'], cwd: root,
  env: {
    ...process.env, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
    ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: join(run, 'profile'), ATTENDWELL_REGISTERS: registers,
  },
});

try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  await page.getByText('Set up AttendWell', { exact: true }).click();
  await page.getByText('Continue', { exact: true }).click();
  await page.locator('#wf-title').fill('Fictional Setup Workshop');
  await page.getByRole('button', { name: 'Create workshop' }).click();
  await page.getByRole('button', { name: 'Start check-in' }).waitFor();
  await page.keyboard.press('Meta+Shift+K');
  await page.getByRole('dialog', { name: 'Go to workshop' }).getByText(workshop.title, { exact: true }).click();

  const screen = page.getByRole('region', { name: 'Register', exact: true });
  const print = page.locator('.register-print');
  const assertRows = async (expected) => {
    await page.waitForFunction((length) => document.querySelectorAll('.register-print tbody tr').length === length, expected.length);
    const shown = await screen.locator('.rrow').evaluateAll((rows) => rows.map((r) => [
      r.querySelector('.rname b').textContent, r.querySelector('.rchip').textContent,
    ]));
    const projected = await print.locator('tbody tr').evaluateAll((rows) => rows.map((r) => [
      r.querySelector('strong').textContent, r.cells[1].textContent,
    ]));
    assert.deepEqual(shown, expected);
    assert.deepEqual(projected, shown);
    assert.doesNotMatch(await print.textContent(), /@example\.invalid/);
  };
  await assertRows([['Held Moon', 'Held for review'], ['Walkin Cloud', 'Walk-in'], ['Cancel Cloud', 'Cancelled'], ['Pending Cloud', 'Not yet']]);
  assert.equal(await print.locator('h1').textContent(), workshop.title);
  assert.match(await print.textContent(), /Thursday,? 15 February 2024 · 10:00–11:00/);
  assert.ok(await print.isHidden(), 'print surface stays hidden on screen');

  await screen.getByRole('button', { name: 'Here', exact: true }).click();
  await assertRows([['Walkin Cloud', 'Walk-in']]);
  await screen.getByRole('button', { name: 'All', exact: true }).click();
  await page.keyboard.press('Meta+f');
  const search = page.getByRole('textbox', { name: /search people/i });
  await search.fill('cloud');
  await assertRows([['Walkin Cloud', 'Walk-in'], ['Cancel Cloud', 'Cancelled'], ['Pending Cloud', 'Not yet']]);
  await screen.getByRole('button', { name: 'Newest arrivals first' }).click();
  await screen.getByRole('menuitemradio', { name: 'Name A–Z' }).click();
  await assertRows([['Cancel Cloud', 'Cancelled'], ['Pending Cloud', 'Not yet'], ['Walkin Cloud', 'Walk-in']]);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())), false);
  console.log('PASS print projection follows the past register’s search, tab, sort and statuses');
  console.log(run);
} finally {
  await app.close();
}
