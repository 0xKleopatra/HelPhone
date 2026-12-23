export interface NoteOp {
  id: string; // instance:actor:counter
  actor: string;
  counter: number;
  text: string;
}

export class IncidentNotesCrdt {
  private readonly ops = new Map<string, NoteOp>();
  private readonly removedDevices = new Set<string>();
  public readonly discardedOps: Array<{ id: string; reason: string }> = [];

  apply(op: NoteOp): void {
    if (this.removedDevices.has(op.actor)) {
      this.discardedOps.push({ id: op.id, reason: 'removed_device' });
      return;
    }
    this.ops.set(op.id, op);
  }

  removeRosterMember(deviceId: string): void {
    this.removedDevices.add(deviceId);
  }

  merge(other: IncidentNotesCrdt): void {
    for (const op of other.ops.values()) {
      this.apply(op);
    }
  }

  lines(): string[] {
    return Array.from(this.ops.values())
      .sort((a, b) => a.counter - b.counter || a.actor.localeCompare(b.actor) || a.id.localeCompare(b.id))
      .map((o) => o.text);
  }
}
