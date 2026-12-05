// Hidden Electron fixture. From desktop: bun run build && node e2e/last-requested-register.mjs <scratch>.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';

const root = resolve(import.meta.dirname, '..');
assert.ok(process.argv[2], 'Pass a private scratch directory');
const lateFailure = process.argv.includes('--late-failure') ? 'The first workshop register could not be read.' : null;
const run = mkdtempSync(join(resolve(process.argv[2]), 'last-register-'));
const home = join(run, 'home');
const profile = join(run, 'profile');
const registers = join(run, 'registers');
mkdirSync(home);
mkdirSync(profile);
writeFileSync(join(profile, 'app-state.json'), JSON.stringify({ version: 1, setupDone: true }));

const lanterns = { id: 'fixture-lanterns', title: 'Paper Lanterns', person: 'Indigo Lantern' };
const kites = { id: 'fixture-kites', title: 'Paper Kites', person: 'Scarlet Kite' };
for (const { id, title, person } of [lanterns, kites]) {
  const folder = join(registers, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'workshop.json'), JSON.stringify({
    id, title, date: '2024-02-15', startTime: '13:00', endTime: '14:00', archived: false, names: 1, attended: 1,
  }));
  writeFileSync(join(folder, 'register.json'), JSON.stringify({
    participants: [{ id: 'p1', name: person, email: '', present: true, booking: 'confirmed', admitted: false, version: 1, updatedAt: '2024-02-15T13:05:00Z' }],
    conflicts: [],
  }));
}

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
  const library = page.getByRole('listbox', { name: 'Workshops list' });
  const row = (workshop) => library.getByRole('option').filter({ hasText: workshop.title });
  const title = page.locator('.toolbar .wt b');
  const register = page.getByRole('region', { name: 'Register', exact: true });
  await row(lanterns).waitFor();

  await app.evaluate(({ ipcMain, BrowserWindow }, { firstId, lateFailure }) => {
    if (BrowserWindow.getAllWindows().some((window) => window.isVisible())) throw new Error('Test window must be hidden');
    const channel = 'attendwell:open-workshop';
    const handle = ipcMain._invokeHandlers.get(channel);
    if (!handle) throw new Error('Missing open workshop handler');
    const held = Promise.withResolvers();
    const released = Promise.withResolvers();
    globalThis.openRace = { held, released };
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, id) => {
      const result = await handle(event, id);
      if (id === firstId) {
        held.resolve(result);
        await released.promise;
        if (lateFailure) return { ok: false, error: lateFailure };
      }
      return result;
    });
  }, { firstId: lanterns.id, lateFailure });

  await row(lanterns).dblclick();
  assert.deepEqual(await app.evaluate(() => globalThis.openRace.held.promise), { ok: true });
  await row(kites).dblclick();
  await title.filter({ hasText: kites.title }).waitFor();
  await register.getByText(kites.person, { exact: true }).waitFor();
  await app.evaluate(() => globalThis.openRace.released.resolve());
  // Round-trip through the renderer and wait for React to paint after the earlier invoke reply.
  await page.evaluate(async () => {
    await window.attendwell.sessionView();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await title.textContent(), kites.title, 'The late first reply must not replace the second workshop title');
  assert.equal(await register.getByText(kites.person, { exact: true }).count(), 1);
  assert.equal(await register.getByText(lanterns.person, { exact: true }).count(), 0);
  assert.equal(JSON.parse(readFileSync(join(profile, 'app-state.json'), 'utf8')).lastWorkshopId, kites.id);
  if (lateFailure) {
    assert.equal(await page.getByText(lateFailure, { exact: true }).count(), 0, 'A superseded open failure must stay off the status bar');
    console.log('PASS a late failure leaves the second register open without an error notice');
  } else {
    console.log('PASS the clickable library keeps the second register when the first open replies last');
  }
} finally {
  await app.close();
}
