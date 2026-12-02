import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { _electron } from 'playwright-core';
import { createHandler, type Config } from '../../server/http-attendance.ts';
import { AttendanceStore } from '../../server/store-attendance.ts';
import { hashOf, newCredential } from '../../tests/device-helpers.ts';
import { fixture } from '../../tests/fixtures-attendance.ts';
import { createFakeRuntime } from '../main/fake-runtime.ts';
import { NamesService, readRegularFile, type NamesServiceDeps } from '../main/names-service.ts';
import { createHttpOrganiser } from '../main/organiser-client.ts';
import type { Result } from '../shared/ipc.ts';
import type { RecoverySheetView } from '../shared/names-model.ts';
import type { RecoveryAction } from './fixtures/recovery-sheet-renderer.tsx';

const closeAfterTest: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of closeAfterTest.splice(0).reverse()) await close();
});

async function recoveryRig(
  readFile?: NamesServiceDeps['readFile'],
  allowCommit?: () => Promise<boolean>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-recovery-sheet-'));
  const path = join(dir, 'register.sqlite');
  const store = new AttendanceStore(path);
  closeAfterTest.push(() => store.close());
  const now = () => Date.parse('2030-01-15T12:50:00Z');
  store.import(fixture, 'test');
  store.initParticipantWindow(60, now());

  // Use the real HTTP handlers on ephemeral loopback ports. Only the desktop runtime shell is fake.
  function listen(config: Omit<Config, 'origin' | 'users' | 'now'>) {
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: async (request) => {
        if (allowCommit && config.localAdmin && new URL(request.url).pathname === '/api/organiser/recovery-import') {
          const { dryRun } = await request.clone().json() as { dryRun: boolean };
          if (!dryRun && !(await allowCommit())) return new Response(null, { status: 503 });
        }
        return handler(request);
      },
    });
    closeAfterTest.push(async () => { await server.stop(true); });
    const handler = createHandler(store, { ...config, origin: server.url.origin, users: {}, now }, dir);
    return server.url;
  }
  const participant = listen({ participantOnly: true });
  const key = randomBytes(32).toString('base64url');
  const organiser = listen({ localAdmin: true, organiserBearer: key, participantOrigin: participant.origin });
  const clientFor = (url: string) => createHttpOrganiser(url, fetch, 8000, () => key);
  const client = clientFor(organiser.origin);
  const runtime = createFakeRuntime({ dataRoot: dir });
  const workshop = await runtime.workshops.create({ title: 'Fictional Recovery Workshop', date: '2030-01-15' });
  await runtime.openWorkshop(workshop.id);
  await runtime.startSession();
  runtime.fake.setService({ state: 'running', organiserUrl: organiser.origin, participantPort: Number(participant.port), participantOrigin: participant.origin });
  const names = new NamesService({ port: runtime, organiser: clientFor, written: async () => undefined, readFile });
  closeAfterTest.push(() => names.close());

  const credential = newCredential();
  async function device(route: string, status: number, data?: unknown): Promise<Response> {
    const response = await fetch(new URL('/device/v1/' + route, participant), {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'X-Attendance-Device-Protocol': '1', 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    expect(response.status).toBe(status);
    return response;
  }
  const { shortCode } = await client.createPairing({ label: 'Fixture iPad' });
  const { deviceId } = await (await device('pair', 201, {
    code: shortCode.replace('-', ''), credentialHash: hashOf(credential),
  })).json() as { deviceId: string };
  const snap = await (await device('roster', 200)).json() as {
    eventId: string; eventCode: string; window: { revision: number };
    people: Array<{ displayName: string; personToken: string; revision: number }>;
  };
  const recordedAt = new Date(now()).toISOString();
  function operation(name: string) {
    const person = snap.people.find((p) => p.displayName === name);
    if (!person) throw new Error('Fixture attendee missing from the device roster: ' + name);
    return {
      opId: crypto.randomUUID(), displayName: name, personToken: person.personToken,
      baseRevision: person.revision, windowRevisionSeen: snap.window.revision, recordedAt,
    };
  }
  const file = (operations: ReturnType<typeof operation>[]) => ({
    format: 'attendance-recovery', version: 1, eventId: snap.eventId, eventCode: snap.eventCode, deviceId,
    exportedAt: recordedAt, operations,
  });
  const filePath = join(dir, 'door.attendance-recovery.json');

  return { names, workshop, path, client, operation, file, filePath, device, eventId: snap.eventId };
}

// Read from a second SQLite connection so the assertions observe committed register state.
function readRegister(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      people: db.query('SELECT id, booking, present, version FROM people ORDER BY id').all() as
        Array<{ id: string; booking: string; present: number; version: number }>,
      operations: db.query('SELECT opId, kind, participantId, outcome, reason FROM operations ORDER BY rowid').all(),
      audit: db.query('SELECT id, verb, participantId FROM audit ORDER BY id').all() as
        Array<{ id: number; verb: string; participantId: string | null }>,
      unmatched: db.query('SELECT opId, reason FROM device_holds ORDER BY id').all(),
    };
  } finally { db.close(); }
}

