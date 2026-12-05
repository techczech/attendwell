import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron, chromium } from 'playwright-core';

// Run against the built development app. All inputs and browser data belong to this fixture.
const root = resolve(import.meta.dirname, '..');
const scratch = process.argv[2];
assert.ok(scratch, 'Pass a private scratch directory');
const printPdfs = process.argv.includes('--pdf');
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

const longWorkshop = {
  ...workshop, id: 'fictional-long', title: 'Fictional Pagination Lab', date: new Date().toLocaleDateString('sv-SE'),
};
const longPeople = Array.from({ length: 96 }, (_, i) => {
  const number = String(i + 1).padStart(3, '0');
  return person(`paper-${number}`, `Invented Paper Person ${number}`, { present: true, updatedAt: '2024-02-15T10:12:00Z' });
});
const excluded = person('excluded', 'Excluded Paper Person');
const waiting = person('waiting', 'Waiting Paper Person', { booking: 'waiting' });
const fullRoster = [...longPeople, excluded, waiting];
if (printPdfs) seed(longWorkshop, fullRoster);

const pdfOptions = { printBackground: false, margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 } };

// Serve the built web renderer and a fictional roster entirely from the headless browser's route handlers.
async function printWebRegister(path) {
  const webRoot = resolve(root, '../dist');
  const origin = 'https://attendwell-print-fixture.invalid';
  const context = await chromium.launchPersistentContext(join(run, 'web-profile'), {
    headless: true, env: { PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home },
  });
  try {
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/api/roster') {
        return route.fulfill({ json: {
          sessionId: longWorkshop.id, title: longWorkshop.title, date: longWorkshop.date, time: '10:00–11:00',
          participants: fullRoster, conflicts: [], source: null, role: 'owner',
          publicOrigin: 'https://fictional-participant.invalid', participantBasePath: '/check-in',
        } });
      }
      if (url.pathname === '/') return route.fulfill({ path: join(webRoot, 'index.html') });
      if (url.pathname.startsWith('/assets/')) return route.fulfill({ path: join(webRoot, url.pathname) });
      return route.abort();
    });
    const page = await context.newPage();
    await page.addInitScript(() => { window.print = () => { window.printedRegister = true; }; });
    await page.goto(origin);
    await page.getByRole('navigation', { name: 'Attendance filters' }).getByRole('button', { name: 'Checked in', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search name or email' }).fill('Paper');
    await page.getByRole('button', { name: 'Print', exact: true }).click();
    assert.ok(await page.evaluate(() => window.printedRegister));
    await page.pdf({
      path, format: 'Letter', printBackground: pdfOptions.printBackground,
      margin: { top: '0.4in', bottom: '0.4in', left: '0.4in', right: '0.4in' },
    });
  } finally {
    await context.close();
  }
}

const pdfText = (path) => execFileSync('pdftotext', ['-layout', path, '-'], { encoding: 'utf8' });

const launch = (profile, { args = [], seedNames = false } = {}) => electron.launch({
  args: [...args, root, '--use-mock-keychain'], cwd: root,
  env: {
    PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
    ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: profile, ATTENDWELL_REGISTERS: registers,
    ATTENDWELL_SEED_NAMES: seedNames ? '1' : '0',
  },
});

// Install this before the application entry point, so startup cannot win the race to invoke open.
function installOpenGate(holdReply) {
  const { ipcMain } = require('electron');
  const register = ipcMain.handle;
  ipcMain.handle = function (channel, handle) {
    if (channel !== 'attendwell:open-workshop') return register.call(this, channel, handle);
    ipcMain.handle = register;
    return register.call(this, channel, async (event, id) => {
      if (globalThis.printOpenGate) return handle(event, id);
      const result = holdReply ? await handle(event, id) : undefined;
      await new Promise((release) => { globalThis.printOpenGate = { id, release }; });
      return holdReply ? result : handle(event, id);
    });
  };
}

function launchWithOpenHeld(profile, { holdReply = false, seedNames = false } = {}) {
  const gateScript = join(run, holdReply ? 'hold-open-reply.cjs' : 'hold-open-request.cjs');
  writeFileSync(gateScript, `(${installOpenGate})(${holdReply});\n`);
  return launch(profile, { args: ['-r', gateScript], seedNames });
}

