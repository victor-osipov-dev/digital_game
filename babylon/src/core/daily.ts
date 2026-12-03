// Ежедневное испытание: один и тот же расклад для всех, но с одним
// модификатором дня. Сид и модификатор выводятся из даты, поэтому стол,
// руки и порядок фишек в колоде каждый день одинаковы для всех игроков.

import { dailySeed } from './meta';

export type DailyModifierId = 'no_jokers' | 'long_hand' | 'short_hand' | 'opening30';

export interface DailyModifier {
  id: DailyModifierId;
  /** Название для карточки режима (ключ перевода). */
  title: string;
  /** Короткая подпись для плашки в партии. */
  short: string;
  dealSize?: number;
  noJokers?: boolean;
  require30?: boolean;
}

const MODIFIERS: DailyModifier[] = [
  {
    id: 'no_jokers',
    title: 'Без джокеров',
    short: 'без джокеров',
    noJokers: true,
  },
  {
    id: 'long_hand',
    title: 'Длинная рука',
    short: '18 фишек',
    dealSize: 18,
  },
  {
    id: 'short_hand',
    title: 'Короткая рука',
    short: '10 фишек',
    dealSize: 10,
  },
  {
    id: 'opening30',
    title: 'Первый ход 30+',
    short: 'первый ход 30+',
    require30: true,
  },
];

export function dailyModifierForSeed(seed: number): DailyModifier {
  const safe = Number.isFinite(seed) ? Math.abs(Math.trunc(seed)) : 0;
  return MODIFIERS[safe % MODIFIERS.length];
}

/** Модификатор сегодняшнего дня. */
export function dailyModifier(): DailyModifier {
  return dailyModifierForSeed(dailySeed());
}

export function dailyModifierById(id: string): DailyModifier {
  return MODIFIERS.find((m) => m.id === id) ?? MODIFIERS[0];
}

export interface DailyResult {
  won: boolean;
  usedHint: boolean;
  maxTurnTiles: number;
}

/**
 * 1 звезда — победа, 2 — без подсказок, 3 — ещё и ход на 5+ фишек.
 * Оценка не зависит от модификатора дня.
 */
export function dailyStarsFor(result: DailyResult): number {
  if (!result.won) return 0;
  if (result.usedHint) return 1;
  return result.maxTurnTiles >= 5 ? 3 : 2;
}
