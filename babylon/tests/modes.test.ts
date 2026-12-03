import { describe, expect, it } from 'vitest';
import { GameState } from '../src/core/game_state';

function tileTaker(s: GameState) {
  const deck = s.deck.tiles;
  return (color: number, value: number) => {
    const i = deck.findIndex((t) => t.color === color && t.value === value);
    if (i >= 0) return deck.splice(i, 1)[0];
    for (const p of s.players) {
      const j = p.hand.findIndex((t) => t.color === color && t.value === value);
      if (j >= 0) return p.hand.splice(j, 1)[0];
    }
    throw new Error(`tile ${color}:${value} not found`);
  };
}

describe('match modes and seeded deck', () => {
  it('deals the same hands for the same daily seed', () => {
    const a = GameState.create(2, ['A', 'B'], false, 123456);
    const b = GameState.create(2, ['A', 'B'], false, 123456);
    const ids = (s: GameState): number[] => s.players.flatMap((p) => p.hand.map((t) => t.id));
    expect(ids(a)).toEqual(ids(b));
    expect(a.deck.tiles.map((t) => t.id)).toEqual(b.deck.tiles.map((t) => t.id));
  });

  it('keeps the daily deck order deterministic with modifiers', () => {
    const opts = { dealSize: 18, noJokers: true };
    const a = GameState.create(2, ['A', 'B'], true, 98765, opts);
    const b = GameState.create(2, ['A', 'B'], true, 98765, opts);
    const ids = (s: GameState): number[] => s.players.flatMap((p) => p.hand.map((t) => t.id));
    expect(ids(a)).toEqual(ids(b));
    expect(a.players[0].hand).toHaveLength(18);
    expect(a.deck.tiles.map((t) => t.id)).toEqual(b.deck.tiles.map((t) => t.id));
    for (let i = 0; i < 10; i += 1) {
      expect(a.deck.draw()?.id).toBe(b.deck.draw()?.id);
    }
    expect([...a.players.flatMap((p) => p.hand), ...a.deck.tiles].some((t) => t.is_joker)).toBe(false);
  });

  it('quick mode scores a turn and ends at the target', () => {
    const s = GameState.create(2, ['A', 'B'], false, 7);
    s.mode = 'quick';
    s.target = 10;
    s.first_turn = false;
    s.current = 0;
    const take = tileTaker(s);
    // Ряд 1-2-3: 6 очков — ещё не победа.
    const tiles = [take(0, 1), take(0, 2), take(0, 3)];
    s.players[0].hand = [...tiles, ...s.players[0].hand];
    const row = s.addRow();
    tiles.forEach((t) => s.placeFromHand(t.id, row.id, row.tiles.length));
    const first = s.endTurn();
    expect(first.ok).toBe(true);
    expect(s.scores[0]).toBe(6);
    expect(s.finished).toBe(false);

    // Второй ход подряд: комбо x1.5, 18 -> 27, всего 33.
    s.current = 0;
    const more = [take(1, 5), take(1, 6), take(1, 7)];
    s.players[0].hand = [...more, ...s.players[0].hand];
    const row2 = s.addRow();
    more.forEach((t) => s.placeFromHand(t.id, row2.id, row2.tiles.length));
    const second = s.endTurn();
    expect(second.ok).toBe(true);
    expect(second.win).toBe(true);
    expect(second.multiplier).toBe(1.5);
    expect(s.finished).toBe(true);
    expect(s.winner).toBe(0);
    expect(s.scores[0]).toBe(33);
  });

  it('quick mode gives a bonus and a new hand instead of ending on an empty hand', () => {
    const s = GameState.create(2, ['A', 'B'], false, 11);
    s.mode = 'quick';
    s.target = 100;
    s.first_turn = false;
    s.current = 0;
    const take = tileTaker(s);
    const tiles = [take(0, 1), take(0, 2), take(0, 3)];
    s.players[0].hand = [...tiles];
    const row = s.addRow();
    tiles.forEach((t) => s.placeFromHand(t.id, row.id, row.tiles.length));
    const res = s.endTurn();
    expect(res.ok, res.reason).toBe(true);
    expect(res.win).toBe(false);
    expect(res.bonus).toBe(30);
    expect(res.refilled).toBe(true);
    expect(s.scores[0]).toBe(36);
    expect(s.players[0].hand).toHaveLength(14);
    expect(s.finished).toBe(false);
  });

  it('quick combo resets on a draw', () => {
    const s = GameState.create(2, ['A', 'B'], false, 12);
    s.mode = 'quick';
    s.current = 0;
    s.combo[0] = 3;
    s.drawFromDeck();
    expect(s.combo[0]).toBe(0);
  });

  it('timed mode doubles points in the last minute', () => {
    const s = GameState.create(2, ['A', 'B'], false, 8);
    s.mode = 'timed';
    s.first_turn = false;
    s.current = 0;
    s.scoreMultiplier = 2;
    const take = tileTaker(s);
    const tiles = [take(0, 1), take(0, 2), take(0, 3)];
    s.players[0].hand = [...tiles, ...s.players[0].hand];
    const row = s.addRow();
    tiles.forEach((t) => s.placeFromHand(t.id, row.id, row.tiles.length));
    const res = s.endTurn();
    expect(res.ok).toBe(true);
    expect(res.gained).toBe(12);
    expect(s.scores[0]).toBe(12);
  });

  it('timed finish prefers points, then fewer tiles', () => {
    const s = GameState.create(2, ['A', 'B'], false, 9);
    s.mode = 'timed';
    s.scores = [12, 12];
    s.players[0].hand = s.players[0].hand.slice(0, 3);
    s.players[1].hand = s.players[1].hand.slice(0, 5);
    expect(s.finishByTime()).toBe(0);
    s.players[1].hand = s.players[1].hand.slice(0, 1);
    s.finished = false;
    expect(s.finishByTime()).toBe(1);
  });
});
