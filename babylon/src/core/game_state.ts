import { MIN_TILES, OPENING_POINTS, validateRow } from './rules';
import { t } from './lang';
import { tileById, tryTileById } from './deck';
import { sortTiles, TileFace, RED, BLUE, BLACK, ORANGE } from './tile';
import type { GameView } from '../net/protocol';

export const DEAL_SIZE = 14;
export const QUICK_EMPTY_BONUS = 30;
export const QUICK_COMBO_MAX = 2;

export interface GameCreateOptions {
  /** Сколько фишек раздавать в начале (испытание дня может менять). */
  dealSize?: number;
  /** Убрать джокеров из колоды до раздачи. */
  noJokers?: boolean;
}
export const MAX_CHECKPOINTS = 3;

export type MatchMode = 'classic' | 'quick' | 'timed' | 'daily' | 'puzzle';

export class GsPlayer {
  name = '';
  hand: TileFace[] = [];
  is_bot = false;
  constructor(name = '') {
    this.name = name;
  }
}

export class GsRow {
  id = 0;
  tiles: TileFace[] = [];
  constructor(id = 0) {
    this.id = id;
  }
}

function shuffle<T>(arr: T[], rnd: () => number = Math.random): void {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

// Детерминированный ГПСЧ для ежедневного расклада (mulberry32).
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Deck {
  tiles: TileFace[] = [];
  private seed: number | null = null;
  constructor(seed?: number) {
    this.seed = typeof seed === 'number' ? seed >>> 0 : null;
    this.rebuild();
  }
  rebuild(): void {
    const catalog: TileFace[] = [];
    let nextId = 1;
    for (let c = 0; c < 4; c += 1) {
      for (let v = 1; v <= 13; v += 1) {
        for (let copy = 0; copy < 2; copy += 1) {
          catalog.push({ id: nextId, color: c, value: v, is_joker: false });
          nextId += 1;
        }
      }
    }
    catalog.push({ id: nextId, color: 4 /* YELLOW */, value: 1, is_joker: true });
    nextId += 1;
    catalog.push({ id: nextId, color: 5 /* PURPLE */, value: 1, is_joker: true });
    nextId += 1;
    shuffle(catalog, this.seed === null ? Math.random : seededRandom(this.seed));
    this.tiles = catalog;
    this.seed = null;
  }
  draw(): TileFace | null {
    return this.tiles.pop() ?? null;
  }
  count(): number {
    return this.tiles.length;
  }
  totalTiles(): number {
    return 106;
  }
}

export interface TurnResult {
  ok: boolean;
  reason: string;
  errors: { row: number; reason: string }[];
  win: boolean;
  tile?: TileFace | null;
  /** Сколько очков принёс ход после множителей. */
  gained?: number;
  /** Бонус быстрой партии за пустую руку. */
  bonus?: number;
  /** Быстрая: рука пуста, но партия продолжилась с новой рукой. */
  refilled?: boolean;
  /** Множитель очков, сработавший в этом ходу. */
  multiplier?: number;
}

const OK: TurnResult = { ok: true, reason: '', errors: [], win: false };

function failResult(reason: string): TurnResult {
  return { ok: false, reason, errors: [], win: false };
}

export interface TableSnapshotEntry {
  id: number;
  tiles: TileFace[];
}

export class GameState {
  players: GsPlayer[] = [];
  table: GsRow[] = [];
  deck: Deck = new Deck();
  current = 0;
  require_30 = true;
  first_turn = true;
  finished = false;
  winner = -1;
  turn_placed: TileFace[] = [];
  turn_dirty = false;
  // Режим партии и накопленные очки (быстрая партия до 100 / на время).
  mode: MatchMode = 'classic';
  target = 100;
  scores: number[] = [];
  /** Быстрая партия: серия результативных ходов каждого игрока. */
  combo: number[] = [];
  /** На время: множитель последней минуты (1 или 2). */
  scoreMultiplier = 1;
  /** Размер руки при раздаче (испытание дня может изменить). */
  dealSize = DEAL_SIZE;
  /** Идентификатор модификатора испытания дня (пусто в обычных режимах). */
  dailyModifier = '';
  /** Эталонное решение соло-раскладки (для проверки решимости и подсказок). */
  puzzle_solution: { color: number; value: number }[][] = [];
  last_turn_tile_ids: number[] = [];
  checkpoints: { table: TableSnapshotEntry[]; hand: TileFace[]; turn_placed: TileFace[] }[] = [];
  private _snap_table: TableSnapshotEntry[] = [];
  private _snap_hand: TileFace[] = [];
  private _next_row_id = 1;
  private _server_row_id_max = 0;
  // сетевая партия
  local_seat = -1;
  hand_count_override: number[] = [];
  deck_count_override = -1;
  connected: boolean[] = [];

  static create(
    numPlayers: number,
    names: string[],
    require30: boolean,
    seed?: number,
    opts: GameCreateOptions = {},
  ): GameState {
    const state = new GameState();
    if (typeof seed === 'number') state.deck = new Deck(seed);
    state.dealSize = Math.max(1, Math.min(24, Math.round(opts.dealSize ?? DEAL_SIZE)));
    if (opts.noJokers) state.deck.tiles = state.deck.tiles.filter((tile) => !tile.is_joker);
    state.require_30 = require30;
    for (let i = 0; i < numPlayers; i += 1) {
      const langName = t('Игрок %d', i + 1);
      const nm = i < names.length && names[i].trim() !== '' ? names[i].trim() : langName;
      state.players.push(new GsPlayer(nm));
    }
    for (const p of state.players) {
      for (let i = 0; i < state.dealSize; i += 1) {
        const tl = state.deck.draw();
        if (tl === null) break;
        p.hand.push(tl);
      }
      sortTiles(p.hand);
    }
    state.scores = new Array(numPlayers).fill(0);
    state.combo = new Array(numPlayers).fill(0);
    state.takeTurnSnapshot();
    return state;
  }

  // Сборка состояния из серверного GAME_STATE (сетевая партия):
  // своя рука — настоящие фишки; чужие — только счётчики
  // (hand_count_override), тайлы им не известны.
  static fromView(view: GameView): GameState {
    const s = new GameState();
    s.require_30 = view.require30;
    s.first_turn = view.firstTurn;
    s.finished = view.finished;
    s.winner = view.finished ? view.winner : -1;
    s.current = view.current;
    s.local_seat = view.you;
    s.deck_count_override = Math.max(0, view.deckCount);
    s.last_turn_tile_ids = [...view.lastTurn];
    for (const p of view.players) {
      const pl = new GsPlayer(p.nick);
      pl.is_bot = p.isBot;
      s.players.push(pl);
      s.connected.push(p.connected);
      s.hand_count_override.push(p.handCount);
    }
    if (s.players[view.you]) {
      s.players[view.you].is_bot = false;
      s.players[view.you].hand = view.hand.map((id) => tileById(id));
    }
    s.turn_placed = view.turnPlaced
      .map((id) => tryTileById(id))
      .filter((tl): tl is TileFace => tl !== null);
    s.table = view.table
      .filter((r) => r.tileIds.length > 0)
      .map((r) => {
        const row = new GsRow(r.id);
        row.tiles = r.tileIds.map((id) => tileById(id));
        return row;
      });
    let maxId = 0;
    for (const r of s.table) maxId = Math.max(maxId, r.id);
    s.reserveRowIds(maxId);
    s.scores = new Array(view.players.length).fill(0);
    s.combo = new Array(view.players.length).fill(0);
    s.takeTurnSnapshot();
    return s;
  }

  /**
   * Соло-раскладка: на столе четыре перемешанных ряда. Это куски двух серий,
   * набор девяток и хвосты двух других серий; в руке пять фишек, которые
   * дополняют сразу несколько групп.
   *
   * Собрать нужно пять рядов:
   *   красная серия 3–7, синяя 10–13, набор девяток (красная/синяя/чёрная),
   *   чёрная серия 1–4 и оранжевая серия 5–7.
   *
   * Ни один ряд на столе не валиден, ни одна фишка из руки не вставляется
   * в готовый ряд, а из руки нельзя собрать отдельный ряд — стол приходится
   * разбирать целиком по цветам, числам и наборам.
   */
  static createPuzzle(seed?: number): GameState {
    const s = new GameState();
    s.mode = 'puzzle';
    s.require_30 = false;
    s.first_turn = false;
    s.players.push(new GsPlayer(t('Вы')));
    s.deck.tiles = [];

    const rnd = typeof seed === 'number' ? seededRandom(seed) : Math.random;
    const source = new Deck();
    const pool = new Map<string, TileFace>();
    for (const tile of source.tiles) {
      if (!tile.is_joker) pool.set(`${tile.color}:${tile.value}`, tile);
    }
    const colors = [RED, BLUE, BLACK, ORANGE];
    const keyOf = (color: number, value: number): string => `${color}:${value}`;
    const used = new Set<string>();

    const takeRun = (len: number): TileFace[] | null => {
      const pick = (color: number, start: number): TileFace[] | null => {
        const faces: TileFace[] = [];
        for (let value = start; value < start + len; value += 1) {
          const key = keyOf(color, value);
          const tile = pool.get(key);
          if (!tile || used.has(key)) return null;
          faces.push(tile);
        }
        return faces;
      };
      const commit = (faces: TileFace[]): TileFace[] => {
        for (const tile of faces) used.add(keyOf(tile.color, tile.value));
        return faces;
      };
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const color = colors[Math.floor(rnd() * colors.length)];
        const start = 1 + Math.floor(rnd() * (13 - len + 1));
        const faces = pick(color, start);
        if (faces) return commit(faces);
      }
      for (const color of colors) {
        for (let start = 1; start <= 13 - len + 1; start += 1) {
          const faces = pick(color, start);
          if (faces) return commit(faces);
        }
      }
      return null;
    };

    const takeSet = (len: number): TileFace[] | null => {
      const pick = (value: number): TileFace[] | null => {
        const available = colors.filter((color) => {
          const key = keyOf(color, value);
          return pool.has(key) && !used.has(key);
        });
        if (available.length < len) return null;
        shuffle(available, rnd);
        return available.slice(0, len).map((color) => pool.get(keyOf(color, value))!);
      };
      const commit = (faces: TileFace[]): TileFace[] => {
        for (const tile of faces) used.add(keyOf(tile.color, tile.value));
        return faces;
      };
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const faces = pick(1 + Math.floor(rnd() * 13));
        if (faces) return commit(faces);
      }
      for (let value = 1; value <= 13; value += 1) {
        const faces = pick(value);
        if (faces) return commit(faces);
      }
      return null;
    };

    // Сложнее прежней раскладки: шесть готовых групп и 7 фишек в руке.
    // Типы групп чередуются, поэтому решение — не только серии.
    const plan: { kind: 'run' | 'set'; len: number }[] = [
      { kind: 'run', len: 5 },
      { kind: 'run', len: 4 },
      { kind: 'set', len: 4 },
      { kind: 'run', len: 6 },
      { kind: 'set', len: 3 },
      { kind: 'run', len: 4 },
    ];
    let groups: TileFace[][] = [];
    for (let attempt = 0; attempt < 24 && groups.length === 0; attempt += 1) {
      used.clear();
      const out: TileFace[][] = [];
      for (const step of plan) {
        const group = step.kind === 'run' ? takeRun(step.len) : takeSet(step.len);
        if (!group) {
          out.length = 0;
          break;
        }
        out.push(group);
      }
      if (out.length === plan.length) groups = out;
    }
    if (groups.length === 0) {
      // Крайний случай: набираем более короткие группы, пока хватает фишек.
      used.clear();
      for (const step of [4, 4, 4, 4, 3, 3]) {
        const group = groups.length % 2 === 0 ? takeRun(step) : takeSet(step);
        if (!group) break;
        groups.push(group);
      }
    }

    const allTiles = groups.flat();
    const handCount = 7;
    const tableRows = 5;
    const minRow = 3;

    const hasHandTriple = (hand: TileFace[]): boolean => {
      for (let i = 0; i < hand.length; i += 1) {
        for (let j = i + 1; j < hand.length; j += 1) {
          for (let k = j + 1; k < hand.length; k += 1) {
            if (validateRow([hand[i], hand[j], hand[k]]).ok) return true;
          }
        }
      }
      return false;
    };

    let layout: { hand: TileFace[]; rows: TileFace[][] } | null = null;
    let lastLayout: { hand: TileFace[]; rows: TileFace[][] } | null = null;
    const attempts = allTiles.length >= handCount + tableRows * minRow ? 240 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const shuffled = [...allTiles];
      shuffle(shuffled, rnd);
      const hand = shuffled.slice(0, handCount);
      const rest = shuffled.slice(handCount);
      if (rest.length < tableRows * minRow) break;
      const sizes = new Array(tableRows).fill(minRow);
      let extra = rest.length - tableRows * minRow;
      while (extra > 0) {
        sizes[Math.floor(rnd() * tableRows)] += 1;
        extra -= 1;
      }
      shuffle(sizes, rnd);
      const rows: TileFace[][] = [];
      let at = 0;
      for (const size of sizes) {
        rows.push(rest.slice(at, at + size));
        at += size;
      }
      lastLayout = { hand, rows };
      if (rows.some((row) => validateRow(row).ok)) continue;
      if (hasHandTriple(hand)) continue;
      layout = lastLayout;
      break;
    }
    layout = layout ?? lastLayout;

    if (layout) {
      s.table = layout.rows.map((tiles) => {
        const row = new GsRow(s._next_row_id);
        s._next_row_id += 1;
        row.tiles = tiles;
        return row;
      });
      s.players[0].hand = [...layout.hand];
      sortTiles(s.players[0].hand);
    }
    s.puzzle_solution = groups.map((group) => group.map((tile) => ({
      color: tile.color,
      value: tile.value,
    })));
    s.scores = [0];
    s.takeTurnSnapshot();
    return s;
  }

  playerCount(): number {
    return this.players.length;
  }
  playerName(i: number): string {
    return this.players[i].name;
  }
  currentPlayer(): GsPlayer {
    return this.players[this.current];
  }
  isBotPlayer(i: number): boolean {
    if (this.local_seat < 0 || i < 0 || i >= this.players.length) return false;
    return this.players[i].is_bot;
  }
  isConnectedPlayer(i: number): boolean {
    if (i < 0 || i >= this.connected.length) return true;
    return this.connected[i];
  }
  handSeat(): number {
    return this.local_seat >= 0 ? this.local_seat : this.current;
  }
  myTurn(): boolean {
    return this.local_seat < 0 || this.current === this.local_seat;
  }
  hand(): TileFace[] {
    return this.players[this.handSeat()].hand;
  }
  handSize(i: number): number {
    if (this.hand_count_override.length > 0 && i >= 0 && i < this.hand_count_override.length) {
      return this.hand_count_override[i];
    }
    if (i < 0 || i >= this.players.length) return 0;
    return this.players[i].hand.length;
  }
  tilesLeftInDeck(): number {
    if (this.deck_count_override >= 0) return this.deck_count_override;
    return this.deck.count();
  }
  canTouchRow(_row: GsRow): boolean {
    return !this.finished;
  }
  canPlaceInto(_row: GsRow): boolean {
    return !this.finished;
  }
  canTakeBack(tile: TileFace): boolean {
    return !this.finished && this.turn_placed.includes(tile);
  }
  canDraw(): boolean {
    return !this.finished && this.turn_placed.length === 0
      && this.tilesLeftInDeck() > 0 && this.tableStatus().ok;
  }
  canSkip(): boolean {
    return !this.finished && this.turn_placed.length === 0
      && this.tilesLeftInDeck() === 0 && this.tableStatus().ok;
  }
  addRow(): GsRow {
    const row = new GsRow(this._next_row_id);
    this._next_row_id += 1;
    this.table.push(row);
    this.turn_dirty = true;
    return row;
  }
  // Вставка нового ряда на конкретную позицию (слот «новый ряд» между
  // рядами в UI): как addRow, но со splice по индексу.
  addRowAt(index: number): GsRow {
    const row = new GsRow(this._next_row_id);
    this._next_row_id += 1;
    this.table.splice(Math.max(0, Math.min(index, this.table.length)), 0, row);
    this.turn_dirty = true;
    return row;
  }
  reserveRowIds(used: number): void {
    this._next_row_id = Math.max(this._next_row_id, used + 1);
    this._server_row_id_max = Math.max(this._server_row_id_max, used);
  }
  removeRow(row: GsRow): void {
    const i = this.table.indexOf(row);
    if (i >= 0) this.table.splice(i, 1);
  }
  rowById(rowId: number): GsRow | null {
    for (const row of this.table) {
      if (row.id === rowId) return row;
    }
    return null;
  }
  placeFromHand(tileId: number, rowId: number, index: number): boolean {
    if (this.finished) return false;
    const row = this.rowById(rowId);
    if (row === null || !this.canTouchRow(row)) return false;
    const handTiles = this.hand();
    let tile: TileFace | null = null;
    for (const t of handTiles) {
      if (t.id === tileId) {
        tile = t;
        break;
      }
    }
    if (tile === null) return false;
    handTiles.splice(handTiles.indexOf(tile), 1);
    const pos = Math.min(Math.max(index, 0), row.tiles.length);
    row.tiles.splice(pos, 0, tile);
    this.turn_placed.push(tile);
    this.turn_dirty = true;
    return true;
  }
  moveTile(srcRowId: number, tileId: number, dstRowId: number, dstIndex: number): boolean {
    if (this.finished) return false;
    const src = this.rowById(srcRowId);
    const dst = this.rowById(dstRowId);
    if (src === null || dst === null) return false;
    if (!this.canTouchRow(src) || !this.canTouchRow(dst)) return false;
    const old = this.indexOfTile(src, tileId);
    if (old < 0) return false;
    const tile = src.tiles[old];
    if (src === dst) {
      src.tiles.splice(old, 1);
      let target = dstIndex;
      if (old < target) target -= 1;
      target = Math.min(Math.max(target, 0), src.tiles.length);
      src.tiles.splice(target, 0, tile);
      this.turn_dirty = true;
      return true;
    }
    src.tiles.splice(old, 1);
    const pos = Math.min(Math.max(dstIndex, 0), dst.tiles.length);
    dst.tiles.splice(pos, 0, tile);
    if (src.tiles.length === 0) this.removeRow(src);
    this.turn_dirty = true;
    return true;
  }
  // Замена джокера фишкой из руки: фишка встаёт на место джокера, а джокер
  // уходит в руку. Так не нужно сначала забирать джокера и только потом
  // ставить нужное число — обычный ход в Rummikub. Взятого джокера нельзя
  // оставить в руке: checkTurn требует выложить его в этом же ходу.
  replaceJoker(tileId: number, rowId: number, jokerId: number): boolean {
    if (this.finished) return false;
    const row = this.rowById(rowId);
    if (row === null || !this.canTouchRow(row)) return false;
    const handTiles = this.hand();
    let tile: TileFace | null = null;
    for (const t of handTiles) {
      if (t.id === tileId) {
        tile = t;
        break;
      }
    }
    if (tile === null) return false;
    const jokerIdx = this.indexOfTile(row, jokerId);
    if (jokerIdx < 0) return false;
    const joker = row.tiles[jokerIdx];
    if (!joker.is_joker) return false;
    // Готовый ряд нельзя испортить: замена должна оставить его валидным.
    const replaced = [...row.tiles];
    replaced[jokerIdx] = tile;
    const replacedValid = validateRow(replaced).ok;
    const rowValid = row.tiles.length >= MIN_TILES && validateRow(row.tiles).ok;
    if (!replacedValid && rowValid) return false;
    handTiles.splice(handTiles.indexOf(tile), 1);
    row.tiles[jokerIdx] = tile;
    this.turn_placed.push(tile);
    // Джокер, выложенный в этот же ход, перестаёт быть «выложенным»;
    // взятый со стола джокер пополняет руку и должен быть выложен обратно
    // до конца этого хода (checkTurn).
    const placedIdx = this.turn_placed.indexOf(joker);
    if (placedIdx >= 0) this.turn_placed.splice(placedIdx, 1);
    this.players[this.handSeat()].hand.push(joker);
    sortTiles(this.players[this.handSeat()].hand);
    this.turn_dirty = true;
    return true;
  }
  takeBackToHand(rowId: number, tileId: number): boolean {
    if (this.finished) return false;
    const row = this.rowById(rowId);
    if (row === null) return false;
    const idx = this.indexOfTile(row, tileId);
    if (idx < 0) return false;
    const tile = row.tiles[idx];
    if (!this.turn_placed.includes(tile)) return false;
    row.tiles.splice(idx, 1);
    this.turn_placed.splice(this.turn_placed.indexOf(tile), 1);
    this.turn_dirty = true;
    const owner = this.handSeat();
    this.players[owner].hand.push(tile);
    sortTiles(this.players[owner].hand);
    if (row.tiles.length === 0) this.removeRow(row);
    return true;
  }
  drawFromDeck(): TurnResult {
    if (this.finished) return failResult(t('Игра окончена'));
    if (this.turn_placed.length !== 0) return failResult(t('Нельзя брать из колоды после выкладки'));
    if (this.deck.count() === 0) return failResult(t('Колода пуста'));
    const status = this.tableStatus();
    if (!status.ok) return failResult(t('Сначала закончите перестановку на столе'));
    const tile = this.deck.draw();
    if (tile === null) return failResult(t('Колода пуста'));
    this.combo[this.current] = 0;
    const me = this.players[this.handSeat()];
    me.hand.push(tile);
    sortTiles(me.hand);
    this.advance();
    return { ok: true, reason: '', errors: [], win: false, tile };
  }
  skipTurn(): TurnResult {
    if (this.finished) return failResult(t('Игра окончена'));
    if (this.deck.count() > 0) return failResult(t('Колода ещё полна - возьмите число'));
    if (this.turn_placed.length !== 0) return failResult(t('Воспользуйтесь кнопкой «Продолжить»'));
    const status = this.tableStatus();
    if (!status.ok) return failResult(t('Сначала закончите перестановку на столе'));
    this.combo[this.current] = 0;
    this.advance();
    return { ...OK };
  }
  checkTurn(): TurnResult {
    if (this.finished) return failResult(t('Игра окончена'));
    if (this.turn_placed.length === 0) {
      return failResult(t('Выложите хотя бы одно число или возьмите из колоды'));
    }
    // Джокер, снятый со стола заменой, берут только чтобы сразу выложить.
    // Держать его в руке до следующих ходов нельзя: иначе фишка уходит с
    // поля «бесплатно». Вернуть ход целиком можно кнопкой «Отменить ход».
    const startHand = new Set(this._snap_hand.map((tile) => tile.id));
    for (const tile of this.hand()) {
      if (tile.is_joker && !startHand.has(tile.id)) {
        return failResult(t('Джокер со стола нужно выложить в этом же ходу'));
      }
    }
    const status = this.tableStatus();
    if (!status.ok) {
      const errors: { row: number; reason: string }[] = status.errors;
      return {
        ok: false,
        reason: errors.length > 0 ? errors[0].reason : t('Стол в невалидном состоянии'),
        errors,
        win: false,
      };
    }
    if (this.require_30 && this.first_turn) {
      const pts = this.openingPoints();
      if (pts < OPENING_POINTS) {
        return {
          ok: false,
          reason: t('Самый первый ход игры - минимум %d очков (у вас %d)', OPENING_POINTS, pts),
          errors: [],
          win: false,
        };
      }
    }
    return { ...OK };
  }
  endTurn(): TurnResult {
    const check = this.checkTurn();
    if (!check.ok) return check;
    this.first_turn = false;
    this.removeEmptyRows();
    // Очки за выложенные в этот ход фишки: джокер считается по месту в ряду.
    const base = this.turnPoints();
    let multiplier = 1;
    if (this.mode === 'quick') {
      if (base > 0) this.combo[this.current] = (this.combo[this.current] ?? 0) + 1;
      else this.combo[this.current] = 0;
      multiplier = this.comboMultiplier(this.current);
    } else if (this.mode === 'timed') {
      multiplier = this.scoreMultiplier;
    }
    const gained = Math.round(base * multiplier);
    if (this.current >= 0 && this.current < this.scores.length) {
      this.scores[this.current] += gained;
    }
    if (this.hand().length === 0) {
      // Победный ход не вызывает advance(), поэтому сохраняем его отдельно
      // для последней подсветки стола (last_turn_tile_ids).
      this.last_turn_tile_ids = this.turn_placed.map((tile) => tile.id);
      this.turn_placed = [];
      if (this.mode === 'quick') {
        // Быстрая: пустая рука — бонус и новая рука, а не мгновенная победа.
        this.scores[this.current] += QUICK_EMPTY_BONUS;
        const bonus = QUICK_EMPTY_BONUS;
        if (this.scores[this.current] >= this.target) {
          this.winner = this.current;
          this.finished = true;
          return { ok: true, reason: '', errors: [], win: true, gained, multiplier, bonus };
        }
        if (this.refillHand(this.current)) {
          this.advance();
          return { ok: true, reason: '', errors: [], win: false, gained, multiplier, bonus, refilled: true };
        }
        this.finishByScore();
        return { ok: true, reason: '', errors: [], win: true, gained, multiplier, bonus };
      }
      this.winner = this.handSeat();
      this.finished = true;
      return { ok: true, reason: '', errors: [], win: true, gained, multiplier };
    }
    // Быстрая партия: первый, кто набрал целевые очки, побеждает.
    if (this.mode === 'quick' && this.scores[this.current] >= this.target) {
      this.last_turn_tile_ids = this.turn_placed.map((tile) => tile.id);
      this.turn_placed = [];
      this.winner = this.current;
      this.finished = true;
      return { ok: true, reason: '', errors: [], win: true, gained, multiplier };
    }
    this.advance();
    return { ...OK, gained, multiplier };
  }

  /** Множитель комбо быстрой партии: x1, x1.5, x2. */
  comboMultiplier(seat: number): number {
    const streak = Math.max(1, this.combo[seat] ?? 1);
    return Math.min(QUICK_COMBO_MAX, 1 + (streak - 1) * 0.5);
  }

  /** Новая рука после пустой руки в быстрой партии. */
  private refillHand(seat: number): boolean {
    const hand = this.players[seat]?.hand;
    if (!hand) return false;
    let any = false;
    while (hand.length < this.dealSize) {
      const tile = this.deck.draw();
      if (tile === null) break;
      hand.push(tile);
      any = true;
    }
    sortTiles(hand);
    return any;
  }

  /** Партия на время закончилась: побеждает игрок с наибольшими очками. */
  finishByTime(): number {
    return this.finishByScore();
  }

  /** Конец по очкам (таймер или опустевшая колода в быстрой партии). */
  finishByScore(): number {
    if (this.finished) return this.winner;
    this.finished = true;
    this.removeEmptyRows();
    let best = 0;
    for (let i = 1; i < this.scores.length; i += 1) {
      const betterPoints = this.scores[i] > this.scores[best];
      const tie = this.scores[i] === this.scores[best];
      // При равенстве очков выше тот, у кого меньше фишек в руке.
      const fewerTiles = tie && this.handSize(i) < this.handSize(best);
      if (betterPoints || fewerTiles) best = i;
    }
    this.winner = best;
    return best;
  }

  /** Очки за текущий ход (для подсказки и итогов). */
  turnPoints(): number {
    let total = 0;
    for (const tile of this.turn_placed) {
      for (const row of this.table) {
        const idx = row.tiles.findIndex((t2) => t2.id === tile.id);
        if (idx < 0) continue;
        const result = validateRow(row.tiles);
        if (tile.is_joker && result.ok) total += result.joker_values[tile.id] ?? 0;
        else total += tile.value;
        break;
      }
    }
    return total;
  }
  setTableRows(): { id: number; tiles: number[] }[] {
    const rows: { id: number; tiles: number[] }[] = [];
    for (const row of this.table) {
      if (row.tiles.length === 0) continue;
      const ids = row.tiles.map((t2) => t2.id);
      const id = row.id <= this._server_row_id_max ? row.id : 0;
      rows.push({ id, tiles: ids });
    }
    return rows;
  }
  // Стол для ЧЕРНОВИКА: id рядов уходят локальные, без обнуления новых —
  // как в оригинале (_build_draft_rows): по ним соперник узнаёт только что
  // созданный ряд, а commit отдельно шлёт нули (setTableRows).
  localTableRows(): { id: number; tiles: number[] }[] {
    const rows: { id: number; tiles: number[] }[] = [];
    for (const row of this.table) {
      if (row.tiles.length === 0) continue;
      rows.push({ id: row.id, tiles: row.tiles.map((t2) => t2.id) });
    }
    return rows;
  }
  tableStatus(): { ok: boolean; errors: { row: number; reason: string }[] } {
    const errors: { row: number; reason: string }[] = [];
    for (let i = 0; i < this.table.length; i += 1) {
      const tiles = this.table[i].tiles;
      if (tiles.length === 0) continue;
      const result = validateRow(tiles);
      if (!result.ok) errors.push({ row: i, reason: result.reason });
    }
    return { ok: errors.length === 0, errors };
  }
  openingPoints(): number {
    let total = 0;
    for (const tile of this.turn_placed) {
      for (const row of this.table) {
        const idx = this.indexOfTile(row, tile.id);
        if (idx < 0) continue;
        const result = validateRow(row.tiles);
        if (tile.is_joker && result.ok) total += result.joker_values[tile.id] ?? 0;
        else total += tile.value;
        break;
      }
    }
    return total;
  }
  private advance(): void {
    this.last_turn_tile_ids = this.turn_placed.map((t2) => t2.id);
    this.turn_placed = [];
    this.first_turn = false;
    this.checkpoints = [];
    this.current = (this.current + 1) % this.playerCount();
    this.takeTurnSnapshot();
  }
  saveCheckpoint(): boolean {
    if (this.finished || !this.turn_dirty) return false;
    this.checkpoints.push({
      table: this.captureTable(),
      hand: [...this.hand()],
      turn_placed: [...this.turn_placed],
    });
    while (this.checkpoints.length > MAX_CHECKPOINTS) this.checkpoints.shift();
    return true;
  }
  restoreCheckpoint(): boolean {
    if (this.finished || this.checkpoints.length === 0) return false;
    const snap = this.checkpoints.pop()!;
    this.applyTable(snap.table);
    this.players[this.handSeat()].hand = [...snap.hand];
    this.turn_placed = [...snap.turn_placed];
    this.turn_dirty = true;
    return true;
  }
  checkpointCount(): number {
    return this.checkpoints.length;
  }
  applyOps(ops: any[]): boolean {
    if (this.finished) return false;
    const created: Record<string, number> = {};
    for (const op of ops) {
      const kind = String(op.op ?? '');
      if (kind === 'place') {
        const row = this.resolveRef(String(op.to ?? ''), created);
        if (row === null) return false;
        if (!this.placeFromHand(Number(op.tile ?? -1), row.id, Number(op.index ?? 99))) return false;
      } else if (kind === 'move') {
        const src = this.resolveRef(String(op.from ?? ''), created);
        const dst = this.resolveRef(String(op.to ?? ''), created);
        if (src === null || dst === null) return false;
        if (!this.moveTile(src.id, Number(op.tile ?? -1), dst.id, Number(op.index ?? 99))) return false;
      } else {
        return false;
      }
    }
    return true;
  }
  // Итератор операций с ОБЩЕЙ картой созданных рядов: позволяет применять
  // `place`-операции по одной (для пошаговой анимации бота), не заводя при
  // этом отдельную строку на каждую фишку. Соответствует пакетной семантике
  // applyOps, но с разбиением по шагам.
  createOpsLooper(): (op: any) => boolean {
    const created: Record<string, number> = {};
    return (op: any): boolean => {
      if (this.finished) return false;
      const kind = String(op.op ?? '');
      if (kind === 'place') {
        const row = this.resolveRef(String(op.to ?? ''), created);
        if (row === null) return false;
        return this.placeFromHand(Number(op.tile ?? -1), row.id, Number(op.index ?? 99));
      }
      if (kind === 'move') {
        const src = this.resolveRef(String(op.from ?? ''), created);
        const dst = this.resolveRef(String(op.to ?? ''), created);
        if (src === null || dst === null) return false;
        return this.moveTile(src.id, Number(op.tile ?? -1), dst.id, Number(op.index ?? 99));
      }
      return false;
    };
  }
  private resolveRef(ref: string, created: Record<string, number>): GsRow | null {
    if (ref.startsWith('n')) {
      if (!(ref in created)) created[ref] = this.addRow().id;
      return this.rowById(created[ref]);
    }
    if (ref.startsWith('r')) return this.rowById(Number(ref.slice(1)));
    return null;
  }
  private removeEmptyRows(): void {
    this.table = this.table.filter((row) => row.tiles.length > 0);
  }
  captureTable(): TableSnapshotEntry[] {
    return this.table.map((r) => ({ id: r.id, tiles: [...r.tiles] }));
  }
  applyTable(data: TableSnapshotEntry[]): void {
    this.table = data.map((entry) => {
      const r = new GsRow(entry.id);
      r.tiles = [...entry.tiles];
      return r;
    });
  }
  takeTurnSnapshot(): void {
    this._snap_table = this.captureTable();
    this._snap_hand = [...this.players[this.handSeat()].hand];
    this.turn_dirty = false;
  }
  restoreTurnSnapshot(): boolean {
    if (this.finished) return false;
    this.applyTable(this._snap_table);
    this.players[this.handSeat()].hand = [...this._snap_hand];
    this.turn_placed = [];
    this.turn_dirty = false;
    return true;
  }
  keepLocalTurnFrom(prev: GameState | null): boolean {
    if (prev === null || prev.finished || this.finished) return false;
    if (this.local_seat < 0 || this.current !== this.local_seat) return false;
    if (!prev.turn_dirty || prev.turn_placed.length === 0) return false;
    if (JSON.stringify(prev.snapSignature) !== JSON.stringify(this.snapSignature)) return false;
    this.applyTable(prev.captureTable());
    this.turn_placed = [...prev.turn_placed];
    const handP = this.players[this.handSeat()];
    for (const tp of this.turn_placed) {
      const hi = handP.hand.findIndex((h) => h.id === tp.id);
      if (hi >= 0) handP.hand.splice(hi, 1);
    }
    // Джокер, снятый со стола заменой, есть только в локальной руке: сервер
    // о замене ещё не знает. Возвращаем его, иначе предпросмотр теряет фишку
    // и ход нельзя будет отправить.
    for (const tile of prev.hand()) {
      if (!tile.is_joker) continue;
      if (handP.hand.some((h) => h.id === tile.id)) continue;
      if (this.table.some((r) => r.tiles.some((t) => t.id === tile.id))) continue;
      handP.hand.push(tile);
    }
    sortTiles(handP.hand);
    this.turn_dirty = true;
    return true;
  }
  get snapSignature(): Array<{ id: number; ids: number[] }> {
    return this._snap_table.map((e) => ({ id: e.id, ids: e.tiles.map((t2) => t2.id) }));
  }
  private indexOfTile(row: GsRow, tileId: number): number {
    for (let i = 0; i < row.tiles.length; i += 1) {
      if (row.tiles[i].id === tileId) return i;
    }
    return -1;
  }
}

