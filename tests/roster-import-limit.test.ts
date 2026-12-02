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

test('a full import currently counts only the incoming rows and can exceed the register limit', async () => {
  const { org, store } = setup();
  try {
    const added = await org('POST', '/api/add-participant', { name: 'Manual Attendee' });
    expect(added.status).toBe(200);
    const manual = store.list().participants.find((p) => p.name === 'Manual Attendee')!;
    store.setAttendance(manual.id, true, manual.version, 'test');

    const imported = await org('POST', '/api/import', roster(500));
    expect(imported.status).toBe(200);
    const saved = store.list();
    expect(saved.participants).toHaveLength(501);
    expect(saved.participants.find((p) => p.id === manual.id)?.present).toBe(true);
    expect(saved.source?.filename).toBe('replacement.csv');
  } finally {
    store.close();
  }
});
