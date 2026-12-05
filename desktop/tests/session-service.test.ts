// The live session against the fake runtime and the fake organiser client: start, the register, pairing, devices, trouble and recovery,
// a new address, end, reopen, quit, and read-only views of other workshops.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { hashOf, newCredential, privacyViolations, participantOrigin, setup as setupPairing } from '../../tests/device-helpers.ts';
import { QrCode } from '../renderer/src/PairSheet.tsx';
// @ts-ignore The existing edge worker is JavaScript.
import { handle as proxyRequest } from '../../cloudflare/worker/_worker.js';
import { createHandler } from '../../server/http-attendance.ts';
import { AttendanceStore } from '../../server/store-attendance.ts';
import { exampleWorkshop, parseWorkshopConfig } from '../../server/workshop-config.ts';
import { participantBase } from '../../src/offline-participant.ts';
import { parseSessionAction } from '../shared/ipc.ts';
import type { QrDrawing } from '../shared/qr-code.ts';
import { createHttpOrganiser, OrganiserError, type OrganiserFactory } from '../main/organiser-client.ts';
import { createFakeRuntime, type FakeRuntime } from '../main/fake-runtime.ts';
import { SessionService, quitPlan } from '../main/session-service.ts';
import { repairsIn, toolbarModel } from '../shared/session-model.ts';
import type { Roster, RosterPerson } from '../shared/register-model.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const T0 = new Date(2026, 9, 30, 14, 0, 0).getTime();
const person = (id: string, name: string, over: Partial<RosterPerson> = {}): RosterPerson => ({
  id, name, email: `${name.toLowerCase().replace(/ /g, '.')}@example.ac.uk`, booking: 'confirmed', present: false, admitted: false, version: 0, updatedAt: null, ...over,
});
const nobodyYet: Roster = {
  participants: [person('p1', 'Aisha Rahman'), person('p2', 'Ben Okoye'), person('p3', 'Marta Silva'), person('p4', 'Dev Patel')],
  conflicts: [],
};
/** The earlier session: Dev Patel was checked in. */
const names: Roster = { participants: nobodyYet.participants.map((p) => (p.id === 'p4' ? { ...p, present: true, version: 1, updatedAt: new Date(2026, 9, 21, 9, 10).toISOString() } : p)), conflicts: [] };