function sheet(result: Result<RecoverySheetView>) {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function report(result: Result<RecoverySheetView>) {
  const { report } = sheet(result);
  if (!report) throw new Error('Recovery sheet returned no report');
  return report;
}

async function mountRecovery(
  registerPath: string,
  act: (action: RecoveryAction, value?: string) => Promise<Result<RecoverySheetView | null>>,
) {
  const fixtures = join(import.meta.dir, 'fixtures');
  const bundle = await Bun.build({
    entrypoints: [join(fixtures, 'recovery-sheet-renderer.tsx')],
    target: 'browser',
    format: 'iife',
  });
  const profile = join(dirname(registerPath), 'electron');
  mkdirSync(profile);
  const app = await _electron.launch({
    args: [join(fixtures, 'recovery-sheet-window.cjs'), profile, '--use-mock-keychain'],
    timeout: 15_000,
  });
  closeAfterTest.push(() => app.close());
  const page = await app.firstWindow({ timeout: 5_000 });
  page.setDefaultTimeout(5_000);
  expect(await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((window) => window.isVisible()))).toEqual([false]);
  await page.exposeFunction('recoveryAction', act);
  await page.exposeFunction('recoveryBarrier', () => undefined);
  await page.addScriptTag({ content: await bundle.outputs[0]!.text() });
  const dialog = page.getByRole('dialog', { name: 'Import iPad recovery file' });
  return {
    dialog,
    preview: dialog.getByRole('status'),
    alert: dialog.getByRole('alert'),
    choose: dialog.getByRole('button', { name: 'Choose file' }),
    importButton: dialog.getByRole('button', { name: 'Import check-ins' }),
    drop: (filename: string) => dialog.locator('.dropzone').evaluate(async (target, name) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['fixture'], name));
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
      // Cross the same binding channel after dispatch so a drop call cannot arrive after the test inspects it.
      await (window as Window & { recoveryBarrier(): Promise<void> }).recoveryBarrier();
    }, filename),
  };
}

test('a failed replacement clears the mounted preview and refuses its token without writes', async () => {
  const r = await recoveryRig();
  const alex = r.operation('Alex Example');
  const bea = r.operation('Bea Example');
  const badFile = join(dirname(r.filePath), 'broken.attendance-recovery.json');
  const newFile = join(dirname(r.filePath), 'new.attendance-recovery.json');
  writeFileSync(r.filePath, JSON.stringify(r.file([alex])));
  writeFileSync(badFile, '{');
  writeFileSync(newFile, JSON.stringify(r.file([bea])));
  const before = readRegister(r.path);

  let chosen = r.filePath;
  let firstToken: string | undefined;
  const ui = await mountRecovery(r.path, async (action, token) => {
    if (action === 'choose') {
      const preview = await r.names.openRecovery(r.workshop.id, chosen);
      if (preview.ok) firstToken ??= preview.value.token;
      return preview;
    }
    if (action === 'import' && token) return r.names.importRecovery(r.workshop.id, token);
    throw new Error('Unexpected recovery action: ' + action);
  });
  await ui.choose.click();
  await ui.preview.getByText(basename(r.filePath), { exact: true }).waitFor();
  expect(await ui.importButton.isEnabled()).toBe(true);
  if (!firstToken) throw new Error('Expected the first preview to have a token');

  chosen = badFile;
  await ui.choose.click();
  await ui.alert.getByText('This is not an iPad recovery file.', { exact: true }).waitFor();
  expect(await ui.preview.count()).toBe(0);
  expect(await ui.importButton.isEnabled()).toBe(false);
  expect(await r.names.importRecovery(r.workshop.id, firstToken)).toEqual({
    ok: false, error: 'The sheet was closed or changed. Try again.',
  });
  expect(readRegister(r.path)).toEqual(before);

  chosen = newFile;
  await ui.choose.click();
  await ui.preview.getByText(basename(newFile), { exact: true }).waitFor();
  expect(await ui.alert.count()).toBe(0);
  await ui.importButton.click();
  await ui.dialog.getByRole('button', { name: 'Done', exact: true }).waitFor();
  const after = readRegister(r.path);
  expect(after.people.filter((p) => p.present).map((p) => p.id)).toEqual(['b']);
  expect(after.operations).toEqual([
    { opId: bea.opId, kind: 'device-check-in', participantId: 'b', outcome: 'applied', reason: null },
  ]);
  expect(after.audit.filter((row) => row.verb === 'check-in').map((row) => row.participantId)).toEqual(['b']);
  expect(after.unmatched).toEqual([]);
}, 30_000);

