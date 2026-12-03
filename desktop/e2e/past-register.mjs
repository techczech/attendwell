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
const currentPeople = [person('lamp-blue', 'Blue Lantern', true), person('lamp-red', 'Red Lantern')];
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

const app = await electron.launch({
  args: [root, '--use-mock-keychain'], cwd: root,
  env: {
    PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
    ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: profile, ATTENDWELL_REGISTERS: registers,
  },
});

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

  const currentSaved = readRegister(current);
  const pastSaved = readRegister(past);
  assert.equal(await currentRow.locator('.row-stat b').textContent(), `${currentSaved.participants.length} names`);
  assert.equal(await currentRow.locator('.row-stat small').textContent(), `${attended(currentSaved.participants)} here`);
  assert.equal(await pastRow.locator('.row-stat b').textContent(), `${attended(pastSaved.participants)} of ${pastSaved.participants.length} attended`);
  await pastRow.getByText('Finished', { exact: true }).waitFor();

  await currentRow.dblclick();
  await page.getByRole('button', { name: 'Start check-in', exact: true }).waitFor();
  const register = page.getByRole('region', { name: 'Register', exact: true });
  const headline = register.locator('.reg-count b');
  const attendance = (people) => `${attended(people)} of ${people.length}`;
  assert.equal(await headline.textContent(), `${attendance(currentSaved.participants)} here`);
  console.log('PASS library discovers both saved workshops and opens the current register with its own attendance');
} finally {
  await app.close();
}
