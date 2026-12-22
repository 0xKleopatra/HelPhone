import { describe, it, expect } from 'vitest';
import { electStorageOwner, PriorityTransactionQueue } from '../src/lib/storageOwnerElection.ts';

describe('storageOwnerElection (#1049)', () => {
  it('elects one deterministic owner and prioritizes dispatch over telemetry', () => {
    expect(
      electStorageOwner([
        { tabId: 'tab-b', acquiredAtMs: 100 },
        { tabId: 'tab-a', acquiredAtMs: 100 },
      ])
    ).toBe('tab-a');

    const queue = new PriorityTransactionQueue(1);
    queue.enqueue('telemetry', 't1');
    queue.enqueue('telemetry', 't2');
    queue.enqueue('dispatch', 'd1');

    expect(queue.droppedTelemetry).toBe(1);
    expect(queue.next()).toBe('d1');
    expect(queue.next()).toBe('t1');
  });
});
