import { expect, test } from 'bun:test';
import type { RosterImport } from '../server/store-attendance';
import { setup } from './device-helpers';
import { fixture } from './fixtures-attendance';

function roster(count: number): RosterImport {
  return {
    ...fixture,
    source: { ...fixture.source, filename: 'replacement.csv' },
    participants: Array.from({ length: count }, (_, i) => ({
      id: 'a-' + i,
      name: 'Generated Person ' + i,
      email: '',
      booking: 'confirmed',
      sourceStatus: 'Confirmed',
    })),
  };
}

test('a full import refuses to exceed the register limit with retained organiser additions', async () => {
  const { org, store } = setup();
  try {
    const added = await org('POST', '/api/add-participant', { name: 'Manual Attendee' });
    expect(added.status).toBe(200);
    const manual = store.list().participants.find((p) => p.name === 'Manual Attendee')!;
    store.setAttendance(manual.id, true, manual.version, 'test');

    const before = store.list();
    const auditBefore = store.db.query('SELECT * FROM audit ORDER BY id').all();
    const refused = await org('POST', '/api/import', roster(500));
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('The register holds up to 500 people; with this list it would hold 501.');
    expect(store.list()).toEqual(before);
    expect(store.db.query('SELECT * FROM audit ORDER BY id').all()).toEqual(auditBefore);
  } finally {
    store.close();
  }
});
