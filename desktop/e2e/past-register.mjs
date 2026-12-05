// Hidden desktop fixture with an isolated profile, fictional registers and the stand-in connection.
// From desktop: bun run build && node e2e/past-register.mjs <private-scratch-directory>
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
const scratch = process.argv[2];
assert.ok(scratch, 'Pass a private scratch directory');
const run = mkdtempSync(join(resolve(scratch), 'past-register-'));
const home = join(run, 'home');
const profile = join(run, 'profile');
const registers = join(run, 'registers');
mkdirSync(home);
mkdirSync(profile);
writeFileSync(join(profile, 'app-state.json'), JSON.stringify({ version: 1, setupDone: true }));

const current = {
  id: 'fixture-current', title: 'Fictional Lantern Workshop',
  date: new Date().toLocaleDateString('sv-SE'), startTime: '10:00', endTime: '11:00',
};
const past = {
  id: 'fixture-past', title: 'Fictional Kite Workshop',
  date: '2024-02-15', startTime: '13:00', endTime: '14:00',
};

const person = (id, name, present = false) => ({
  id, name, email: `${id}@example.invalid`, present, booking: 'confirmed', admitted: false,
  version: 1, updatedAt: present ? '2024-02-15T13:05:00Z' : null,
});
const currentPeople = [person('lamp-blue', 'Blue Lantern'), person('lamp-red', 'Red Lantern')];
const pastPeople = [person('kite-blue', 'Blue Kite', true), person('kite-red', 'Red Kite', true), person('kite-gold', 'Gold Kite')];

const registerFile = (workshop) => join(registers, workshop.id, 'register.json');
const readRegister = (workshop) => JSON.parse(readFileSync(registerFile(workshop), 'utf8'));
const attended = (people) => people.filter((p) => p.present).length;

function seed(workshop, participants) {
  const folder = join(registers, workshop.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'workshop.json'), JSON.stringify({
    ...workshop, archived: false, names: participants.length, attended: attended(participants),
  }));
  writeFileSync(registerFile(workshop), JSON.stringify({ participants, conflicts: [] }));
}
seed(current, currentPeople);
seed(past, pastPeople);

const pastBytes = readFileSync(registerFile(past));
const app = await electron.launch({
  args: [root, '--use-mock-keychain'], cwd: root,
  env: {
    PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
    ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: profile, ATTENDWELL_REGISTERS: registers,
  },
});

const currentSaved = readRegister(current);
const pastSaved = readRegister(past);

