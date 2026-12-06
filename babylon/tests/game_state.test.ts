import { describe, expect, it } from 'vitest';
import { GameState } from '../src/core/game_state';
import { CATALOG, tileById } from '../src/core/deck';
import { validateRow } from '../src/core/rules';
import { BLUE } from '../src/core/tile';

describe('GameState', () => {
  it('сохраняет фишки победного хода для последней подсветки', () => {
    const state = GameState.create(2, ['Игрок', 'Бот'], false);
    const winningTiles = [5, 7, 9]; // серия 3–5 одного цвета
    state.players[0].hand = winningTiles.map(tileById);
    const row = state.addRow();

    for (const id of winningTiles) {
      expect(state.placeFromHand(id, row.id, row.tiles.length)).toBe(true);
    }

    const result = state.endTurn();
    expect(result.win).toBe(true);
    expect(state.last_turn_tile_ids).toEqual(winningTiles);
    expect(state.turn_placed).toHaveLength(0);
  });

  it('заменяет джокер фишкой из руки одним ходом', () => {
    const state = GameState.create(2, ['Игрок', 'Бот'], false);
    const nine = CATALOG.find((tile) => tile.color === BLUE && tile.value === 9)!;
    const ten = CATALOG.find((tile) => tile.color === BLUE && tile.value === 10)!;
    const eleven = CATALOG.find((tile) => tile.color === BLUE && tile.value === 11)!;
    const twelve = CATALOG.find((tile) => tile.color === BLUE && tile.value === 12)!;
    const joker = CATALOG.find((tile) => tile.is_joker)!;
    state.players[0].hand = [ten, twelve];
    const row = state.addRow();
    row.tiles = [nine, joker, eleven];
    expect(validateRow(row.tiles).ok).toBe(true);

    // Замена, ломающая готовый ряд, запрещена.
    expect(state.replaceJoker(twelve.id, row.id, joker.id)).toBe(false);

    expect(state.replaceJoker(ten.id, row.id, joker.id)).toBe(true);
    expect(row.tiles.map((tile) => tile.id)).toEqual([nine.id, ten.id, eleven.id]);
    expect(state.hand().map((tile) => tile.id)).toContain(joker.id);
    expect(state.turn_placed.map((tile) => tile.id)).toEqual([ten.id]);
    expect(validateRow(row.tiles).ok).toBe(true);
  });

  it('финиш «на время» возвращает недокладенные фишки в руку', () => {
    const state = GameState.create(2, ['Игрок', 'Бот'], false);
    const before = state.hand().map((tile) => tile.id);
    const placed = before.slice(0, 3);
    const row = state.addRow();
    for (const id of placed) {
      expect(state.placeFromHand(id, row.id, row.tiles.length)).toBe(true);
    }
    expect(state.turn_placed).toHaveLength(3);

    // Время вышло посреди хода: откат незавершённого хода до финиша.
    expect(state.restoreTurnSnapshot()).toBe(true);
    state.finishByTime();

    expect(state.finished).toBe(true);
    expect(state.table.flatMap((r) => r.tiles)).toHaveLength(0);
    expect(state.hand().map((tile) => tile.id).sort((a, b) => a - b))
      .toEqual([...before].sort((a, b) => a - b));
  });

  it('создаёт сложную случайную соло-раскладку, которую можно решить', () => {
    const state = GameState.createPuzzle(12345);
    expect(state.mode).toBe('puzzle');
    expect(state.playerCount()).toBe(1);
    expect(state.tilesLeftInDeck()).toBe(0);
    expect(state.table).toHaveLength(5);
    expect(state.hand()).toHaveLength(7);
    expect(state.puzzle_solution.length).toBeGreaterThanOrEqual(5);
    expect(state.table.flatMap((row) => row.tiles).length + state.hand().length)
      .toBeGreaterThanOrEqual(24);

    // На столе нет готовых рядов: их сначала нужно собрать.
    for (const row of state.table) {
      expect(validateRow(row.tiles).ok).toBe(false);
    }

    // Решение из эталонных групп должно собираться без остатка.
    for (const group of state.puzzle_solution) {
      const target = state.addRow();
      for (const face of group) {
        const fromHand = state.hand().find(
          (tile) => tile.color === face.color && tile.value === face.value,
        );
        if (fromHand) {
          expect(state.placeFromHand(fromHand.id, target.id, target.tiles.length)).toBe(true);
          continue;
        }
        let moved = false;
        for (const row of [...state.table]) {
          if (row === target) continue;
          const tile = row.tiles.find(
            (item) => item.color === face.color && item.value === face.value,
          );
          if (!tile) continue;
          expect(state.moveTile(row.id, tile.id, target.id, target.tiles.length)).toBe(true);
          moved = true;
          break;
        }
        expect(moved).toBe(true);
      }
      expect(validateRow(target.tiles).ok).toBe(true);
    }
    expect(state.hand()).toHaveLength(0);
    expect(state.endTurn().win).toBe(true);
  });

  it('выдаёт разные соло-раскладки в разных партиях', () => {
    const signature = (state: GameState): string => [
      ...state.table.map((row) => row.tiles.map((t) => `${t.color}:${t.value}`).join(',')),
      `|${state.hand().map((t) => `${t.color}:${t.value}`).join(',')}`,
    ].join(' / ');
    const a = GameState.createPuzzle(1);
    const b = GameState.createPuzzle(2);
    expect(signature(a)).not.toBe(signature(b));
  });
});