test('cancelling the picker leaves the mounted preview and its token importable', async () => {
  const r = await recoveryRig();
  const alex = r.operation('Alex Example');
  writeFileSync(r.filePath, JSON.stringify(r.file([alex])));
  const before = readRegister(r.path);
  let picks = 0;
  let token = '';
  let finishCancellation!: () => void;
  const cancellation = new Promise<void>((resolve) => { finishCancellation = resolve; });
  const ui = await mountRecovery(r.path, async (action, value) => {
    if (action === 'import' && value) {
      expect(value).toBe(token);
      return r.names.importRecovery(r.workshop.id, value);
    }
    if (action === 'choose') {
      if (++picks === 1) {
        const opened = await r.names.openRecovery(r.workshop.id, r.filePath);
        token = sheet(opened).token;
        return opened;
      }
      await cancellation;
      return { ok: true, value: null };
    }
    throw new Error('Unexpected recovery action: ' + action);
  });
  await ui.choose.click();
  await ui.preview.getByText(basename(r.filePath), { exact: true }).waitFor();
  await ui.choose.click();
  try {
    expect(await ui.choose.isEnabled()).toBe(false);
  } finally {
    finishCancellation();
  }
  await ui.choose.and(ui.dialog.locator('button:enabled')).waitFor();
  expect(picks).toBe(2);
  expect(await ui.alert.count()).toBe(0);
  await ui.preview.getByText(basename(r.filePath), { exact: true }).waitFor();
  expect(await ui.importButton.isEnabled()).toBe(true);
  expect(readRegister(r.path)).toEqual(before);
  await ui.importButton.click();
  await ui.dialog.getByRole('button', { name: 'Done', exact: true }).waitFor();
  expect(readRegister(r.path).operations).toEqual([
    { opId: alex.opId, kind: 'device-check-in', participantId: 'a', outcome: 'applied', reason: null },
  ]);
}, 30_000);

