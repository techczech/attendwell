import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { _electron as electron } from 'playwright-core';

// Run against the built development app with a private scratch directory.
const root = resolve(import.meta.dirname, '..');
assert.ok(process.argv[2], 'Pass a private scratch directory');
const run = mkdtempSync(join(resolve(process.argv[2]), 'startup-'));
const workshop = {
  id: 'fictional-startup', title: 'Fictional Paper Workshop', date: '2024-02-15',
  startTime: '10:00', endTime: '11:00', archived: false, names: null, attended: null,
};
const changedTitle = 'Fictional Lantern Workshop';

// Load in Electron's main process before the app registers its IPC handlers.
function installStateGate() {
  const { ipcMain } = require('electron');
  const register = ipcMain.handle;
  const calls = [];
  let reads = 0;
  ipcMain.handle = function (channel, handle) {
    if (!channel.startsWith('attendwell:')) return register.call(this, channel, handle);
    return register.call(this, channel, (event, ...args) => {
      calls.push(channel === 'attendwell:session-action' ? `${channel}:${args[0]?.kind}` : channel);
      const result = handle(event, ...args);
      return channel === 'attendwell:state' && ++reads === 1 ? holdInitial(event, result) : result;
    });
  };

  async function holdInitial(event, result) {
    const snapshot = await result;
    const refuse = await new Promise((release) => {
      globalThis.startupGate = {
        calls,
        release,
        sendChanged(title) {
          const listing = Object.fromEntries(Object.entries(snapshot.listing).map(([section, rows]) => [
            section, rows.map((row) => ({ ...row, title })),
          ]));
          event.sender.send('attendwell:changed', { ...snapshot, listing });
        },
      };
    });
    if (refuse) throw new Error('Fictional workshop list read refused');
    return snapshot;
  }
}

const gateScript = join(run, 'state-gate.cjs');
writeFileSync(gateScript, `(${installStateGate})();\n`);

async function launch(t, { empty = false, setupDone = true, reopen = false } = {}) {
  const dir = mkdtempSync(join(run, 'case-'));
  const home = join(dir, 'home');
  const profile = join(dir, 'profile');
  const registers = join(dir, 'registers');
  mkdirSync(home);
  mkdirSync(profile);
  mkdirSync(registers);
  if (!empty) {
    mkdirSync(join(registers, workshop.id));
    writeFileSync(join(registers, workshop.id, 'workshop.json'), JSON.stringify(workshop));
  }
  writeFileSync(join(profile, 'app-state.json'), JSON.stringify({
    version: 1, setupDone, lastWorkshopId: empty ? null : workshop.id,
  }));
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    format: 'bridle-settings', version: 2, app: 'attendwell',
    settings: { 'general.openLastWorkshop': reopen, 'updates.checkForNewVersions': false }, keys: {}, changes: [],
  }));
  const app = await electron.launch({
    args: ['-r', gateScript, root, '--use-mock-keychain'], cwd: root, timeout: 15_000,
    env: {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, CFFIXED_USER_HOME: home, ELECTRON_RUN_AS_NODE: '',
      ATTENDWELL_TEST: '1', ATTENDWELL_RUNTIME: 'fake', ATTENDWELL_USER_DATA: profile, ATTENDWELL_REGISTERS: registers,
    },
  });
  t.after(() => app.close());
  const page = await app.firstWindow({ timeout: 6000 });
  page.setDefaultTimeout(6000);
  assert.deepEqual(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => window.isVisible())), [false]);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const deadline = Date.now() + 6000;
  while (!(await app.evaluate(() => !!globalThis.startupGate))) {
    assert.ok(Date.now() < deadline, 'Renderer did not request the initial snapshot');
    await new Promise((ready) => setTimeout(ready, 15));
  }
  await flushRenderer(page);
  return { app, page, errors };
}

async function flushRenderer(page) {
  await page.evaluate(async () => {
    // Cross the IPC bridge, then let React commit before sampling the hidden window.
    await window.attendwell.sessionView();
    await new Promise((ready) => requestAnimationFrame(() => requestAnimationFrame(ready)));
  });
}

async function releaseInitial(app, page, refuse) {
  await app.evaluate(async (_electron, refuse) => {
    globalThis.startupGate.release(refuse);
    await new Promise(setImmediate);
  }, refuse);
  await flushRenderer(page);
}

const row = (page, title) => page.getByRole('listbox', { name: 'Workshops list' }).getByText(title, { exact: true });
const visibleText = (page) => page.locator('#root').innerText();
const retryButton = (page) => page.getByRole('button', { name: 'Retry', exact: true });

