import { describe, it, expect } from 'vitest';
import { IncidentNotesCrdt } from '../src/lib/incidentNotesCrdt.ts';

describe('IncidentNotesCrdt (#1048)', () => {
  it('converges concurrent appends and discards ops from removed devices', () => {
    const a = new IncidentNotesCrdt();
    const b = new IncidentNotesCrdt();

    a.apply({ id: 'i:a:1', actor: 'a', counter: 1, text: 'Note A' });
    b.apply({ id: 'i:b:1', actor: 'b', counter: 1, text: 'Note B' });

    a.merge(b);
    b.merge(a);
    expect(a.lines()).toEqual(['Note A', 'Note B']);
    expect(b.lines()).toEqual(['Note A', 'Note B']);

    a.removeRosterMember('lost-dev');
    a.apply({ id: 'i:lost:2', actor: 'lost-dev', counter: 2, text: 'Stale' });
    expect(a.discardedOps).toEqual([{ id: 'i:lost:2', reason: 'removed_device' }]);
  });
});