test.each([true, false])('a drop during a gated import cannot replace the result (commit accepted: %s)', async (acceptCommit) => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let commitRequests = 0;
  const r = await recoveryRig(undefined, async () => {
    commitRequests += 1;
    entered();
    await gate;
    return acceptCommit;
  });
  const alex = r.operation('Alex Example');
  const bea = r.operation('Bea Example');
  const dropped = 'dropped.attendance-recovery.json';
  writeFileSync(r.filePath, JSON.stringify(r.file([alex])));
  writeFileSync(join(dirname(r.filePath), dropped), JSON.stringify(r.file([bea])));
  const before = readRegister(r.path);

  const drops: string[] = [];
  const ui = await mountRecovery(r.path, async (action, value) => {
    if (action === 'choose') return r.names.openRecovery(r.workshop.id, r.filePath);
    if (action === 'import' && value) return r.names.importRecovery(r.workshop.id, value);
    if (action === 'drop' && value === dropped) {
      drops.push(value);
      return r.names.openRecovery(r.workshop.id, join(dirname(r.filePath), dropped));
    }
    throw new Error('Unexpected recovery action: ' + action);
  });
  await ui.choose.click();
  await ui.preview.getByText(basename(r.filePath), { exact: true }).waitFor();
  try {
    await ui.importButton.click();
    await started;
    expect(await ui.choose.isEnabled()).toBe(false);
    await ui.drop(dropped);
    expect(drops).toEqual([]);
    expect(readRegister(r.path)).toEqual(before);
  } finally {
    release();
  }

  if (acceptCommit) {
    await ui.dialog.getByRole('button', { name: 'Done', exact: true }).waitFor();
  } else {
    await ui.alert.getByText('The register refused that change.', { exact: true }).waitFor();
  }
  await ui.preview.getByText(basename(r.filePath), { exact: true }).waitFor();
  const after = readRegister(r.path);
  expect(commitRequests).toBe(1);
  if (acceptCommit) {
    expect(after.people.filter((p) => p.present).map((p) => p.id)).toEqual(['a']);
    expect(after.operations).toEqual([
      { opId: alex.opId, kind: 'device-check-in', participantId: 'a', outcome: 'applied', reason: null },
    ]);
    expect(after.audit.filter((row) => row.verb === 'check-in').map((row) => row.participantId)).toEqual(['a']);
    expect(after.unmatched).toEqual([]);
  } else {
    expect(after).toEqual(before);
  }

  await ui.drop(dropped);
  await ui.preview.getByText(dropped, { exact: true }).waitFor();
  expect(drops).toEqual([dropped]);
  expect(await ui.alert.count()).toBe(0);
  expect(await ui.importButton.isEnabled()).toBe(true);
  expect(readRegister(r.path)).toEqual(after);
}, 30_000);

test('recovery commit counts a check-in uploaded live after preview as already recorded', async () => {
  const r = await recoveryRig();
  const alex = r.operation('Alex Example');
  const bea = r.operation('Bea Example');
  writeFileSync(r.filePath, JSON.stringify(r.file([alex, bea])));

  const before = readRegister(r.path);
  const opened = await r.names.openRecovery(r.workshop.id, r.filePath);
  const preview = report(opened);
  expect(preview.written).toBe(false);
  expect(preview.counts).toEqual({ recorded: 2, already: 0, review: 0, refused: 0 });
  expect(readRegister(r.path)).toEqual(before);

  const { displayName: _, ...wire } = alex;
  const live = await r.device('operations', 200, { eventId: r.eventId, operations: [wire] });
  expect(await live.json()).toMatchObject({ results: [{ opId: alex.opId, outcome: 'applied' }] });
  expect(readRegister(r.path).people.filter((p) => p.present).map((p) => p.id)).toEqual(['a']);

  const imported = report(await r.names.importRecovery(r.workshop.id, sheet(opened).token));
  expect(imported.written).toBe(true);
  expect(imported.counts).toEqual({ recorded: 1, already: 1, review: 0, refused: 0 });
  expect(imported.rows).toEqual([
    { opId: alex.opId, name: alex.displayName, outcome: 'already' },
    { opId: bea.opId, name: bea.displayName, outcome: 'recorded' },
  ]);

  const reopened = sheet(await r.names.openRecovery(r.workshop.id, r.filePath));
  const replay = report(await r.names.importRecovery(r.workshop.id, reopened.token));
  expect(replay.counts).toEqual({ recorded: 0, already: 2, review: 0, refused: 0 });
  expect(replay.rows).toEqual(imported.rows.map((row) => ({ ...row, outcome: 'already' })));
  const after = readRegister(r.path);
  expect(after.people.filter((p) => p.present).map((p) => p.id)).toEqual(['a', 'b']);
  expect(after.operations).toEqual([
    { opId: alex.opId, kind: 'device-check-in', participantId: 'a', outcome: 'applied', reason: null },
    { opId: bea.opId, kind: 'device-check-in', participantId: 'b', outcome: 'applied', reason: null },
  ]);
  expect(after.audit.filter((row) => row.verb === 'check-in').map((row) => row.participantId)).toEqual(['a', 'b']);
  expect(after.unmatched).toEqual([]);
});