test('a refused first snapshot shows Retry after a visible loading state', async (t) => {
  const { app, page, errors } = await launch(t);
  const pending = await visibleText(page);
  await releaseInitial(app, page, true);
  const refused = await visibleText(page);
  const retry = await retryButton(page).isVisible();
  t.diagnostic(JSON.stringify({ pending, refused, retry, errors }));
  assert.equal(retry, true, 'A refused initial snapshot must offer Retry');
  assert.match(pending, /Loading workshops/);
  assert.match(refused, /Could not load workshops/);
  assert.deepEqual(errors, [], 'The rejection must be handled in the renderer');
});

test('a held initial snapshot cannot replace a newer workshop list', async (t) => {
  const { app, page } = await launch(t);
  await app.evaluate((_electron, title) => globalThis.startupGate.sendChanged(title), changedTitle);
  await row(page, changedTitle).waitFor();
  await releaseInitial(app, page, false);
  const newerVisible = await row(page, changedTitle).isVisible();
  const olderVisible = await row(page, workshop.title).isVisible();
  t.diagnostic(JSON.stringify({ newerVisible, olderVisible }));
  assert.equal(newerVisible, true, 'The changed event’s workshop must remain visible after the older reply');
  assert.equal(olderVisible, false, 'The initial reply must not restore the older workshop title');
});

async function startupCalls(app) {
  return app.evaluate(() => {
    const { calls } = globalThis.startupGate;
    const count = (...channels) => calls.filter((channel) => channels.includes(channel)).length;
    return {
      reads: count('attendwell:state'),
      creates: count('attendwell:create-workshop', 'attendwell:create-example'),
      opens: count('attendwell:open-workshop'),
      connectionRequests: count('attendwell:connection-test', 'attendwell:session-action:start', 'attendwell:session-action:retry'),
      connectionsStarted: globalThis.__attendwellFake.starts(),
    };
  });
}

test('Retry reads the workshop list once and shows the saved workshop', async (t) => {
  const { app, page } = await launch(t);
  await releaseInitial(app, page, true);
  assert.equal(await retryButton(page).isVisible(), true, 'The failed read must be retryable');
  await retryButton(page).click();
  await row(page, workshop.title).waitFor();
  assert.equal(await retryButton(page).isVisible(), false);
  const calls = await startupCalls(app);
  t.diagnostic(JSON.stringify(calls));
  assert.deepEqual(calls, { reads: 2, creates: 0, opens: 0, connectionRequests: 0, connectionsStarted: 0 });
});

test('a successful empty library offers its normal setup actions', async (t) => {
  const { app, page } = await launch(t, { empty: true });
  await releaseInitial(app, page, false);
  const empty = page.locator('.empty').filter({ has: page.getByRole('heading', { name: 'No workshops yet' }) });
  await empty.getByRole('heading', { name: 'No workshops yet' }).waitFor();
  assert.equal(await empty.getByRole('button', { name: 'New workshop', exact: true }).isVisible(), true);
  assert.equal(await empty.getByRole('button', { name: 'Choose another registers folder…', exact: true }).isVisible(), true);
  assert.equal(await retryButton(page).isVisible(), false);
  const calls = await startupCalls(app);
  t.diagnostic(JSON.stringify(calls));
  assert.deepEqual(calls, { reads: 1, creates: 0, opens: 0, connectionRequests: 0, connectionsStarted: 0 });
});

test('a late initial rejection leaves the changed workshop list usable', async (t) => {
  const { app, page, errors } = await launch(t);
  await app.evaluate((_electron, title) => globalThis.startupGate.sendChanged(title), changedTitle);
  await row(page, changedTitle).waitFor();
  await releaseInitial(app, page, true);
  assert.equal(await row(page, changedTitle).isVisible(), true);
  assert.equal(await retryButton(page).isVisible(), false);
  assert.deepEqual(errors, [], 'An older rejection must be handled after a change event supplies the snapshot');
});

test('successful startup still offers first-run setup when setup is incomplete', async (t) => {
  const { app, page } = await launch(t, { empty: true, setupDone: false });
  await releaseInitial(app, page, false);
  await page.getByRole('heading', { name: 'Welcome to AttendWell' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Set up AttendWell' }).isVisible(), true);
  assert.deepEqual(await startupCalls(app), { reads: 1, creates: 0, opens: 0, connectionRequests: 0, connectionsStarted: 0 });
});

test('successful startup still reopens the saved workshop when enabled', async (t) => {
  const { app, page } = await launch(t, { reopen: true });
  await releaseInitial(app, page, false);
  await page.locator('.toolbar').getByText(workshop.title, { exact: true }).waitFor();
  assert.equal((await startupCalls(app)).opens, 1);
});
