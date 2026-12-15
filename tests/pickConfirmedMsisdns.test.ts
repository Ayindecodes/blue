import { describe, expect, it } from 'vitest';
import { pickConfirmedMsisdns } from '../src/domain/allocation.js';

describe('pickConfirmedMsisdns', () => {
  const candidates = Array.from({ length: 50 }, (_, i) => ({ number: `c${i}` }));

  it('prefers full candidate hits (Agent API number_id path)', () => {
    const fromCandidates = candidates.map((c) => c.number);
    expect(
      pickConfirmedMsisdns({
        candidates,
        fromCandidates,
        reportedNumbers: Array.from({ length: 50 }, (_, i) => `r${i}`),
        newlyAssigned: ['x'],
        quantity: 50,
      }),
    ).toEqual(fromCandidates);
  });

  it('prefers bulk download over a non-empty partial candidate overlap', () => {
    const reported = Array.from({ length: 50 }, (_, i) => `r${i}`);
    const partial = candidates.slice(0, 15).map((c) => c.number);
    expect(
      pickConfirmedMsisdns({
        candidates,
        fromCandidates: partial,
        reportedNumbers: reported,
        newlyAssigned: partial,
        quantity: 50,
      }),
    ).toEqual(reported);
  });

  it('falls back to before/after diff when download is empty', () => {
    const newly = Array.from({ length: 50 }, (_, i) => `n${i}`);
    expect(
      pickConfirmedMsisdns({
        candidates,
        fromCandidates: candidates.slice(0, 5).map((c) => c.number),
        reportedNumbers: [],
        newlyAssigned: newly,
        quantity: 50,
      }),
    ).toEqual(newly);
  });

  it('uses partial candidate hits only as last resort', () => {
    const partial = candidates.slice(0, 5).map((c) => c.number);
    expect(
      pickConfirmedMsisdns({
        candidates,
        fromCandidates: partial,
        reportedNumbers: [],
        newlyAssigned: [],
        quantity: 50,
      }),
    ).toEqual(partial);
  });
});