async function setup(opts: { seedNames?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aw-sess-'));
  dirs.push(dir);
  const clock = { ms: T0 };
  const rt: FakeRuntime = createFakeRuntime({ dataRoot: dir, now: () => new Date(clock.ms), seed: ({ title }) => (opts.seedNames === false ? null : title === 'Earlier session' ? names : nobodyYet) });
  const today = await rt.workshops.create({ title: 'Generative AI for Researchers', date: '2026-10-30', startTime: '14:00', endTime: '16:30' });
  const past = await rt.workshops.create({ title: 'Earlier session', date: '2026-10-21', startTime: '09:00', endTime: '10:30' });
  let changes = 0;
  const svc = new SessionService({ port: rt, organiser: rt.fake.organiserFactory, hostName: 'Mac', changed: () => { changes += 1; }, now: () => clock.ms, pollMs: 0 });
  return { rt, svc, clock, today, past, changes: () => changes, dir };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function online(s: Setup): Promise<void> {
  await s.svc.show(s.today.id);
  const r = await s.svc.start();
  expect(r.ok).toBe(true);
  await settle();
  await s.svc.refresh();
}

describe('starting check-in', () => {
  test('a workshop with no session yet is ready, shows its names read-only, and Start check-in opens it', async () => {
    const s = await setup();
    await s.svc.show(s.today.id);
    expect(s.svc.view()).toMatchObject({ phase: 'ready', registerOpen: false });
    expect(s.svc.view().roster!.participants).toHaveLength(4);
    await online(s);
    const v = s.svc.view();
    expect(v).toMatchObject({ phase: 'online', registerOpen: true, workshopId: s.today.id });
    expect(v.devices).not.toBeNull();
    expect(v.addressSince).toBe(new Date(T0).toISOString());
    expect(v.lastAddress).toContain('trycloudflare.com');
  });
  test('a tunnel that fails leaves the register running for the organiser, in trouble, and Retry connection recovers', async () => {
    const s = await setup();
    s.rt.fake.failNextTunnel('blocked-by-network', 'blocked');
    await s.svc.show(s.today.id);
    await s.svc.start();
    await settle();
    expect(s.svc.view()).toMatchObject({ phase: 'trouble', registerOpen: true });
    expect(s.svc.view().failedAt).not.toBeNull();
    expect((await s.svc.pairOpen()).ok).toBe(false);
    expect((await s.svc.mark('p1', true)).ok).toBe(true);
    expect((await s.svc.retry()).ok).toBe(true);
    await settle();
    expect(s.svc.view().phase).toBe('online');
    expect(s.svc.view().failedAt).toBeNull();
  });
  test('starting twice is refused in plain words', async () => {
    const s = await setup();
    await online(s);
    expect(await s.svc.start()).toEqual({ ok: false, error: 'Check-in is already open.' });
  });
});

describe('the register on the laptop', () => {
  test('mark present, then undo', async () => {
    const s = await setup();
    await online(s);
    expect((await s.svc.mark('p1', true)).ok).toBe(true);
    expect(s.svc.view().roster!.participants.find((p) => p.id === 'p1')).toMatchObject({ present: true, version: 1, updatedAt: new Date(T0).toISOString() });
    expect(s.svc.view().canUndo).toBe(true);
    expect((await s.svc.undoLast()).ok).toBe(true);
    expect(s.svc.view().roster!.participants.find((p) => p.id === 'p1')!.present).toBe(false);
    expect(s.svc.view().canUndo).toBe(false);
    expect(await s.svc.undoLast()).toEqual({ ok: false, error: 'There is nothing to undo.' });
  });
  test('a walk-in is added on the laptop and marked here at once; a duplicate name is refused with the register\'s words', async () => {
    const s = await setup();
    await online(s);
    expect((await s.svc.addPerson({ name: '  Tomasz   Kowalski ', email: '', markHere: true })).ok).toBe(true);
    const t = s.svc.view().roster!.participants.find((p) => p.name === 'Tomasz Kowalski')!;
    expect(t).toMatchObject({ present: true, email: '' });
    expect(t.id.startsWith('manual-')).toBe(true);
    const dup = await s.svc.addPerson({ name: 'tomasz kowalski', email: '', markHere: false });
    expect(dup).toEqual({ ok: false, error: 'That name is already in the register. Check the existing record first.' });
    expect((await s.svc.addPerson({ name: 'No Mark', email: 'bad address', markHere: false })).ok).toBe(false);
    expect(s.svc.view().roster!.participants.some((p) => p.name === 'No Mark')).toBe(false);
  });
  test('a held check-in is resolved with Check in or Keep not checked in', async () => {
    const s = await setup();
    await online(s);
    const reg = s.rt.fake.register(s.today.id);
    reg.simulateHeldCheckIn('p3');
    reg.simulateHeldCheckIn('p2', 'duplicate-name');
    await s.svc.refresh();
    expect(s.svc.view().roster!.conflicts).toHaveLength(2);
    expect((await s.svc.resolve('p3', 'check-in')).ok).toBe(true);
    expect((await s.svc.resolve('p2', 'dismiss')).ok).toBe(true);
    const r = s.svc.view().roster!;
    expect(r.conflicts).toEqual([]);
    expect(r.participants.find((p) => p.id === 'p3')!.present).toBe(true);
    expect(r.participants.find((p) => p.id === 'p2')!.present).toBe(false);
  });
  test('a change on a record someone else changed shows the register as it is now, and says why', async () => {
    const s = await setup();
    await online(s);
    const reg = s.rt.fake.register(s.today.id);
    reg.people.find((p) => p.id === 'p1')!.version = 5; // changed behind the window's back
    const r = await s.svc.mark('p1', true);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.error).toContain('another facilitator');
    expect(s.svc.view().roster!.participants.find((p) => p.id === 'p1')!.version).toBe(5);
    expect(s.svc.view().canUndo).toBe(false);
  });
  test('a register that stops answering is reported and the last roster stays on screen', async () => {
    const s = await setup();
    await online(s);
    s.rt.fake.register(s.today.id).failNext = new OrganiserError('The register did not answer. Check the connection panel, then try again.', 0);
    await s.svc.refresh();
    expect(s.svc.view().rosterError).toContain('did not answer');
    expect(s.svc.view().roster!.participants).toHaveLength(4);
    expect(s.svc.view().registerOpen).toBe(false);
    await s.svc.refresh();
    expect(s.svc.view().rosterError).toBeNull();
  });
  test('nothing changes while check-in is closed', async () => {
    const s = await setup();
    await s.svc.show(s.today.id);
    expect(await s.svc.mark('p1', true)).toEqual({ ok: false, error: 'Check-in is not open. Reopen check-in to change the register.' });
    expect((await s.svc.addPerson({ name: 'X Y', email: '', markHere: false })).ok).toBe(false);
  });
});

describe('pairing', () => {
  test('a new code, then the iPad pairs: the sheet moves from waiting to paired and the device is in the list', async () => {
    const s = await setup();
    await online(s);
    expect((await s.svc.pairOpen({ label: 'Door iPad' })).ok).toBe(true);
    let st = s.svc.view().pairing;
    expect(st.phase).toBe('open');
    if (st.phase === 'open') expect(st.offer).toMatchObject({ label: 'Door iPad', targetDeviceId: null, qrPayload: expect.stringContaining('/pair#v=1&code=') });
    s.clock.ms += 20_000;
    s.rt.fake.register(s.today.id).simulatePaired();
    await s.svc.refresh();
    st = s.svc.view().pairing;
    expect(st).toMatchObject({ phase: 'paired', device: { label: 'Door iPad' }, repaired: false });
    expect(s.svc.view().devices!.devices.map((d) => d.label)).toEqual(['Door iPad']);
  });
  test('the name typed on the sheet is applied to the iPad when it pairs', async () => {
    const s = await setup();
    await online(s);
    await s.svc.pairOpen();
    s.svc.setPairLabel('Side door');
    s.rt.fake.register(s.today.id).simulatePaired();
    await s.svc.refresh();
    expect(s.svc.view().devices!.devices.map((d) => d.label)).toEqual(['Side door']);
    expect(s.svc.view().pairing).toMatchObject({ phase: 'paired', device: { label: 'Side door' } });
    expect(s.svc.view().pairLabel).toBeNull();
  });
  test('wrong codes pause the open pairing and the sheet follows; a new code starts afresh', async () => {
    const s = await setup();
    await online(s);
    await s.svc.pairOpen();
    s.rt.fake.register(s.today.id).simulateWrongCodes(5);
    await s.svc.refresh();
    const st = s.svc.view().pairing;
    expect(st.phase === 'open' && st.info).toMatchObject({ state: 'paused', wrongAttempts: 5 });
    expect((await s.svc.pairNew()).ok).toBe(true);
    await s.svc.refresh();
    const again = s.svc.view().pairing;
    expect(again.phase === 'open' && again.info).toMatchObject({ state: 'waiting', wrongAttempts: 0 });
  });
  test('a code left alone for five minutes shows as expired', async () => {
    const s = await setup();
    await online(s);
    await s.svc.pairOpen();
    s.clock.ms += 301_000;
    await s.svc.refresh();
    const st = s.svc.view().pairing;
    expect(st.phase === 'open' && st.info?.state).toBe('expired');
  });
  test('closing the sheet cancels a code that is still open, so nothing pairs unseen', async () => {
    const s = await setup();
    await online(s);
    await s.svc.pairOpen();
    await s.svc.closePairing();
    const reg = s.rt.fake.register(s.today.id);
    expect(reg.log.some((l) => l.startsWith('cancel-pairing'))).toBe(true);
    expect(s.svc.view().pairing.phase).toBe('idle');
    expect(() => reg.simulatePaired()).toThrow();
  });
  test('Pair again for one row keeps the row: same device, no new name, the old credential would stop', async () => {
    const s = await setup();
    await online(s);
    const reg = s.rt.fake.register(s.today.id);
    await s.svc.pairOpen({ label: 'Door iPad' });
    reg.simulatePaired();
    await s.svc.refresh();
    const id = s.svc.view().devices!.devices[0]!.id;
    await s.svc.closePairing();
    s.clock.ms += 60_000;
    expect((await s.svc.pairOpen({ targetDeviceId: id, label: 'ignored' })).ok).toBe(true);
    const open = s.svc.view().pairing;
    expect(open.phase === 'open' && open.offer).toMatchObject({ targetDeviceId: id, label: 'Door iPad' });
    s.clock.ms += 10_000;
    reg.simulatePaired();
    await s.svc.refresh();
    expect(s.svc.view().pairing).toMatchObject({ phase: 'paired', repaired: true, device: { id } });
    expect(s.svc.view().devices!.devices).toHaveLength(1);
  });
  test('pairing is refused unless the connection is online, with the register unchanged', async () => {
    const s = await setup();
    await s.svc.show(s.today.id);
    expect((await s.svc.pairOpen()).ok).toBe(false);
    expect(s.svc.view().pairing.phase).toBe('idle');
  });
  test('a register that refuses the code shows the error state with its reason', async () => {
    const s = await setup();
    await online(s);
    s.rt.fake.register(s.today.id).failNext = new OrganiserError('Turn on the participant link first: the iPad pairs through it.', 409);
    expect((await s.svc.pairOpen()).ok).toBe(false);
    expect(s.svc.view().pairing).toMatchObject({ phase: 'error', message: 'Turn on the participant link first: the iPad pairs through it.' });
  });
});

describe('pairing after a failed or abandoned attempt', () => {
  /** A service whose organiser client holds createPairing or devices() until the test lets them go. */
  async function held(s: Setup, lines: string[] = []) {
    const gates: { pairing?: () => void; devices?: () => void; cancel?: () => void } = {};
    const hold = { pairing: false, devices: false, cancel: false };
    const organiser: OrganiserFactory = (url) => {
      const c = s.rt.fake.organiserFactory(url);
      return new Proxy(c, {
        get(target, prop) {
          const v = Reflect.get(target, prop, target);
          if (prop === 'createPairing' && hold.pairing) return async (input: { label?: string }) => { await new Promise<void>((r) => { gates.pairing = r; }); return target.createPairing(input); };
          if (prop === 'cancelPairing' && hold.cancel) return async (id: string) => { await target.cancelPairing(id); await new Promise<void>((r) => { gates.cancel = r; }); };
          // The list is read now, and answered when the test lets it go: a list from before the code was issued.
          if (prop === 'devices' && hold.devices) return async () => { const list = await target.devices(); await new Promise<void>((r) => { gates.devices = r; }); return list; };
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    };
    s.svc.dispose();
    const svc = new SessionService({ port: s.rt, organiser, hostName: 'Mac', changed: () => {}, now: () => s.clock.ms, pollMs: 0, log: (l) => lines.push(l) });
    await svc.show(s.today.id);
    expect((await svc.start()).ok).toBe(true);
    await settle();
    await svc.refresh();
    return { svc, gates, hold, lines };
  }
  const until = async (ok: () => boolean): Promise<void> => { for (let i = 0; i < 50 && !ok(); i += 1) await settle(); expect(ok()).toBe(true); };

  test('a code that fails can be asked for again, and the second one is live', async () => {
    const s = await setup();
    await online(s);
    s.rt.fake.register(s.today.id).failNext = new OrganiserError('The register did not answer. Check the connection panel, then try again.', 0);
    expect((await s.svc.pairOpen()).ok).toBe(false);
    expect(s.svc.view().pairing.phase).toBe('error');
    expect((await s.svc.pairNew()).ok).toBe(true);
    await s.svc.refresh();
    const st = s.svc.view().pairing;
    expect(st.phase === 'open' && st.info?.state).toBe('waiting');
  });
  test('a sheet closed while its code is shown does not block the next one: Pair an iPad shows a new live code', async () => {
    const s = await setup();
    await online(s);
    await s.svc.pairOpen();
    const first = s.svc.view().pairing;
    await s.svc.closePairing();
    expect((await s.svc.pairOpen()).ok).toBe(true);
    await s.svc.refresh();
    const next = s.svc.view().pairing;
    expect(next.phase === 'open' && first.phase === 'open' && next.offer.sessionId !== first.offer.sessionId).toBe(true);
    expect(next.phase === 'open' && next.info?.state).toBe('waiting');
    s.rt.fake.register(s.today.id).simulatePaired();
    await s.svc.refresh();
    expect(s.svc.view().pairing.phase).toBe('paired');
  });
  test('an old close response preserves a newer pairing sheet and the newer code can still be cancelled', async () => {
    const s = await setup();
    const h = await held(s);
    expect((await h.svc.pairOpen()).ok).toBe(true);
    h.hold.cancel = true;
    const closing = h.svc.closePairing();
    await until(() => h.gates.cancel !== undefined);
    expect((await h.svc.pairOpen({ label: 'New door' })).ok).toBe(true);
    const newer = h.svc.view().pairing;
    expect(newer.phase).toBe('open');
    h.gates.cancel!();
    await closing;
    expect(h.svc.view().pairing).toEqual(newer);
    h.hold.cancel = false;
    await h.svc.closePairing();
    expect(h.svc.view().pairing.phase).toBe('idle');
    expect(() => s.rt.fake.register(s.today.id).simulatePaired()).toThrow();
    h.svc.dispose();
  });
  test('a sheet closed while its code is still being made: the late code is cancelled and the sheet stays closed', async () => {
    const s = await setup();
    const h = await held(s);
    h.hold.pairing = true;
    const asked = h.svc.pairOpen();
    await until(() => h.gates.pairing !== undefined);
    expect(h.svc.view().pairing.phase).toBe('issuing');
    await h.svc.closePairing();
    h.gates.pairing!();
    expect((await asked).ok).toBe(true);
    expect(h.svc.view().pairing.phase).toBe('idle');
    const reg = s.rt.fake.register(s.today.id);
    expect(reg.log.some((l) => l.startsWith('cancel-pairing'))).toBe(true);
    expect(() => reg.simulatePaired()).toThrow();
    // And the next attempt works.
    h.hold.pairing = false;
    expect((await h.svc.pairOpen()).ok).toBe(true);
    expect(h.svc.view().pairing.phase).toBe('open');
  });
  test('a device list read before the code was issued does not mark the new code as expired', async () => {
    const s = await setup();
    const h = await held(s);
    h.hold.devices = true;
    const poll = h.svc.refresh();
    await until(() => h.gates.devices !== undefined);
    h.hold.devices = false;
    expect((await h.svc.pairOpen()).ok).toBe(true);
    h.gates.devices!();
    await poll;
    const st = h.svc.view().pairing;
    expect(st.phase === 'open' && st.gone).toBe(false);
    await h.svc.refresh();
    const after = h.svc.view().pairing;
    expect(after.phase === 'open' && after.info?.state).toBe('waiting');
  });
  test('failed actions and pairing steps go to the log in plain words, never with the code', async () => {
    const s = await setup();
    const lines: string[] = [];
    const h = await held(s, lines);
    expect((await h.svc.pairOpen({ label: 'Door iPad' })).ok).toBe(true);
    const st = h.svc.view().pairing;
    const code = st.phase === 'open' ? st.offer.shortCode : '';
    s.rt.fake.register(s.today.id).simulatePaired();
    await h.svc.refresh();
    s.rt.fake.register(s.today.id).failNext = new OrganiserError('The register did not answer. Check the connection panel, then try again.', 0);
    expect((await h.svc.pairOpen()).ok).toBe(false);
    expect(await h.svc.start()).toEqual({ ok: false, error: 'Check-in is already open.' });
    expect(lines).toContain('Pair an iPad: Door iPad paired.');
    expect(lines.some((l) => l.startsWith('Pair an iPad: a code is shown, valid until '))).toBe(true);
    expect(lines).toContain('Pair an iPad failed: The register did not answer. Check the connection panel, then try again.');
    expect(code).not.toBe('');
    expect(lines.join('\n')).not.toContain(code);
    expect(lines.join('\n')).not.toContain(code.replace('-', ''));
  });
  test('a check-in that cannot start is logged with the reason the window shows', async () => {
    const s = await setup();
    const lines: string[] = [];
    s.svc.dispose();
    const svc = new SessionService({ port: s.rt, organiser: s.rt.fake.organiserFactory, hostName: 'Mac', changed: () => {}, now: () => s.clock.ms, pollMs: 0, log: (l) => lines.push(l) });
    await svc.show(s.today.id);
    const start = s.rt.startSession;
    s.rt.startSession = async () => { throw new Error('The register could not start. Try again.'); };
    expect(await svc.start()).toEqual({ ok: false, error: 'The register could not start. Try again.' });
    s.rt.startSession = start;
    expect(lines).toEqual(['Start check-in failed: The register could not start. Try again.']);
    expect((await svc.pairOpen()).ok).toBe(false);
    expect(lines[1]).toBe('Pair an iPad refused: Pairing needs the connection to be online.');
  });
});

describe('devices', () => {
  async function withDevice(s: Setup): Promise<string> {
    await online(s);
    const reg = s.rt.fake.register(s.today.id);
    await s.svc.pairOpen({ label: 'Door iPad' });
    const d = reg.simulatePaired();
    reg.simulateHeartbeat(d.id, { reportedPending: 3 });
    await s.svc.closePairing();
    await s.svc.refresh();
    return d.id;
  }
  test('rename, and revoke (the row stays, marked revoked)', async () => {
    const s = await setup();
    const id = await withDevice(s);
    expect((await s.svc.rename(id, 'Front desk')).ok).toBe(true);
    expect(s.svc.view().devices!.devices[0]!.label).toBe('Front desk');
    expect((await s.svc.rename(id, 'a@b')).ok).toBe(false);
    expect((await s.svc.revoke(id)).ok).toBe(true);
    expect(s.svc.view().devices!.devices[0]).toMatchObject({ status: 'revoked', reportedPending: 3 });
  });
  test('a check-in that matched nobody is listed and can be dismissed', async () => {
    const s = await setup();
    await withDevice(s);
    s.rt.fake.register(s.today.id).holds.push({ id: 7, opId: 'op-1', deviceId: null, deviceLabel: 'Door iPad', reason: 'unknown_person', recordedAt: null, receivedAt: null });
    await s.svc.refresh();
    expect(s.svc.view().devices!.unmatchedCheckIns).toHaveLength(1);
    expect((await s.svc.dismissHold(7)).ok).toBe(true);
    expect(s.svc.view().devices!.unmatchedCheckIns).toHaveLength(0);
    expect((await s.svc.dismissHold(7)).ok).toBe(false);
  });
  test('after the address changes, the iPad paired earlier needs pairing again; pairing it again clears that', async () => {
    const s = await setup();
    const id = await withDevice(s);
    expect(repairsIn(s.svc.view())).toEqual([]);
    s.clock.ms += 60_000;
    s.rt.fake.changeOrigin();
    await settle();
    await s.svc.refresh();
    const v = s.svc.view();
    expect(v.addressChangedAt).toBe(new Date(s.clock.ms).toISOString());
    expect(repairsIn(v).map((d) => d.id)).toEqual([id]);
    s.clock.ms += 5_000;
    await s.svc.pairOpen({ targetDeviceId: id });
    s.rt.fake.register(s.today.id).simulatePaired();
    await s.svc.refresh();
    expect(repairsIn(s.svc.view())).toEqual([]);
  });
});

describe('ending and reopening check-in', () => {
  test('End check-in closes the address, keeps the register, and shows the closed summary source', async () => {
    const s = await setup();
    await online(s);
    await s.svc.mark('p1', true);
    await s.svc.addPerson({ name: 'Walk In', email: '', markHere: true });
    await s.svc.pairOpen();
    s.clock.ms += 90_000;
    const r = await s.svc.end();
    expect(r).toEqual({ ok: true, value: { leftovers: [] } });
    await settle();
    const v = s.svc.view();
    expect(v).toMatchObject({ phase: 'closed', registerOpen: false, closedAt: new Date(s.clock.ms).toISOString(), pairing: { phase: 'idle' } });
    expect(v.runtime.session).toBe('idle');
    expect(v.roster!.participants.filter((p) => p.present).map((p) => p.name).sort()).toEqual(['Aisha Rahman', 'Walk In']);
    expect((await s.rt.workshops.list()).today[0]!.attended).toBe(2);
    expect((await s.svc.mark('p2', true)).ok).toBe(false);
    expect((await s.svc.end()).ok).toBe(false);
  });
  test('Reopen check-in starts again with a new address, and everything marked before is still there', async () => {
    const s = await setup();
    await online(s);
    await s.svc.mark('p1', true);
    const first = s.svc.view().lastAddress;
    await s.svc.end();
    await settle();
    s.clock.ms += 600_000;
    expect((await s.svc.start()).ok).toBe(true);
    await settle();
    await s.svc.refresh();
    const v = s.svc.view();
    expect(v).toMatchObject({ phase: 'online', closedAt: null });
    expect(v.lastAddress).not.toBe(first);
    expect(v.addressSince).toBe(new Date(s.clock.ms).toISOString());
    expect(v.roster!.participants.find((p) => p.id === 'p1')!.present).toBe(true);
  });
  test('a register ended by the runtime itself (not from here) is picked up as closed', async () => {
    const s = await setup();
    await online(s);
    await s.svc.mark('p2', true);
    await s.rt.endSession();
    await settle();
    expect(s.svc.view()).toMatchObject({ phase: 'closed', registerOpen: false });
    expect(s.svc.view().roster!.participants.find((p) => p.id === 'p2')!.present).toBe(true);
  });
  test('quit asks only while check-in is open', async () => {
    const s = await setup();
    expect(quitPlan(s.rt.status.get())).toBe('quit');
    await online(s);
    expect(quitPlan(s.rt.status.get())).toBe('confirm');
    await s.svc.end();
    expect(quitPlan(s.rt.status.get())).toBe('quit');
  });
});

describe('check-in on the iPad (the participant window)', () => {
  test('Start check-in opens it until the end time plus half an hour, even when an earlier window has run out', async () => {
    const s = await setup();
    const reg = s.rt.fake.register(s.today.id);
    // Yesterday's 30-minute window, long expired.
    reg.win = { openedAt: T0 - 86_400_000, closesAt: T0 - 86_400_000 + 1_800_000, closedEarly: false };
    await online(s);
    await settle();
    expect(reg.log).toContain('window open 180');
    expect(s.svc.view().window).toMatchObject({ open: true, closesAt: T0 + 180 * 60_000 });
  });
  test('a window already open for longer is left alone', async () => {
    const s = await setup();
    const reg = s.rt.fake.register(s.today.id);
    reg.win = { openedAt: T0, closesAt: T0 + 300 * 60_000, closedEarly: false };
    await online(s);
    await settle();
    expect(reg.log.filter((l) => l.startsWith('window open'))).toEqual([]);
    expect(s.svc.view().window!.closesAt).toBe(T0 + 300 * 60_000);
  });
  test('close, extend and open from the rail; a register restart keeps a deliberate close', async () => {
    const s = await setup();
    await online(s);
    await settle();
    const reg = s.rt.fake.register(s.today.id);
    expect((await s.svc.setWindow('extend')).ok).toBe(true);
    expect(s.svc.view().window!.closesAt).toBe(T0 + 210 * 60_000);
    expect((await s.svc.setWindow('close')).ok).toBe(true);
    expect(s.svc.view().window).toMatchObject({ open: false, closedEarly: true });
    // The tunnel restarts with the register (a new organiser address): the close stands.
    s.rt.fake.changeOrigin();
    await settle(); await settle();
    await s.svc.refresh();
    expect(reg.log.filter((l) => l.startsWith('window open'))).toEqual(['window open 180', 'window open 210']);
    expect(s.svc.view().window).toMatchObject({ open: false, closedEarly: true });
    s.clock.ms += 60 * 60_000;
    expect((await s.svc.setWindow('open')).ok).toBe(true);
    expect(s.svc.view().window).toMatchObject({ open: true, closesAt: T0 + 180 * 60_000 });
  });
  test('Reopen check-in opens it again after an organiser closed it', async () => {
    const s = await setup();
    await online(s);
    await settle();
    await s.svc.setWindow('close');
    await s.svc.end();
    await settle();
    expect(s.svc.view().window).toBeNull();
    s.clock.ms += 10 * 60_000;
    expect((await s.svc.start()).ok).toBe(true);
    await settle(); await settle();
    expect(s.svc.view().window).toMatchObject({ open: true, closesAt: T0 + 180 * 60_000 });
  });
  test('a failed open is shown on the session screen and Reopen check-in tries again', async () => {
    const s = await setup();
    const reg = s.rt.fake.register(s.today.id);
    reg.win = { openedAt: T0 - 86_400_000, closesAt: T0 - 86_400_000 + 1_800_000, closedEarly: false };
    reg.failNext = new OrganiserError('The register did not answer.', 0);
    await s.svc.show(s.today.id);
    const started = await s.svc.start();
    await settle(); await settle();
    // Check-in itself is open; the window is not, and the organiser is told, either by Start or on the screen.
    expect(s.svc.view().phase).toBe('online');
    expect(s.svc.view().windowError).toContain('could not be opened');
    if (!started.ok) expect(started.error).toContain('could not be opened');
    expect(toolbarModel(s.svc.view().phase, s.svc.view().windowError !== null).reopen).toBe(true);
    expect(reg.log.filter((l) => l.startsWith('window open'))).toEqual([]);
    // Reopen again: this time it opens.
    expect((await s.svc.start()).ok).toBe(true);
    expect(reg.log).toContain('window open 180');
    expect(s.svc.view()).toMatchObject({ windowError: null, window: { open: true, closesAt: T0 + 180 * 60_000 } });
    expect(toolbarModel(s.svc.view().phase, false).reopen).toBe(false);
    expect(await s.svc.start()).toEqual({ ok: false, error: 'Check-in is already open.' });
  });
  test('the controls need the register: before check-in starts they are refused', async () => {
    const s = await setup();
    await s.svc.show(s.today.id);
    expect((await s.svc.setWindow('open')).ok).toBe(false);
    expect(s.svc.view().window).toBeNull();
  });
});

describe('other workshops', () => {
  test('keeps the second workshop roster when the first register read finishes last', async () => {
    const s = await setup();
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const readRegister = s.rt.readRegister;
    s.rt.readRegister = async (id) => {
      if (id === s.today.id) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      return readRegister(id);
    };
    const first = s.svc.show(s.today.id);
    try {
      await firstEntered.promise;
      expect(await s.svc.show(s.past.id)).toEqual({ ok: true });
      expect(s.svc.view()).toMatchObject({ workshopId: s.past.id, phase: 'past', roster: names });
    } finally {
      releaseFirst.resolve();
      await first;
    }
    expect(s.svc.view()).toMatchObject({ workshopId: s.past.id, phase: 'past', roster: names });
  });
  test('keeps a past register read-only when a live open and check-in finish late', async () => {
    const s = await setup();
    await online(s);
    const live = s.rt.status.get();
    const pastFile = join(s.rt.workshopFolder(s.past.id), 'register.json');
    const pastBytes = readFileSync(pastFile);

    const marking = Promise.withResolvers<void>();
    const releaseMark = Promise.withResolvers<void>();
    const register = s.rt.fake.register(s.today.id);
    const setAttendance = register.setAttendance.bind(register);
    register.setAttendance = async (...args) => {
      const roster = await setAttendance(...args);
      marking.resolve();
      await releaseMark.promise;
      return roster;
    };

    const opening = Promise.withResolvers<void>();
    const releaseOpen = Promise.withResolvers<void>();
    const list = s.rt.workshops.list;
    let held = false;
    s.rt.workshops.list = async (opts) => {
      const workshops = await list(opts);
      if (!held) {
        held = true;
        opening.resolve();
        await releaseOpen.promise;
      }
      return workshops;
    };
    const pastView = { workshopId: s.past.id, phase: 'past', registerOpen: false, otherLive: true, roster: names };

    const mark = s.svc.mark('p1', true);
    const first = s.svc.show(s.today.id);
    try {
      await Promise.all([marking.promise, opening.promise]);
      expect(await s.svc.show(s.past.id)).toEqual({ ok: true });
      expect(s.svc.view()).toMatchObject(pastView);
      releaseOpen.resolve();
      await first;
      expect(s.svc.view()).toMatchObject(pastView);
    } finally {
      releaseOpen.resolve();
      releaseMark.resolve();
      await Promise.all([mark, first]);
    }

    expect(await mark).toEqual({ ok: true });
    expect(s.svc.view()).toMatchObject({ ...pastView, canUndo: false });
    expect(s.rt.status.get()).toEqual(live);
    expect(s.rt.fake.starts()).toBe(1);

    expect(await s.svc.show(s.today.id)).toEqual({ ok: true });
    await s.svc.refresh();
    expect(s.svc.view().roster?.participants.find((p) => p.id === 'p1')).toMatchObject({ present: true, version: 1 });
    expect((await s.svc.end()).ok).toBe(true);
    const saved: Roster = JSON.parse(readFileSync(join(s.rt.workshopFolder(s.today.id), 'register.json'), 'utf8'));
    expect(saved.participants.find((p) => p.id === 'p1')).toMatchObject({ present: true, version: 1 });
    expect(readFileSync(pastFile)).toEqual(pastBytes);
  });
  test('a past workshop is read-only from the library, with no connection to the register', async () => {
    const s = await setup();
    await s.svc.show(s.past.id);
    expect(s.svc.view()).toMatchObject({ phase: 'past', registerOpen: false, workshopId: s.past.id });
    expect(s.svc.view().roster!.participants).toHaveLength(4);
    expect(s.rt.fake.register(s.past.id).log).toEqual([]);
  });
  test('while one workshop is open for check-in another can be looked at but not started', async () => {
    const s = await setup();
    await online(s);
    await s.svc.show(s.past.id);
    expect(s.svc.view()).toMatchObject({ phase: 'past', otherLive: true, registerOpen: false });
    expect(await s.svc.start()).toEqual({ ok: false, error: "Another workshop's check-in is open. End it first." });
    await s.svc.show(s.today.id);
    expect(s.svc.view()).toMatchObject({ phase: 'online', registerOpen: true, otherLive: false });
  });
  test('leaving the screen keeps check-in running', async () => {
    const s = await setup();
    await online(s);
    await s.svc.leave();
    expect(s.rt.status.get().session).toBe('running');
    expect(s.svc.view().workshopId).toBeNull();
  });
  test('a workshop with no names yet has an empty register, not an error', async () => {
    const s = await setup({ seedNames: false });
    await s.svc.show(s.today.id);
    expect(s.svc.view().roster).toEqual({ participants: [], conflicts: [] });
    expect(s.svc.view().rosterError).toBeNull();
  });
});

describe('quit plan', () => {
  test('every runtime state', () => {
    const base = { workshopId: 'w', service: { state: 'off' as const }, tunnel: { state: 'off' as const } };
    expect(quitPlan({ ...base, session: 'idle' })).toBe('quit');
    for (const session of ['starting', 'running', 'ending'] as const) expect(quitPlan({ ...base, session })).toBe('confirm');
  });
});

test('the participant shortcut follows only the current workshop and its live participant listener', async () => {
  const { rt, svc } = await setup({ seedNames: false });
  const workshop = await rt.workshops.create({ title: 'Lantern Gear Lab', date: '2026-10-30' });
  const other = await rt.workshops.create({ title: 'Papercraft Telescopes', date: '2026-10-30' });
  try {
    await svc.show(workshop.id);
    expect(svc.participantShortcutUrl(workshop.id)).toBeNull();

    rt.fake.failNextTunnel('no-internet');
    expect(await svc.start()).toEqual({ ok: true });
    expect(svc.participantShortcutUrl(workshop.id)).toBeNull();

    expect(await svc.retry()).toEqual({ ok: true });
    const { service, tunnel } = rt.status.get();
    if (service.state !== 'running' || tunnel.state !== 'online') throw new Error('Expected the running fixture');
    expect(svc.participantShortcutUrl(workshop.id)).toBe(tunnel.url + '/check-in');

    const first = 'https://check-in.example.org/lantern-lab';
    const next = 'https://replacement.example.org/lantern-lab';
    const setBase = (url: string) => {
      rt.fake.setTunnel({ state: 'online', url });
      rt.fake.setService({ ...service, participantOrigin: url });
    };
    setBase(first);
    expect(svc.participantShortcutUrl(workshop.id)).toBe(first + '/');

    rt.fake.setTunnel({ state: 'online', url: next });
    expect(svc.participantShortcutUrl(workshop.id)).toBeNull();
    rt.fake.setService({ ...service, participantOrigin: next });
    expect(svc.participantShortcutUrl(workshop.id)).toBe(next + '/');

    for (const invalid of [
      'broken',
      'http://check-in.example.org/lantern-lab',
      'https://127.0.0.1/lantern-lab',
      'https://localhost/lantern-lab',
      'https://check-in.example.org@organiser.example.net/lantern-lab',
      first + '?',
      first + '#',
      first + '?code=example',
      first + '#v=1&code=example',
      'https://check-in.example.org/other/../lantern-lab',
      'https://check-in.example.org/api/roster',
      'https://check-in.example.org/s/lantern-lab',
      'https://check-in.example.org/pair',
    ]) {
      setBase(invalid);
      expect(svc.participantShortcutUrl(workshop.id)).toBeNull();
    }
    const organiserOrigin = 'https://organiser.example.org';
    rt.fake.setTunnel({ state: 'online', url: organiserOrigin });
    rt.fake.setService({ ...service, organiserUrl: organiserOrigin, participantOrigin: organiserOrigin });
    expect(svc.participantShortcutUrl(workshop.id)).toBeNull();

    setBase(next + '/');
    expect(svc.participantShortcutUrl(workshop.id)).toBe(next + '/');
    await svc.show(other.id);
    expect(svc.participantShortcutUrl(workshop.id)).toBeNull();
    expect(svc.participantShortcutUrl(other.id)).toBeNull();
    await svc.show(workshop.id);
    expect(svc.participantShortcutUrl(workshop.id)).toBe(next + '/');
    expect((await svc.end()).ok).toBe(true);
    expect(svc.participantShortcutUrl(workshop.id)).toBeNull();
  } finally {
    svc.dispose();
  }
});


// Decode the actual rendered QR with an independent scanner when it is available.
const zbar = Bun.which('zbarimg');
function decodeQr(svg: string): string {
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: 480 } }).render().asPng();
  const scan = Bun.spawnSync([zbar!, '--nodisplay', '--quiet', '--raw', '-'], { stdin: png });
  if (scan.exitCode !== 0) throw new Error('The QR image could not be decoded.');
  return scan.stdout.toString().trimEnd();
}

function decodeDrawing({ size, path }: QrDrawing): string {
  return decodeQr(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#111"/></svg>`);
}

test.skipIf(zbar === null)('the browser QR decodes to the participant URL, while the pairing QR still pairs one device', async () => {
  const s = await setup({ seedNames: false });
  const pairing = setupPairing();
  try {
    await online(s);
    const service = s.rt.status.get().service;
    if (service.state !== 'running') throw new Error('Expected the running fixture');
    s.rt.fake.setTunnel({ state: 'online', url: participantOrigin });
    s.rt.fake.setService({ ...service, participantOrigin });

    const offer = await pairing.pairing();
    const shortcut = s.svc.participantShortcutQr(s.today.id);
    if (!shortcut) throw new Error('Expected a participant shortcut');
    const browser = decodeDrawing(shortcut.qr);
    expect(browser).toBe(participantOrigin + '/check-in');
    expect(browser).toBe(shortcut.url);
    expect(browser).not.toContain(offer.shortCode);

    const svg = renderToStaticMarkup(createElement(QrCode, { text: offer.qrPayload }));
    const decoded = new URL(decodeQr(svg.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')));
    const fragment = new URLSearchParams(decoded.hash.slice(1));
    expect(decoded.origin + decoded.pathname).toBe(participantOrigin + '/pair');
    expect(decoded.search).toBe('');
    expect(fragment.get('v')).toBe('1');
    expect(fragment.get('code')).toBe(offer.shortCode);

    const code = fragment.get('code');
    expect((await pairing.dev('hello', { body: { code } })).status).toBe(200);
    expect((await pairing.dev('pair', { body: { code, credentialHash: hashOf(newCredential()) } })).status).toBe(201);
    expect((await pairing.dev('pair', { body: { code, credentialHash: hashOf(newCredential()) } })).status).toBe(401);
    expect((await pairing.org('GET', '/api/organiser/devices')).body.devices).toHaveLength(1);
  } finally {
    pairing.store.close();
    s.svc.dispose();
  }
});


test('the workshop shortcut opens the participant route through a loopback edge and respects closure', async () => {
  const { rt, svc: fakeSession } = await setup({ seedNames: false });
  fakeSession.dispose();
  const made = await rt.workshops.create({ title: 'Prism Kit Studio', date: '2026-10-30' });
  const config = parseWorkshopConfig({
    ...exampleWorkshop, sessionId: made.id, title: made.title, date: made.date,
    participantBasePath: '/prism-kits', publicOrigin: 'https://classroom.example.org',
  });
  const originHost = 'tunnel.example.net';
  const publicOrigin = config.publicOrigin!;
  const store = new AttendanceStore(':memory:', config);
  const assets = join(import.meta.dir, '../..');
  const participant = createHandler(store, { origin: 'https://' + originHost, users: {}, participantOnly: true }, assets);
  const organiser = createHandler(store, { origin: 'http://127.0.0.1:1', users: {}, localAdmin: true }, assets);
  const organiserFetch = ((input, init) => organiser(new Request(input, init))) as typeof fetch;
  const svc = new SessionService({
    port: rt, organiser: (url) => createHttpOrganiser(url, organiserFetch),
    hostName: 'Fixture Mac', changed: () => {}, pollMs: 0,
  });
  const env = { CHECKIN_PREFIX: config.participantBasePath, CHECKIN_PUBLIC_ORIGIN: publicOrigin, CHECKIN_ORIGIN_HOST: originHost };
  const edge = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      const incoming = new URL(request.url);
      return proxyRequest(new Request(publicOrigin + incoming.pathname + incoming.search, request), env, participant);
    },
  });
  try {
    store.addParticipant({ name: 'Marlow Fablefern', email: 'marlow@example.org' }, 'fictional organiser');
    store.addParticipant({ name: 'Aster Paperbell', email: 'aster@example.org' }, 'fictional organiser');
    await svc.show(made.id);
    expect((await svc.start()).ok).toBe(true);
    const { service } = rt.status.get();
    if (service.state !== 'running') throw new Error('Expected the running fixture');
    const base = publicOrigin + config.participantBasePath;
    rt.fake.setTunnel({ state: 'online', url: base });
    rt.fake.setService({ ...service, participantOrigin: base });

    const request = parseSessionAction({ kind: 'participant-shortcut', workshopId: made.id, url: 'https://elsewhere.example.org' });
    expect(request).toEqual({ kind: 'participant-shortcut', workshopId: made.id });
    if (request.kind !== 'participant-shortcut') throw new Error('Expected the shortcut action');
    const before = store.list();
    const revision = store.windowRevision();
    const shortcut = svc.participantShortcutQr(request.workshopId);
    if (!shortcut) throw new Error('Expected a participant shortcut');
    expect(svc.participantShortcutQr('another-workshop')).toBeNull();

    // Machines without the independent decoder still exercise the real browser routes.
    const decoded = new URL(zbar === null ? shortcut.url : decodeDrawing(shortcut.qr));
    expect(decoded.href).toBe(base + '/');
    expect(participantBase(decoded.pathname)).toBe(config.participantBasePath);
    const visit = (destination: URL, init?: RequestInit) =>
      fetch(new URL(destination.pathname + destination.search, edge.url), init);
    const response = await visit(decoded);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(await response.text()).toContain('id="root"');

    const namesUrl = new URL('api/participant-names', decoded);
    const namesResponse = await visit(namesUrl);
    expect(namesResponse.status).toBe(200);
    const names = await namesResponse.json() as { participants: { name: string; token: string }[]; workshop: { title: string } };
    expect(names.workshop.title).toBe(made.title);
    expect(names.participants.map((p) => p.name)).toEqual(['Aster Paperbell', 'Marlow Fablefern']);
    expect(privacyViolations(names)).toEqual([]);
    for (const path of ['api/roster', 'api/organiser/devices', 'api/organiser/pairing-sessions', 'device/v1/pair']) {
      expect((await visit(new URL(path, decoded))).status).toBe(404);
    }
    expect(store.windowRevision()).toBe(revision);
    expect(store.list()).toEqual(before);
    expect(store.db.query('SELECT count(*) AS n FROM devices').get()).toEqual({ n: 0 });
    expect(store.db.query('SELECT count(*) AS n FROM pairing_sessions').get()).toEqual({ n: 0 });

    expect((await svc.setWindow('close')).ok).toBe(true);
    expect((await visit(decoded)).status).toBe(200);
    expect((await visit(namesUrl)).status).toBe(410);
    const checkIn = await visit(new URL('api/participant-check-in', decoded), {
      method: 'POST',
      headers: { Origin: publicOrigin, 'Content-Type': 'application/json', 'X-Attendance-Request': '1' },
      body: JSON.stringify({ token: names.participants[0].token }),
    });
    expect(checkIn.status).toBe(410);
    expect(store.list()).toEqual(before);
  } finally {
    svc.dispose();
    await edge.stop(true);
    store.close();
  }
});