try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(6000);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())), false);

  const library = page.getByRole('listbox', { name: 'Workshops list' });
  const workshopRow = (group, workshop) => library.getByRole('group', { name: group, exact: true })
    .getByRole('option').filter({ hasText: workshop.title });
  const currentRow = workshopRow('Today', current);
  const pastRow = workshopRow('Past', past);
  await currentRow.waitFor();
  await pastRow.waitFor();

  assert.equal(await currentRow.locator('.row-stat b').textContent(), `${currentSaved.participants.length} names`);
  assert.equal(await currentRow.locator('.row-stat small').textContent(), 'No one here yet');
  assert.equal(await pastRow.locator('.row-stat b').textContent(), `${attended(pastSaved.participants)} of ${pastSaved.participants.length} attended`);
  await pastRow.getByText('Finished', { exact: true }).waitFor();

  await app.evaluate(({ ipcMain }) => {
    const channel = 'attendwell:open-workshop';
    const handle = ipcMain._invokeHandlers.get(channel);
    if (!handle) throw new Error('Missing open workshop handler');
    globalThis.libraryOpens = [];
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, id) => {
      globalThis.libraryOpens.push(id);
      return handle(event, id);
    });
  });
  const openRequests = () => app.evaluate(() => globalThis.libraryOpens);
  const sessionView = () => page.evaluate(() => window.attendwell.sessionView());
  const showLibrary = async () => {
    await page.getByRole('button', { name: 'Show all workshops', exact: true }).click();
    await library.waitFor();
    await page.waitForFunction(async () => (await window.attendwell.sessionView()).workshopId === null);
  };
  const search = page.getByRole('textbox', { name: 'Search workshops' });
  const detailsTitle = page.getByRole('complementary', { name: 'Details' }).locator('.panel-head > span').first();
  await search.focus();
  // Tab through the toolbar and filters into the list without selecting a row by mouse.
  for (let i = 0; i < 12 && !await currentRow.evaluate((row) => row === document.activeElement); i++) {
    await page.keyboard.press('Tab');
  }
  assert.equal(await currentRow.evaluate((row) => row === document.activeElement), true, 'Tab reaches the current workshop');
  await page.keyboard.press('ArrowDown');
  await library.getByRole('option', { selected: true }).filter({ hasText: past.title }).waitFor();
  const selectionAfterArrow = {
    focused: await library.locator('[role="option"]:focus .row-title b').textContent(),
    highlighted: await library.getByRole('option', { selected: true }).locator('.row-title b').textContent(),
    details: await detailsTitle.textContent(),
  };
  await page.keyboard.press('Enter');
  const register = page.getByRole('region', { name: 'Register', exact: true });
  await register.waitFor();
  const opened = (await sessionView()).workshopId;
  const visibleParticipant = await register.locator('.rname b').first().textContent();
  assert.deepEqual({ ...selectionAfterArrow, opened, visibleParticipant }, {
    focused: past.title, highlighted: past.title, details: past.title, opened: past.id,
    visibleParticipant: pastSaved.participants[0].name,
  }, 'ArrowDown and Enter open the highlighted workshop from a focused library row');
  assert.deepEqual(await openRequests(), [past.id], 'One Enter sends exactly one open request');
  console.log('PASS ArrowDown moves focus, highlight and details together, and Enter opens that register');
  await showLibrary();

  const assertFocused = async (locator, label) => {
    assert.equal(await locator.evaluate((el) => el === document.activeElement), true, label);
  };
  const assertSelected = async (locator, workshop) => {
    assert.equal(await locator.getAttribute('aria-selected'), 'true', `Selected workshop is ${workshop.title}`);
    assert.equal(await detailsTitle.textContent(), workshop.title, 'The details match the highlighted workshop');
  };
  await pastRow.focus();
  await page.keyboard.press('ArrowDown');
  await assertFocused(pastRow, 'ArrowDown keeps focus on the last row at the bottom');
  await assertSelected(pastRow, past);
  await page.keyboard.press('ArrowUp');
  await assertFocused(currentRow, 'ArrowUp moves focus across groups to the first row');
  await assertSelected(currentRow, current);
  await page.keyboard.press('ArrowUp');
  await assertFocused(currentRow, 'ArrowUp keeps focus on the first row at the top');
  await assertSelected(currentRow, current);
  await page.keyboard.press('Enter');
  await register.getByText(currentSaved.participants[0].name, { exact: true }).waitFor();
  assert.equal((await sessionView()).workshopId, current.id);
  assert.deepEqual(await openRequests(), [past.id, current.id]);
  console.log('PASS ArrowUp crosses groups, both ends clamp, and Enter opens the first row once');
  await showLibrary();

  await search.fill('Fictional');
  await page.keyboard.press('ArrowDown');
  await assertFocused(search, 'ArrowDown keeps focus in the search input');
  await assertSelected(pastRow, past);
  await page.keyboard.type(' Kite');
  assert.equal(await search.inputValue(), 'Fictional Kite', 'Typing after an arrow key narrows the search');
  assert.equal(await library.getByRole('option').count(), 1);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await assertFocused(search, 'Arrows keep focus in the search input with one match');
  await assertSelected(pastRow, past);
  await page.keyboard.press('Enter');
  await register.getByText(pastSaved.participants[0].name, { exact: true }).waitFor();
  assert.equal((await sessionView()).workshopId, past.id);
  assert.deepEqual(await openRequests(), [past.id, current.id, past.id]);
  console.log('PASS search keeps focus for typing and Enter opens the sole match once');
  await showLibrary();

  await search.fill('No such fixture');
  await page.getByRole('heading', { name: 'No workshop matches', exact: true }).waitFor();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await assertFocused(search, 'Search retains focus with no matches');
  assert.equal(await library.count(), 0);
  assert.equal(await page.getByText('Select a workshop to see its details.', { exact: true }).count(), 1);
  assert.equal((await sessionView()).workshopId, null);
  assert.deepEqual(await openRequests(), [past.id, current.id, past.id], 'Enter requests no register with zero matches');
  console.log('PASS arrows and Enter open no workshop when search hides every row');
  await search.fill('');

  await currentRow.dblclick();
  await page.getByRole('button', { name: 'Start check-in', exact: true }).waitFor();
  assert.deepEqual(await openRequests(), [past.id, current.id, past.id, current.id], 'Double-click opens one register');
  const headline = register.locator('.reg-count b');
  const attendance = (people) => `${attended(people)} of ${people.length}`;
  assert.equal(await headline.textContent(), `${attendance(currentSaved.participants)} here`);
  console.log('PASS library discovers both saved workshops and opens the current register with its own attendance');

  const online = page.getByRole('status', { name: 'Check-in: Online', exact: true });
  const rowFor = (name) => register.getByRole('option').filter({ has: page.getByText(name, { exact: true }) });
  const assertProjection = async (people, label, readOnly) => {
    const shown = await register.evaluate((panel) => ({
      count: panel.querySelector('.reg-count b').textContent,
      rows: [...panel.querySelectorAll('[data-person]')].map((row) => [
        row.dataset.person, row.querySelector('.rname b').textContent, row.querySelector('.rchip').textContent,
      ]).sort(),
    }));
    assert.deepEqual(shown, {
      count: `${attendance(people)} ${readOnly ? 'attended' : 'here'}`,
      rows: people.map((p) => [p.id, p.name, p.present ? 'Here' : 'Not yet']).sort(),
    }, `${label}: visible register`);
  };

  await page.getByRole('button', { name: 'Start check-in', exact: true }).click();
  await online.waitFor();
  await page.getByText(/^Open until /).waitFor();
  const live = (await sessionView()).runtime;
  assert.equal(live.workshopId, current.id);
  assert.equal(live.session, 'running');
  assert.equal(live.tunnel.state, 'online');

  const connectionEvents = () => readFileSync(join(profile, 'logs', 'attendwell.log'), 'utf8')
    .split('\n').filter((line) => /^\S+ (?:Check-in (?:starting|started|closing|closed)|Tunnel |Register (?:starting|running|stopped|restarting|failed))/.test(line));
  const starts = () => app.evaluate(() => globalThis.__attendwellFake.starts());
  const eventsAtStart = connectionEvents();
  assert.equal(await starts(), 1);
  assert.ok(eventsAtStart.some((line) => line.endsWith(`Check-in started (workshop ${current.id}).`)));
  assert.ok(eventsAtStart.some((line) => line.includes('Tunnel online at ')));

  const openPast = async (label) => {
    await showLibrary();
    await pastRow.dblclick();
    await page.getByRole('status', { name: 'Check-in: Read only', exact: true }).waitFor();
    await register.getByRole('note').filter({ hasText: /The register is shown as it was saved/ }).waitFor();
    await assertProjection(pastSaved.participants, label, true);
    const view = await sessionView();
    assert.equal(view.workshopId, past.id);
    assert.equal(view.registerOpen, false);
    assert.equal(view.otherLive, true);
    assert.deepEqual(view.runtime, live);
  };
  const openCurrent = async (people, label) => {
    await showLibrary();
    await currentRow.dblclick();
    await online.waitFor();
    await rowFor(currentPeople[1].name).waitFor();
    const view = await sessionView();
    assert.equal(view.workshopId, current.id);
    assert.equal(view.registerOpen, true);
    assert.deepEqual(view.runtime, live);
    await assertProjection(people, label, false);
  };

  await openPast('Past workshop');

  const reopen = page.getByRole('button', { name: 'Reopen check-in', exact: true });
  assert.equal(await reopen.isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.attendwell.sessionAct({ kind: 'start' })), {
    ok: false, error: "Another workshop's check-in is open. End it first.",
  });
  const pastAbsent = pastPeople.find((p) => !p.present);
  await rowFor(pastAbsent.name).dblclick();
  assert.equal(await rowFor(pastAbsent.name).getByRole('button', { name: 'Check in', exact: true }).count(), 0);
  await assertProjection(pastSaved.participants, 'Past workshop after attempted edit', true);
  assert.deepEqual((await sessionView()).runtime, live);
  assert.deepEqual(readFileSync(registerFile(past)), pastBytes);

  await openCurrent(currentSaved.participants, 'Returned current workshop');

  const currentAbsent = rowFor(currentPeople[1].name);
  await currentAbsent.click();
  await currentAbsent.getByRole('button', { name: 'Check in', exact: true }).click();
  await currentAbsent.getByText('Here', { exact: true }).waitFor();
  const currentAfterMark = currentPeople.map((p) => p.id === currentPeople[1].id ? { ...p, present: true } : p);
  await assertProjection(currentAfterMark, 'Current workshop after check-in', false);

  await openPast('Reopened past workshop');
  await openCurrent(currentAfterMark, 'Reopened current workshop');
  assert.equal(await starts(), 1, 'Viewing registers starts no new check-in');
  assert.deepEqual(connectionEvents(), eventsAtStart, 'Viewing registers changes no connection state');
  console.log('PASS both reopened registers show their own attendance without starting or stopping a connection');
} finally {
  await app.close();
}

// The stand-in persists its live register on graceful shutdown. Read both files outside Electron.
const currentAfter = readRegister(current);
const checkedIn = currentAfter.participants.find((p) => p.id === currentPeople[1].id);
assert.ok(Number.isFinite(Date.parse(checkedIn?.updatedAt)), 'The new check-in has a saved timestamp');
assert.deepEqual(currentAfter, {
  ...currentSaved,
  participants: [currentPeople[0], { ...currentPeople[1], present: true, updatedAt: checkedIn.updatedAt, version: 2 }],
});
assert.deepEqual(readFileSync(registerFile(past)), pastBytes);
console.log('PASS the past register is read-only while the current check-in runs, and only the current store records the edit');