test('recovery commit holds a booking cancelled after preview and records the unchanged booking', async () => {
  const r = await recoveryRig();
  const bea = r.operation('Bea Example');
  const alex = r.operation('Alex Example');
  writeFileSync(r.filePath, JSON.stringify(r.file([bea, alex])));

  const before = readRegister(r.path);
  const opened = await r.names.openRecovery(r.workshop.id, r.filePath);
  const preview = report(opened);
  expect(preview.counts).toEqual({ recorded: 2, already: 0, review: 0, refused: 0 });
  expect(readRegister(r.path)).toEqual(before);

  // A newer booking export cancels Bea's existing, still absent booking.
  const cancellation = {
    source: { kind: 'file' as const, filename: 'newer-fixture.csv', sha256: 'b'.repeat(64) },
    updateBookings: true,
    rows: [{ row: 2, name: bea.displayName, email: 'bea@example.org', status: 'Cancelled' }],
  };
  const plan = (await r.client.addNames(cancellation, true)).plan;
  expect((await r.client.addNames({ ...cancellation, planKey: plan.planKey }, false)).written).toBe(true);
  const revised = readRegister(r.path);
  expect(revised.people).toEqual(before.people.map((p) => p.id === 'b'
    ? { ...p, booking: 'cancelled', version: p.version + 1 }
    : p));
  expect(revised.operations).toEqual([]);

  const held = { opId: bea.opId, name: bea.displayName, outcome: 'review', reason: 'not_on_form', registerReason: 'not-eligible' } as const;
  const imported = report(await r.names.importRecovery(r.workshop.id, sheet(opened).token));
  expect(imported.written).toBe(true);
  expect(imported.counts).toEqual({ recorded: 1, already: 0, review: 1, refused: 0 });
  expect(imported.rows).toEqual([held, { opId: alex.opId, name: alex.displayName, outcome: 'recorded' }]);

  const committed = readRegister(r.path);
  expect(committed.operations).toEqual([
    { opId: bea.opId, kind: 'device-check-in', participantId: 'b', outcome: 'conflict', reason: 'not-eligible' },
    { opId: alex.opId, kind: 'device-check-in', participantId: 'a', outcome: 'applied', reason: null },
  ]);
  expect(committed.people.filter((p) => p.present).map((p) => p.id)).toEqual(['a']);
  expect(committed.unmatched).toEqual([]);
  const roster = await r.client.roster();
  expect(roster.conflicts).toMatchObject([{ participantId: 'b', reason: 'not-eligible', count: 1 }]);

  const reopened = sheet(await r.names.openRecovery(r.workshop.id, r.filePath));
  const replay = report(await r.names.importRecovery(r.workshop.id, reopened.token));
  expect(replay.counts).toEqual({ recorded: 0, already: 1, review: 1, refused: 0 });
  expect(replay.rows).toEqual([held, { opId: alex.opId, name: alex.displayName, outcome: 'already' }]);
  expect((await r.client.roster()).conflicts).toEqual(roster.conflicts);
  const repeated = readRegister(r.path);
  expect(repeated.operations).toEqual(committed.operations);
  expect(repeated.people).toEqual(committed.people);
  expect(repeated.audit.filter((row) => row.verb === 'check-in').map((row) => row.participantId)).toEqual(['a']);
});

test('recovery commit uses the selected file contents even after another file replaces its path', async () => {
  const r = await recoveryRig();
  const checked = r.operation('Alex Example');
  const replacement = r.operation('Bea Example');
  writeFileSync(r.filePath, JSON.stringify(r.file([checked])));
  const opened = await r.names.openRecovery(r.workshop.id, r.filePath);
  const preview = report(opened);
  expect(preview.rows).toEqual([{ opId: checked.opId, name: checked.displayName, outcome: 'recorded' }]);

  renameSync(r.filePath, r.filePath + '.checked');
  writeFileSync(r.filePath, JSON.stringify(r.file([replacement])));

  const imported = report(await r.names.importRecovery(r.workshop.id, sheet(opened).token));
  expect(imported.written).toBe(true);
  expect(imported.rows).toEqual(preview.rows);
  expect(imported.counts).toEqual({ recorded: 1, already: 0, review: 0, refused: 0 });
  const state = readRegister(r.path);
  expect(state.people.filter((p) => p.present).map((p) => p.id)).toEqual(['a']);
  expect(state.operations).toEqual([
    { opId: checked.opId, kind: 'device-check-in', participantId: 'a', outcome: 'applied', reason: null },
  ]);
  expect(state.unmatched).toEqual([]);
});

