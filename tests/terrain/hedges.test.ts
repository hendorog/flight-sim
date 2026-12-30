import { describe, expect, it } from 'vitest';
import { joinPieces } from '../../src/world/terrain/vegetation/hedges';

// (east, north, ground) at each end, height, width, species.
const piece = (n0: number, n1: number, g0 = 10, g1 = 10): number[] => [0, n0, g0, 0, n1, g1, 6, 4, 5];

describe('clipped hedge pieces', () => {
  it('meet halfway where two pieces of a run overlap', () => {
    const w = joinPieces([...piece(0, 25.6, 10, 11), ...piece(22.4, 48, 11, 12)]);
    expect(w[4]).toBeCloseTo(24, 9);
    expect(w[10]).toBeCloseTo(24, 9);
    expect(w[1]).toBe(0);
    expect(w[13]).toBe(48);
  });

  it('leave gaps, and pieces that only touch, alone', () => {
    for (const next of [piece(30, 50), piece(25.6, 48)]) {
      const src = [...piece(0, 25.6), ...next];
      expect([...joinPieces(src)]).toEqual(src);
    }
  });
});
