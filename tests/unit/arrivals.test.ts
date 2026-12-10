import { describe, expect, it } from 'vitest';
import { trackArrivals } from '../../src/web/pages/arrivals.js';

describe('trace motion: only genuinely new records animate', () => {
  it('treats records present on first sight as history, then marks only new ones', () => {
    let s = trackArrivals(null, 'run1', ['r:a', 'r:b']);
    expect([...s.fresh]).toEqual([]);
    s = trackArrivals(s, 'run1', ['r:a', 'r:b']); // a poll with nothing new
    expect([...s.fresh]).toEqual([]);
    s = trackArrivals(s, 'run1', ['r:a', 'r:b', 'r:c', 's:c']);
    expect([...s.fresh]).toEqual(['r:c', 's:c']);
    const same = trackArrivals(s, 'run1', ['r:a', 'r:b', 'r:c', 's:c']); // re-render: no replay of a new class
    expect(same).toBe(s);
  });

  it('starts over for another run, animating from the first step only when it was started here', () => {
    const s = trackArrivals(null, 'run1', ['r:a']);
    expect([...trackArrivals(s, 'run2', ['r:x']).fresh]).toEqual([]);
    expect([...trackArrivals(s, 'run2', ['r:x'], true).fresh]).toEqual(['r:x']);
  });
});