test('a direct recovery import into a different event refuses the whole file without writes', async () => {
  const source = await recoveryRig();
  const other = await recoveryRig();
  expect(source.eventId).not.toBe(other.eventId);
  const file = source.file([source.operation('Alex Example'), source.operation('Bea Example')]);

  const before = readRegister(other.path);
  await expect(other.client.importRecovery(file, false)).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining('another workshop'),
  });
  expect(readRegister(other.path)).toEqual(before);
});

test('a recovery import accepts only the latest shown file for the open workshop', async () => {
  const r = await recoveryRig();
  const alex = r.operation('Alex Example');
  const bea = r.operation('Bea Example');
  writeFileSync(r.filePath, JSON.stringify(r.file([alex])));
  const first = await r.names.openRecovery(r.workshop.id, r.filePath);
  if (!first.ok) throw new Error(first.error);
  writeFileSync(r.filePath, JSON.stringify(r.file([bea])));
  const current = await r.names.openRecovery(r.workshop.id, r.filePath);
  if (!current.ok) throw new Error(current.error);

  const before = readRegister(r.path);
  expect(await r.names.importRecovery(r.workshop.id, first.value.token)).toMatchObject({ ok: false });
  expect(await r.names.importRecovery('other-workshop', current.value.token)).toMatchObject({ ok: false });
  writeFileSync(r.filePath, JSON.stringify({ ...r.file([alex]), eventId: 'evt_other' }));
  expect(await r.names.openRecovery(r.workshop.id, r.filePath)).toMatchObject({ ok: false, error: expect.stringContaining('another workshop') });
  expect(readRegister(r.path)).toEqual(before);
  expect(await r.names.importRecovery(r.workshop.id, current.value.token)).toMatchObject({ ok: false });
  expect(readRegister(r.path)).toEqual(before);
  writeFileSync(r.filePath, JSON.stringify(r.file([bea])));
  const pickedAgain = sheet(await r.names.openRecovery(r.workshop.id, r.filePath));
  expect(report(await r.names.importRecovery(r.workshop.id, pickedAgain.token)).rows).toEqual([
    { opId: bea.opId, name: bea.displayName, outcome: 'recorded' },
  ]);
});

test('a late read from a closed recovery sheet cannot replace the new sheet’s preview', async () => {
  let releaseOldRead!: () => void;
  const oldRead = new Promise<void>((resolve) => { releaseOldRead = resolve; });
  const oldFilename = 'closed-sheet.attendance-recovery.json';
  const r = await recoveryRig(async (path, max) => {
    if (basename(path) === oldFilename) await oldRead;
    return readRegularFile(path, max);
  });
  const oldPath = join(dirname(r.filePath), oldFilename);
  const oldOperation = r.operation('Alex Example');
  const currentOperation = r.operation('Bea Example');
  writeFileSync(oldPath, JSON.stringify(r.file([oldOperation])));
  writeFileSync(r.filePath, JSON.stringify(r.file([currentOperation])));

  const abandoned = r.names.openRecovery(r.workshop.id, oldPath);
  await r.names.close();
  const current = await r.names.openRecovery(r.workshop.id, r.filePath).finally(releaseOldRead);
  expect(await abandoned).toMatchObject({ ok: false });
  expect(report(current).rows.map((row) => row.opId)).toEqual([currentOperation.opId]);

  const imported = report(await r.names.importRecovery(r.workshop.id, sheet(current).token));
  const state = readRegister(r.path);
  expect({
    reported: imported.rows.map((row) => row.name),
    present: state.people.filter((p) => p.present).map((p) => p.id),
    operations: state.operations,
  }).toEqual({
    reported: [currentOperation.displayName],
    present: ['b'],
    operations: [
      { opId: currentOperation.opId, kind: 'device-check-in', participantId: 'b', outcome: 'applied', reason: null },
    ],
  });
});
