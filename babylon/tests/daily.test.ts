import { describe, expect, it } from 'vitest';
import { dailyModifierForSeed, dailyStarsFor } from '../src/core/daily';

describe('daily challenge design', () => {
  it('picks a stable modifier from the seed', () => {
    expect(dailyModifierForSeed(12345).id).toBe(dailyModifierForSeed(12345).id);
    expect(new Set([0, 1, 2, 3].map((seed) => dailyModifierForSeed(seed).id)).size).toBe(4);
  });

  it('rates a daily result with one to three stars', () => {
    expect(dailyStarsFor({ won: false, usedHint: false, maxTurnTiles: 8 })).toBe(0);
    expect(dailyStarsFor({ won: true, usedHint: true, maxTurnTiles: 8 })).toBe(1);
    expect(dailyStarsFor({ won: true, usedHint: false, maxTurnTiles: 3 })).toBe(2);
    expect(dailyStarsFor({ won: true, usedHint: false, maxTurnTiles: 5 })).toBe(3);
  });
});
