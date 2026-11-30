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
const secondWorkshop = { ...workshop, id: 'fictional-second', title: 'Fictional Ink Lab' };
const secondPerson = person('second', 'Different Workshop');
seed(secondWorkshop, [secondPerson]);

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
  const chooseWorkshop = async (title) => {
    await page.keyboard.press('Meta+Shift+K');
    await page.getByRole('dialog', { name: 'Go to workshop' }).getByText(title, { exact: true }).click();
  };
  // Install the destination before dispatching any print command. It never reaches the OS.
  await page.evaluate(() => {
    window.printCalls = [];
    window.print = () => {
      window.printCalls.push(document.querySelector('.register-print')?.textContent);
    };
  });
  const nativePrint = (click = false) => app.evaluate(({ Menu, BrowserWindow }, click) => {
    const item = Menu.getApplicationMenu().items.find((m) => m.label === 'Session')
      ?.submenu.items.find((entry) => entry.label === 'Print the register…');
    if (click && item?.enabled) item.click(item, BrowserWindow.getAllWindows()[0], {});
    return item ? { enabled: item.enabled, accelerator: item.accelerator } : null;
  }, click);
  const expectNativeAvailability = (enabled) => app.evaluate(async ({ Menu }, enabled) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const item = Menu.getApplicationMenu().items.find((m) => m.label === 'Session')
        ?.submenu.items.find((entry) => entry.label === 'Print the register…');
      if (item?.enabled === enabled) return;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`Session print menu did not become enabled=${enabled}`);
  }, enabled);
  const openPrintPalette = async () => {
    await page.keyboard.press('Meta+Shift+P');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await palette.getByRole('textbox').fill('Print the register');
    return palette.getByRole('option', { name: /Print the register/ });
  };
  const printButton = page.getByRole('button', { name: 'Print', exact: true });
  const notice = page.locator('.statusbar .notice');
  assert.equal(await printButton.isDisabled(), true);
  assert.equal(await printButton.getAttribute('title'), 'The register has no people yet.');
  assert.deepEqual(await nativePrint(), { enabled: false, accelerator: 'Cmd+Alt+P' });
  assert.equal(await (await openPrintPalette()).getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Escape');
  await chooseWorkshop(workshop.title);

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

  const calls = () => page.evaluate(() => window.printCalls);
  const waitForCalls = (n) => page.waitForFunction((count) => window.printCalls.length === count, n);
  const prior = await print.textContent();
  const printCommand = await openPrintPalette();
  assert.equal(await printCommand.getAttribute('aria-disabled'), 'false');
  await printCommand.click();
  await waitForCalls(1);

  // Print is rebindable and the displaced shortcut respects typing focus.
  await search.focus();
  await page.keyboard.press('Meta+Alt+p');
  assert.deepEqual(await calls(), [prior]);
  await search.blur();
  await page.keyboard.press('Meta+p');
  assert.deepEqual(await calls(), [prior]);
  await page.keyboard.press('Meta+Alt+p');
  await waitForCalls(2);
  assert.deepEqual(await nativePrint(true), { enabled: true, accelerator: 'Cmd+Alt+P' });
  await waitForCalls(3);
  await printButton.click();
  await waitForCalls(4);
  assert.deepEqual(await calls(), [prior, prior, prior, prior]);

  await search.fill('Nobody In This Fixture');
  await assertRows([]);
  assert.equal(await printButton.isDisabled(), true);
  assert.equal(await printButton.getAttribute('title'), 'Nobody matches this filter or search.');
  await expectNativeAvailability(false);
  assert.equal(await (await openPrintPalette()).getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Escape');
  await search.blur();
  await page.keyboard.press('Meta+Alt+p');
  await notice.filter({ hasText: /^Print the register…: Nobody matches this filter or search\.$/ }).waitFor();
  assert.equal((await calls()).length, 4);
  await search.fill('cloud');
  await assertRows([['Cancel Cloud', 'Cancelled'], ['Pending Cloud', 'Not yet'], ['Walkin Cloud', 'Walk-in']]);
  await expectNativeAvailability(true);

  // Hold a switch before the main process changes its session. The visible old register is still behind the picker.
  await app.evaluate(({ ipcMain }, targetId) => {
    const channel = 'attendwell:open-workshop';
    const handle = ipcMain._invokeHandlers.get(channel);
    let started;
    globalThis.printSwitchStarted = new Promise((resolve) => { started = resolve; });
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (...args) => {
      if (args[1] === targetId) await new Promise((release) => { globalThis.finishPrintSwitch = release; started(); });
      return handle(...args);
    });
  }, secondWorkshop.id);
  await chooseWorkshop(secondWorkshop.title);
  await app.evaluate(() => globalThis.printSwitchStarted);
  const opening = notice.filter({ hasText: /^The register is still opening\.$/ });
  await search.blur();
  await page.keyboard.press('Meta+Alt+p');
  await opening.waitFor();
  assert.equal((await calls()).length, 4, 'The shortcut cannot print the old workshop while a switch is pending');
  await opening.waitFor({ state: 'hidden' });
  await printButton.click();
  await opening.waitFor();
  assert.equal((await calls()).length, 4, 'The button cannot print the old workshop while a switch is pending');
  await app.evaluate(() => globalThis.finishPrintSwitch());

  await screen.getByText(secondPerson.name, { exact: true }).waitFor();
  await assertRows([[secondPerson.name, 'Not yet']]);
  await expectNativeAvailability(true);
  assert.deepEqual(await nativePrint(true), { enabled: true, accelerator: 'Cmd+Alt+P' });
  await waitForCalls(5);
  const second = (await calls()).at(-1);
  assert.match(second, /Fictional Ink Lab.*Different Workshop/s);
  assert.doesNotMatch(second, /Fictional Paper Lab|Cancel Cloud|Walkin Cloud|Pending Cloud|Held Moon/);
  const rebound = await page.evaluate(() => window.attendwell.rebind('register.print', '⌘⌥⇧P'));
  assert.equal(rebound.ok, true, 'the print shortcut can be rebound');
  console.log('PASS Session menu, palette, Print button and Cmd-Option-P dispatch the viewed register; empty views and pending switches cannot print');
  console.log(run);
} finally {
  await app.close();
}