async function waitForOpen(app) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const id = await app.evaluate(() => globalThis.printOpenGate?.id ?? null);
    if (id !== null) return id;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Renderer did not invoke attendwell:open-workshop before the deadline');
}

const nativePrint = (app, click = false) => app.evaluate(({ Menu, BrowserWindow }, click) => {
  const item = Menu.getApplicationMenu().items.find((m) => m.label === 'Session')
    ?.submenu.items.find((entry) => entry.label === 'Print the register…');
  if (click && item?.enabled) item.click(item, BrowserWindow.getAllWindows()[0], {});
  return item ? { enabled: item.enabled, accelerator: item.accelerator } : null;
}, click);
async function expectNativeAvailability(app, enabled) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if ((await nativePrint(app))?.enabled === enabled) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Session print menu did not become enabled=${enabled}`);
}

const stubPrint = (page) => page.evaluate(() => {
  window.printCalls = [];
  window.print = () => {
    window.printCalls.push(document.querySelector('.register-print')?.textContent);
  };
});
const calls = (page) => page.evaluate(() => window.printCalls);
const waitForCalls = (page, n) => page.waitForFunction((count) => window.printCalls.length >= count, n);
const assertHidden = async (app) => {
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())), false);
};
const openPrintPalette = async (page) => {
  await page.keyboard.press('Meta+Shift+P');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('textbox').fill('Print the register');
  return palette.getByRole('option', { name: /Print the register/ });
};
const printButtonIn = (page) => page.getByRole('button', { name: 'Print', exact: true });
const noticeIn = (page) => page.locator('.statusbar .notice');

async function registerState(page, id) {
  const file = join(registers, id, 'register.json');
  const screen = page.getByRole('region', { name: 'Register', exact: true });
  return {
    register: await page.evaluate(async () => {
      const { roster, workshopId } = await window.attendwell.sessionView();
      return { workshopId, participants: roster.participants, conflicts: roster.conflicts, recent: localStorage.getItem('aw.recent') };
    }),
    bytes: readFileSync(file),
    mtime: statSync(file).mtimeMs,
    selected: await screen.locator('.rrow[aria-selected=true]').getAttribute('data-person'),
    filter: await screen.getByRole('button', { pressed: true }).textContent(),
    query: await page.getByRole('textbox', { name: /search people/i }).inputValue(),
  };
}

async function createFirstWorkshop(page, title) {
  await page.getByText('Set up AttendWell', { exact: true }).click();
  await page.getByText('Continue', { exact: true }).click();
  await page.locator('#wf-title').fill(title);
  await page.getByRole('button', { name: 'Create workshop' }).click();
}

async function checkAutomaticReopen() {
  const profile = join(run, 'reopen-profile');
  mkdirSync(profile);
  writeFileSync(join(profile, 'app-state.json'), JSON.stringify({
    version: 1, setupDone: true, lastWorkshopId: workshop.id,
  }));
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    format: 'bridle-settings', version: 2, app: 'attendwell',
    settings: { 'general.openLastWorkshop': true }, keys: {}, changes: [],
  }));
  const app = await launchWithOpenHeld(profile);
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(6000);
    await assertHidden(app);
    await stubPrint(page);
    assert.equal(await waitForOpen(app), workshop.id, 'Startup must open the saved workshop through IPC');
    assert.equal(await page.evaluate(async () => (await window.attendwell.sessionView()).workshopId), null);
    assert.equal(await page.locator('.register-print').count(), 0);
    await expectNativeAvailability(app, false);
    assert.deepEqual(await nativePrint(app), { enabled: false, accelerator: 'Cmd+Alt+P' });
    await page.keyboard.press('Meta+Alt+p');
    assert.deepEqual(await calls(page), [], 'The shortcut cannot print while automatic reopen is held');
    await noticeIn(page).filter({ hasText: /^The register is still opening\.$/ }).waitFor();
    await app.evaluate(() => globalThis.printOpenGate.release());

    await page.getByRole('region', { name: 'Register', exact: true }).getByText('Pending Cloud', { exact: true }).waitFor();
    assert.equal(await page.evaluate(async () => (await window.attendwell.sessionView()).workshopId), workshop.id);
    await expectNativeAvailability(app, true);
    await page.keyboard.press('Meta+Alt+p');
    await waitForCalls(page, 1);
    const printed = await calls(page);
    assert.equal(printed.length, 1);
    assert.match(printed[0], /Session fictional-print.*Pending Cloud/s);
    assert.doesNotMatch(printed[0], /fictional-second|Different Workshop/);
    await assertHidden(app);
    console.log('PASS automatic reopen refuses print before the saved workshop loads and prints its register once after release');
  } finally {
    await app.close();
  }
}

async function checkFirstRunHandOff() {
  const title = 'Fictional First Print Lab';
  const app = await launchWithOpenHeld(join(run, 'seeded-first-run'), { holdReply: true, seedNames: true });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(6000);
    await assertHidden(app);
    await stubPrint(page);
    await createFirstWorkshop(page, title);
    const id = await waitForOpen(app);
    const loaded = await page.evaluate(async () => {
      const { workshopId, roster } = await window.attendwell.sessionView();
      return { workshopId, names: roster?.participants.map((person) => person.name) };
    });
    assert.equal(loaded.workshopId, id);
    assert.ok(loaded.names?.includes('Aisha Rahman'), 'The real open loaded the fictional seed before its reply was released');
    await page.getByRole('heading', { name: 'Create your first workshop' }).waitFor();
    const button = printButtonIn(page);
    assert.equal(await button.count(), 0, 'The wizard has no register Print button while the open reply is held');
    assert.equal(await page.locator('.register-print').count(), 0);
    await expectNativeAvailability(app, false);

    // Leave the form field so the normal command handler receives the print chord.
    await page.evaluate(() => {
      document.activeElement.blur();
      window.addEventListener('keydown', (event) => {
        if (event.code === 'KeyP') window.printKeyHandled = event.defaultPrevented;
      });
    });
    await page.keyboard.press('Meta+Alt+p');
    assert.equal(await page.evaluate(() => window.printKeyHandled), true);
    assert.deepEqual(await calls(page), [], 'The first-run shortcut cannot dispatch a print');

    const command = await openPrintPalette(page);
    assert.equal(await command.getAttribute('aria-disabled'), 'true');
    assert.match(await command.textContent(), /Finish setting up first\./);
    await page.keyboard.press('Enter');
    assert.deepEqual(await calls(page), [], 'The first-run palette command cannot dispatch a print');
    await page.keyboard.press('Escape');

    // A command already on its way from the main process still has to be refused by the renderer.
    await page.evaluate(() => {
      window.attendwell.onCommand((id) => { if (id === 'register.print') window.receivedPrintCommand = true; });
    });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('attendwell:command', 'register.print'));
    await page.waitForFunction(() => window.receivedPrintCommand === true);
    assert.deepEqual(await calls(page), [], 'An in-flight print command cannot dispatch during first run');

    await app.evaluate(() => globalThis.printOpenGate.release());
    await page.getByRole('region', { name: 'Register', exact: true }).getByText('Aisha Rahman', { exact: true }).waitFor();
    await expectNativeAvailability(app, true);
    assert.equal(await button.isEnabled(), true);
    await button.click();
    await waitForCalls(page, 1);
    const printed = await calls(page);
    assert.equal(printed.length, 1);
    assert.ok(printed[0].includes(title));
    assert.ok(printed[0].includes(`Session ${id}`));
    for (const name of loaded.names) assert.ok(printed[0].includes(name), `Missing seeded row ${name}`);
    assert.doesNotMatch(printed[0], /Pending Cloud|Different Workshop/);
    await assertHidden(app);
    console.log('PASS first run refuses the shortcut and command with no Print button while the open reply is held, then prints the seeded register once');
  } finally {
    await app.close();
  }
}

await checkAutomaticReopen();
await checkFirstRunHandOff();
const app = await launch(join(run, 'profile'));

try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  await assertHidden(app);
  await stubPrint(page);
  await createFirstWorkshop(page, 'Fictional Setup Workshop');
  await page.getByRole('button', { name: 'Start check-in' }).waitFor();
  const chooseWorkshop = async (title) => {
    await page.keyboard.press('Meta+Shift+K');
    await page.getByRole('dialog', { name: 'Go to workshop' }).getByText(title, { exact: true }).click();
  };
  const printButton = printButtonIn(page);
  const notice = noticeIn(page);
  assert.equal(await printButton.isDisabled(), true);
  assert.equal(await printButton.getAttribute('title'), 'The register has no people yet.');
  await expectNativeAvailability(app, false);
  assert.deepEqual(await nativePrint(app), { enabled: false, accelerator: 'Cmd+Alt+P' });
  assert.equal(await (await openPrintPalette(page)).getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+Alt+p');
  await notice.filter({ hasText: /^Print the register…: The register has no people yet\.$/ }).waitFor();
  assert.deepEqual(await calls(page), [], 'The empty first workshop cannot dispatch a print');
  console.log('PASS a separate empty first workshop refuses print after setup has finished');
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
  assert.equal(await print.locator('.print-summary').textContent(), '4 people · 1 of 3 attended');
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
  await assertHidden(app);
  console.log('PASS print projection follows the past register’s search, tab, sort and statuses');

  assert.equal(await print.locator('.print-summary').textContent(), '3 of 4 shown · All · search “cloud” · Whole register: 1 of 3 attended');
  const prior = await print.textContent();
  const printCommand = await openPrintPalette(page);
  assert.equal(await printCommand.getAttribute('aria-disabled'), 'false');
  await printCommand.click();
  await waitForCalls(page, 1);

  // Print is rebindable and the displaced shortcut respects typing focus.
  await search.focus();
  await page.keyboard.press('Meta+Alt+p');
  assert.deepEqual(await calls(page), [prior]);
  await search.blur();
  await page.keyboard.press('Meta+p');
  assert.deepEqual(await calls(page), [prior]);
  await page.keyboard.press('Meta+Alt+p');
  await waitForCalls(page, 2);
  assert.deepEqual(await nativePrint(app, true), { enabled: true, accelerator: 'Cmd+Alt+P' });
  await waitForCalls(page, 3);
  await printButton.click();
  await waitForCalls(page, 4);
  assert.deepEqual(await calls(page), [prior, prior, prior, prior]);

  await search.fill('Nobody In This Fixture');
  await assertRows([]);
  assert.equal(await printButton.isDisabled(), true);
  assert.equal(await printButton.getAttribute('title'), 'Nobody matches this filter or search.');
  await expectNativeAvailability(app, false);
  assert.equal(await (await openPrintPalette(page)).getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Escape');
  await search.blur();
  await page.keyboard.press('Meta+Alt+p');
  await notice.filter({ hasText: /^Print the register…: Nobody matches this filter or search\.$/ }).waitFor();
  assert.equal((await calls(page)).length, 4);
  await search.fill('cloud');
  await assertRows([['Cancel Cloud', 'Cancelled'], ['Pending Cloud', 'Not yet'], ['Walkin Cloud', 'Walk-in']]);
  await expectNativeAvailability(app, true);

  await screen.getByRole('button', { name: 'Here', exact: true }).click();
  await assertRows([['Walkin Cloud', 'Walk-in']]);
  await screen.getByText('Walkin Cloud', { exact: true }).click();
  const before = await registerState(page, workshop.id);
  assert.equal(before.register.workshopId, workshop.id);
  assert.equal(before.selected, 'manual-walkin');
  assert.equal(before.filter, 'Here');
  assert.equal(before.query, 'cloud');
  await printButton.click();
  await waitForCalls(page, 5);
  const beforeSwitch = await calls(page);
  assert.equal(beforeSwitch.length, 5);
  assert.match(beforeSwitch.at(-1), /Session fictional-print.*Here.*search “cloud”.*Walkin Cloud/s);
  assert.doesNotMatch(beforeSwitch.at(-1), /Cancel Cloud|Pending Cloud|Held Moon|Different Workshop/);
  assert.deepEqual(await registerState(page, workshop.id), before, 'Stubbed print preserves register bytes, selection, filter and search');
  console.log('PASS stubbed print preserves register bytes, mtime, selection, filter and search');

  // Hold a switch before the main process changes its session. The visible old register is still behind the picker.
  await app.evaluate(({ ipcMain }, targetId) => {
    const channel = 'attendwell:open-workshop';
    const handle = ipcMain._invokeHandlers.get(channel);
    if (!handle) throw new Error('Missing open-workshop IPC handler');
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
  assert.equal(await print.locator('h1').textContent(), workshop.title);
  assert.match(await print.textContent(), /Session fictional-print.*Walkin Cloud/s);
  const opening = notice.filter({ hasText: /^The register is still opening\.$/ });
  await search.blur();
  await page.keyboard.press('Meta+Alt+p');
  assert.deepEqual(await calls(page), beforeSwitch, 'The shortcut cannot print the old workshop while a switch is pending');
  await opening.waitFor();
  await opening.waitFor({ state: 'hidden' });
  await printButton.click();
  assert.deepEqual(await calls(page), beforeSwitch, 'The button cannot print the old workshop while a switch is pending');
  await opening.waitFor();
  await app.evaluate(() => globalThis.finishPrintSwitch());

  await screen.getByText(secondPerson.name, { exact: true }).waitFor();
  await assertRows([[secondPerson.name, 'Not yet']]);
  await expectNativeAvailability(app, true);
  assert.deepEqual(await nativePrint(app, true), { enabled: true, accelerator: 'Cmd+Alt+P' });
  await waitForCalls(page, 6);
  const afterSwitch = await calls(page);
  assert.equal(afterSwitch.length, 6);
  const second = afterSwitch.at(-1);
  assert.match(second, /Fictional Ink Lab.*Session fictional-second.*Different Workshop/s);
  assert.doesNotMatch(second, /Fictional Paper Lab|Cancel Cloud|Walkin Cloud|Pending Cloud|Held Moon/);
  const rebound = await page.evaluate(() => window.attendwell.rebind('register.print', '⌘⌥⇧P'));
  assert.equal(rebound.ok, true, 'the print shortcut can be rebound');
  console.log('PASS Session menu, palette, Print button and Cmd-Option-P dispatch the viewed register; empty views and pending switches cannot print');
  if (printPdfs) {
    await chooseWorkshop(longWorkshop.title);
    await screen.getByText(longPeople[0].name, { exact: true }).waitFor();
    const closedPrint = screen.locator('.reg-banner.summary').getByRole('button', { name: 'Print', exact: true });
    await closedPrint.click();
    await waitForCalls(page, 7);
    assert.match((await calls(page)).at(-1), /Fictional Pagination Lab.*Invented Paper Person 096/s);
    await app.evaluate((_electron, id) => {
      globalThis.__attendwellFake.register(id).devicesList.push({
        id: 'fictional-device', label: 'Fictional Device Sentinel', status: 'active',
        pairedAt: new Date().toISOString(), lastSeenAt: null, revokedAt: null, appVersion: null, protocolVersion: null,
        reportedPending: null, reportedHeld: null, oldestPendingAt: null, reportedAt: null,
        checkInsReceived: 0, needsReview: 0, unmatchedCheckIns: 0,
      });
    }, longWorkshop.id);
    await page.getByRole('button', { name: 'Reopen check-in' }).click();
    await page.getByLabel('Check-in: Online').waitFor();
    await page.getByText('Fictional Device Sentinel', { exact: true }).waitFor();
    await screen.getByRole('button', { name: 'Newest arrivals first' }).click();
    await screen.getByRole('menuitemradio', { name: 'Name A–Z' }).click();
    await screen.getByText(longPeople[0].name, { exact: true }).click();
    const hereRows = longPeople.map((p) => [p.name, 'Here']);
    await assertRows([[excluded.name, 'Not yet'], ...hereRows, [waiting.name, 'Waiting list']]);
    const headline = await screen.locator('.reg-count b').textContent();
    assert.equal(headline, '96 of 98 here');
    const allSummary = `98 people · ${headline}`;
    const hereSummary = `96 of 98 shown · Here · Whole register: ${headline}`;
    assert.equal(await print.locator('.print-summary').textContent(), allSummary);

    const state = () => registerState(page, longWorkshop.id);
    const before = await state();
    assert.equal(before.selected, longPeople[0].id);
    await printButton.click();
    await waitForCalls(page, 8);
    assert.deepEqual(await state(), before, 'Returning without printing leaves the live register and selection untouched');

    const saveDesktopPdf = async (name) => {
      const path = join(run, name);
      const pdf = await app.evaluate(async ({ BrowserWindow }, options) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (window.isVisible()) throw new Error('Print fixture requires a hidden Electron window');
        return (await window.webContents.printToPDF(options)).toString('base64');
      }, pdfOptions);
      writeFileSync(path, Buffer.from(pdf, 'base64'));
      return path;
    };
    const allPdf = await saveDesktopPdf('desktop-register-all.pdf');
    assert.deepEqual(await state(), before, 'Rendering to PDF leaves the live register and selection untouched');

    await screen.getByRole('button', { name: 'Here', exact: true }).click();
    await assertRows(hereRows);
    assert.equal(await print.locator('.print-summary').textContent(), hereSummary);
    const filtered = await state();
    const herePdf = await saveDesktopPdf('desktop-register-here.pdf');
    assert.deepEqual(await state(), filtered, 'Rendering the Here filter leaves the filter and register untouched');

    await search.fill('  Paper  ');
    await assertRows(hereRows);
    assert.equal(await print.locator('.print-summary').textContent(), `96 of 98 shown · Here · search “Paper” · Whole register: ${headline}`);

    await page.emulateMedia({ media: 'print' });
    const printStyles = await print.locator('tbody tr').first().evaluate((row) => ({
      nameSize: getComputedStyle(row.querySelector('strong')).fontSize,
      statusSize: getComputedStyle(row.cells[1]).fontSize,
      statusColor: getComputedStyle(row.cells[1]).color,
    }));
    assert.equal(printStyles.statusSize, printStyles.nameSize);
    assert.equal(printStyles.statusColor, 'rgb(0, 0, 0)');
    await page.emulateMedia({ media: null });

    const webPdf = join(run, 'web-register.pdf');
    await printWebRegister(webPdf);
    const allText = pdfText(allPdf);
    const hereText = pdfText(herePdf);
    const webText = pdfText(webPdf);
    const printedNames = (text) => text.match(/Invented Paper Person \d{3}/g);
    const expectedNames = longPeople.map((p) => p.name);
    assert.deepEqual(printedNames(allText), expectedNames);
    assert.deepEqual(printedNames(hereText), expectedNames);
    assert.deepEqual(printedNames(hereText), printedNames(webText));
    for (const text of [allText, hereText, webText]) {
      assert.equal(text.match(/— checked in/g)?.length, longPeople.length);
      assert.doesNotMatch(text, /@example\.invalid/);
    }
    assert.match(allText, /Excluded Paper Person +Not yet/);
    assert.match(allText, /Waiting Paper Person +Waiting list/);
    for (const text of [hereText, webText]) assert.doesNotMatch(text, /Excluded Paper Person|Waiting Paper Person/);

    for (const [text, summary] of [[allText, allSummary], [hereText, hereSummary]]) {
      assert.doesNotMatch(text, /Registration is separate from attendance|Different Workshop|Fictional Device Sentinel|trycloudflare|Pair an iPad|End check-in|Export CSV|Search people/);
      const pages = text.split('\f').filter((p) => p.trim());
      assert.equal(pages.length, 7);
      const rowCounts = pages.map((p) => printedNames(p)?.length ?? 0);
      pages.forEach((text, i) => {
        const lines = text.trim().split('\n').map((line) => line.trim());
        assert.ok(lines.includes(longWorkshop.title));
        assert.ok(lines.includes(summary), `Page ${i + 1} contains the count line`);
        assert.equal(lines.at(-1), `Page ${i + 1} of ${pages.length}`);
        assert.ok(rowCounts[i] > 0);
      });
      assert.ok(Math.max(...rowCounts) > 14, 'The print layout fits more names on a full page');
      console.log(`PASS seven desktop pages · rows from the 96-name set per page: ${rowCounts.join(', ')} · ${summary}`);
    }
    console.log(`All desktop PDF: ${allPdf}\nHere desktop PDF: ${herePdf}\nWeb comparison PDF: ${webPdf}`);
  }
  await assertHidden(app);
  console.log(run);
} finally {
  await app.close();
}
