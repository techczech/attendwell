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
if (printPdfs) seed(longWorkshop, [...longPeople, excluded]);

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
          participants: [...longPeople, excluded], conflicts: [], source: null, role: 'owner',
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
  if (printPdfs) {
    await chooseWorkshop(longWorkshop.title);
    await screen.getByText(longPeople[0].name, { exact: true }).waitFor();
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
    await screen.getByRole('button', { name: 'Here', exact: true }).click();
    await search.fill('Paper');
    await screen.getByRole('button', { name: 'Newest arrivals first' }).click();
    await screen.getByRole('menuitemradio', { name: 'Name A–Z' }).click();
    await screen.getByText(longPeople[0].name, { exact: true }).click();
    await assertRows(longPeople.map((p) => [p.name, 'Here']));

    const registerFile = join(registers, longWorkshop.id, 'register.json');
    const state = async () => ({
      register: await page.evaluate(async () => {
        const { roster, workshopId } = await window.attendwell.sessionView();
        return { workshopId, participants: roster.participants, conflicts: roster.conflicts, recent: localStorage.getItem('aw.recent') };
      }),
      bytes: readFileSync(registerFile),
      mtime: statSync(registerFile).mtimeMs,
      selected: await screen.locator('[aria-selected=true]').getAttribute('data-person'),
      filter: await screen.getByRole('button', { pressed: true }).textContent(),
      query: await search.inputValue(),
    });
    const before = await state();
    assert.equal(before.selected, longPeople[0].id);
    await printButton.click();
    await waitForCalls(6);
    assert.deepEqual(await state(), before, 'Returning without printing leaves the live register and selection untouched');

    const desktopPdf = join(run, 'desktop-register.pdf');
    const webPdf = join(run, 'web-register.pdf');
    const pdf = await app.evaluate(async ({ BrowserWindow }, options) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (window.isVisible()) throw new Error('Print fixture requires a hidden Electron window');
      return (await window.webContents.printToPDF(options)).toString('base64');
    }, pdfOptions);
    writeFileSync(desktopPdf, Buffer.from(pdf, 'base64'));
    assert.deepEqual(await state(), before, 'Rendering to PDF leaves the live register and selection untouched');
    await printWebRegister(webPdf);

    const desktopText = pdfText(desktopPdf);
    const webText = pdfText(webPdf);
    const printedNames = (text) => text.match(/Invented Paper Person \d{3}/g);
    assert.deepEqual(printedNames(desktopText), longPeople.map((p) => p.name));
    assert.deepEqual(printedNames(desktopText), printedNames(webText));
    // Both print the same names in order with the web print's check-in marker; the status wording follows each register.
    assert.equal(desktopText.match(/— checked in/g)?.length, longPeople.length);
    assert.equal(webText.match(/— checked in/g)?.length, longPeople.length);
    assert.doesNotMatch(webText, /@example\.invalid|Excluded Paper Person/);
    assert.doesNotMatch(desktopText, /@example\.invalid|Excluded Paper Person|Different Workshop|Fictional Device Sentinel|trycloudflare|Pair an iPad|End check-in|Export CSV|Search people/);
    const printedPages = desktopText.split('\f').filter((p) => p.trim());
    assert.ok(printedPages.length > 1);
    for (const text of printedPages) {
      assert.match(text, /Fictional Pagination Lab/);
      assert.match(text, /96 records shown/);
      assert.match(text, /Invented Paper Person \d{3}/);
    }
    console.log(`PASS ${printedPages.length} desktop pages with repeated headings and all 96 filtered names in the same order as the web print`);
    console.log(`Desktop PDF: ${desktopPdf}\nWeb PDF: ${webPdf}`);
  }
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())), false);
  console.log(run);
} finally {
  await app.close();
}
