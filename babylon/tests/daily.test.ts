import { describe, expect, it } from 'vitest';
import { GameState } from '../src/core/game_state';
import { LEVEL_IMPOSSIBLE, TurnPlanner } from '../src/core/turn_planner';
import { dailyModifierForSeed, dailyStarsFor } from '../src/core/daily';
import { DAILY_BOT_LEVEL } from '../src/core/meta';

// Прогоняем ежедневную партию сильной стороной против бота дня. Если
// выигрышной линии нет ни для одного модификатора — ежедневное испытание
// нечестное, и тест это поймает.
function simulateDaily(seed: number): boolean {
  const mod = dailyModifierForSeed(seed);
  const state = GameState.create(
    2, ['Вы', 'Бот'], mod.require30 ?? false, seed,
    { dealSize: mod.dealSize, noJokers: mod.noJokers },
  );
  state.mode = 'daily';
  state.players[0].is_bot = false;
  state.players[1].is_bot = true;
  const planner = new TurnPlanner();
  let turns = 0;
  while (!state.finished && turns < 300) {
    turns += 1;
    const level = state.current === 0 ? LEVEL_IMPOSSIBLE : DAILY_BOT_LEVEL;
    const plan = planner.plan(state, level);
    if (plan.action === 'place' && plan.ops.length > 0) {
      if (!state.applyOps(plan.ops)) return false;
      if (!state.endTurn().ok) return false;
    } else if (plan.action === 'draw') {
      state.drawFromDeck();
    } else if (plan.action === 'skip') {
      state.skipTurn();
    } else {
      break;
    }
  }
  return state.finished && state.winner === 0;
}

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

  it('keeps a winning line against the daily bot for every modifier', () => {
    // 1000–1003 дают все четыре модификатора дня.
    for (const seed of [1000, 1001, 1002, 1003]) {
      expect(simulateDaily(seed), `seed ${seed}`).toBe(true);
    }
  }, 60000);
});
