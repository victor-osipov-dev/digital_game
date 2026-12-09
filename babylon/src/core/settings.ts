import { getLang, LangCode, resolveLang, setLang, t } from './lang';
import { getPlatformInterfaceLang, platform } from '../platform';
import { scheduleProgressSave } from './progress';
import { persistGet, persistSet } from './persist';

const KEY = 'dg.settings';
// Версия схемы настроек. v2: локальный дефолт — один человек против ботов,
// а статистика разделена на локальную и сетевую (серверную).
// v5: ежедневный вход и лучшая серия за ход.
// v9: раздельная громкость музыки и звуковых эффектов.
const SETTINGS_VERSION = 9;

export type { LangCode };

export type HandSort = 'color' | 'value';
export type GameMode = 'classic' | 'quick' | 'timed';

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 5;
// Максимальная длина имени игрока/ника — как на сервере (checkNick: 24).
export const MAX_NAME_LEN = 24;

// Лестница масштабов: маленький — ровно прежний ×1.0, большой — ×2.
export const TEXT_SCALES = [1.0, 1.3, 2.0];
export const FS_MIN = 12;
export const TILE_WIDTHS = [32, 40, 48, 60, 66, 72];
export const BOT_LEVEL_NAMES = ['Новичок', 'Любитель', 'Сложный', 'Невозможный'];

export const TEXT_SCALE_NAMES = ['Маленький', 'Средний', 'Большой'];
export const TILE_SIZE_NAMES = ['Крошечный', 'Маленький', 'Средний', 'Крупный', 'Большой', 'Максимум'];

export interface Settings {
  lang: LangCode;
  /** Язык площадки, при котором был сохранён lang (нужен, чтобы заметить смену в SDK). */
  lang_platform: string | null;
  sound: boolean;
  /** Громкость музыки и эффектов, 0…100 (независимо от выключателя звука). */
  music_volume: number;
  sfx_volume: number;
  player_count: number;
  require_30: boolean;
  player_names: string[];
  player_is_bot: boolean[];
  text_scale: number;
  tile_step: number;
  /** Игрок сам выбрал размер карточек — автодефолт его больше не трогает. */
  tile_step_custom: boolean;
  bot_level: number;
  bot_anim: boolean;
  /** Оформление стола и фишек (магазин тем). */
  table_theme: string;
  tile_palette: string;
  /** Порядок фишек в руке: по цвету или по значению. */
  hand_sort: HandSort;
  /** Мета: монеты, звания, достижения, покупки, ежедневная серия. */
  coins: number;
  xp: number;
  owned_items: string[];
  ads_removed: boolean;
  daily_last: string;
  daily_streak: number;
  achievements: string[];
  week_key: string;
  week_wins: number;
  games_since_ad: number;
  stat_games: number;
  stat_wins: number;
  stat_losses: number;
  /** Лучшая серия фишек, выложенная игроком за один ход (для достижений). */
  stat_best_run: number;
  /** Ежедневный вход: дата последнего бонуса и серия дней. */
  checkin_last: string;
  checkin_streak: number;
  /** Лучший результат испытания дня: дата и число звёзд (0…3). */
  daily_stars: number;
  daily_stars_day: string;
  settings_version: number;
}

function clampi(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

/** Процент громкости: целое 0…100, иначе значение по умолчанию. */
function volumePct(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? clampi(Math.round(n), 0, 100) : fallback;
}

/** Ширина экрана, начиная с которой считаем устройство компьютером. */
const DESKTOP_MIN_WIDTH = 900;
/** Значения, которые мог выставить автодефолт: «Средний» и «Максимум». */
const AUTO_TILE_STEPS = new Set([2, TILE_WIDTHS.length - 1]);

/**
 * Размер карточек по умолчанию: на компьютере/ноутбуке — максимальный,
 * на телефоне — средний (48 px). Игрок может поменять его в настройках.
 *
 * Игра часто живёт в iframe шириной ~720 px даже на большом мониторе,
 * поэтому смотрим ещё и на screen.width, а не только на innerWidth.
 */
export function defaultTileStep(): number {
  const width = typeof window === 'undefined'
    ? DESKTOP_MIN_WIDTH
    : Math.max(window.screen?.width ?? 0, window.innerWidth || 0);
  return width >= DESKTOP_MIN_WIDTH ? TILE_WIDTHS.length - 1 : 2;
}

function defaults(): Settings {
  return {
    lang: 'ru' as LangCode,
    lang_platform: null,
    sound: true,
    music_volume: 100,
    sfx_volume: 100,
    player_count: MIN_PLAYERS,
    require_30: false,
    player_names: [t('Вы'), t('Клара')],
    // По умолчанию один живой игрок против бота. Дополнительные места,
    // которые добавляет setPlayerCount, тоже становятся ботами.
    player_is_bot: [false, true],
    // Текст — «Средний», карточки — по размеру экрана (см. defaultTileStep).
    text_scale: 1,
    tile_step: defaultTileStep(),
    tile_step_custom: false,
    bot_level: 1,
    bot_anim: true,
    table_theme: 'emerald',
    tile_palette: 'ivory',
    hand_sort: 'color',
    coins: 0,
    xp: 0,
    owned_items: ['emerald', 'ivory'],
    ads_removed: false,
    daily_last: '',
    daily_streak: 0,
    achievements: [],
    week_key: '',
    week_wins: 0,
    games_since_ad: 0,
    stat_games: 0,
    stat_wins: 0,
    stat_losses: 0,
    stat_best_run: 0,
    checkin_last: '',
    checkin_streak: 0,
    daily_stars: 0,
    daily_stars_day: '',
    settings_version: SETTINGS_VERSION,
  };
}

let cache: Settings | null = null;

export function loadSettings(): Settings {
  if (cache) return cache;
  let parsed: any = {};
  try {
    parsed = JSON.parse(persistGet(KEY) ?? '{}') as any;
  } catch {
    parsed = {};
  }
  // Язык применяем ДО defaults(): имена игроков по умолчанию создаются
  // через t() и должны быть на выбранном языке. Для первого запуска
  // (сохранений ещё нет) дефолт — язык интерфейса площадки, иначе en
  // (требование Playgama 3.4.1); ручная настройка всегда приоритетнее.
  const storedLang = parsed.lang === 'en' || parsed.lang === 'ru' ? parsed.lang : null;
  const sdkLang = getPlatformInterfaceLang();
  const recordedPlatform = typeof parsed.lang_platform === 'string' ? parsed.lang_platform : null;
  // Если в панели площадки сменили язык, он выигрывает у сохранённого.
  // Иначе сохраняем ручной выбор игрока между перезагрузками.
  // Требование Playgama 3.4.1: дефолт en, 'ru' — только если площадка русская.
  const lang = resolveLang(
    storedLang,
    sdkLang ?? (platform.id === 'playgama' ? 'en' : null),
    recordedPlatform,
  );
  setLang(lang);
  const d = defaults();
  const playerCount = clampi(Number(parsed.player_count ?? d.player_count), MIN_PLAYERS, MAX_PLAYERS);
  let playerIsBot: boolean[] = Array.isArray(parsed.player_is_bot)
    ? parsed.player_is_bot.map((v: unknown) => Boolean(v))
    : [...d.player_is_bot];
  // Миграция старых сохранений: раньше дефолтом были два человека.
  // Теперь локальная игра по умолчанию — первый игрок против ботов.
  // Осознанную настройку «все люди» после v2 не трогаем.
  const version = Number(parsed.settings_version ?? 1);
  // v7: прежний автодефолт мог ошибиться внутри iframe (ширина 720 px даже
  // на большом мониторе), поэтому пересчитываем его по screen.width. Явный
  // выбор игрока (не 2 и не 5) сохраняем и помечаем как ручной.
  const savedTileStep = Number(parsed.tile_step);
  const hasSavedTile = Number.isFinite(savedTileStep);
  const tileCustom = parsed.tile_step_custom === true
    || (version < 7 && hasSavedTile && !AUTO_TILE_STEPS.has(savedTileStep));
  const tileStep = version < 3 || !tileCustom || !hasSavedTile
    ? d.tile_step
    : clampi(savedTileStep, 0, TILE_WIDTHS.length - 1);
  if (version < 2 && playerIsBot.length > 0 && playerIsBot.every((isBot) => !isBot)) {
    playerIsBot = Array.from({ length: playerCount }, (_, i) => i > 0);
  }
  const s: Settings = {
    lang,
    lang_platform: sdkLang ? sdkLang.toLowerCase().slice(0, 2) : null,
    sound: typeof parsed.sound === 'boolean' ? parsed.sound : d.sound,
    music_volume: volumePct(parsed.music_volume, d.music_volume),
    sfx_volume: volumePct(parsed.sfx_volume, d.sfx_volume),
    player_count: playerCount,
    require_30: typeof parsed.require_30 === 'boolean' ? parsed.require_30 : d.require_30,
    player_names: Array.isArray(parsed.player_names) ? parsed.player_names.map(String) : [...d.player_names],
    player_is_bot: playerIsBot,
    text_scale: clampi(version < 3 ? d.text_scale : Number(parsed.text_scale ?? d.text_scale), 0, TEXT_SCALES.length - 1),
    tile_step: tileStep,
    tile_step_custom: tileCustom,
    bot_level: clampi(Number(parsed.bot_level ?? d.bot_level), 0, BOT_LEVEL_NAMES.length - 1),
    bot_anim: typeof parsed.bot_anim === 'boolean' ? parsed.bot_anim : d.bot_anim,
    table_theme: typeof parsed.table_theme === 'string' && parsed.table_theme ? parsed.table_theme : d.table_theme,
    tile_palette: typeof parsed.tile_palette === 'string' && parsed.tile_palette ? parsed.tile_palette : d.tile_palette,
    hand_sort: parsed.hand_sort === 'value' ? 'value' : 'color',
    coins: Math.max(0, Number(parsed.coins ?? 0)),
    xp: Math.max(0, Number(parsed.xp ?? 0)),
    owned_items: Array.isArray(parsed.owned_items)
      ? parsed.owned_items.map(String)
      : [...d.owned_items],
    ads_removed: parsed.ads_removed === true,
    daily_last: typeof parsed.daily_last === 'string' ? parsed.daily_last : '',
    daily_streak: Math.max(0, Number(parsed.daily_streak ?? 0)),
    achievements: Array.isArray(parsed.achievements) ? parsed.achievements.map(String) : [],
    week_key: typeof parsed.week_key === 'string' ? parsed.week_key : '',
    week_wins: Math.max(0, Number(parsed.week_wins ?? 0)),
    games_since_ad: Math.max(0, Number(parsed.games_since_ad ?? 0)),
    stat_games: Math.max(0, Number(parsed.stat_games ?? 0)),
    stat_wins: Math.max(0, Number(parsed.stat_wins ?? 0)),
    stat_losses: Math.max(0, Number(parsed.stat_losses ?? 0)),
    stat_best_run: Math.max(0, Number(parsed.stat_best_run ?? 0)),
    checkin_last: typeof parsed.checkin_last === 'string' ? parsed.checkin_last : '',
    checkin_streak: Math.max(0, Number(parsed.checkin_streak ?? 0)),
    daily_stars: clampi(Number(parsed.daily_stars ?? 0), 0, 3),
    daily_stars_day: typeof parsed.daily_stars_day === 'string' ? parsed.daily_stars_day : '',
    settings_version: SETTINGS_VERSION,
  };
  cache = s;
  fixup();
  applyLang(s.lang);
  return s;
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const sdkLang = getPlatformInterfaceLang();
  const s = {
    ...loadSettings(),
    ...patch,
    // Запоминаем язык площадки, при котором сделан выбор, чтобы позже
    // отличить смену языка в панели от ручной настройки игрока.
    lang_platform: sdkLang ? sdkLang.toLowerCase().slice(0, 2) : null,
  };
  cache = s;
  fixup();
  // saved_at нужен для выбора более свежей копии между устройством и облаком.
  const saved_at = Date.now();
  const payload = { ...s, saved_at };
  try {
    localStorage.setItem(KEY, JSON.stringify(payload));
  } catch {
    /* приватный режим/квота — игра продолжает работать в памяти */
  }
  scheduleProgressSave({ version: 1, saved_at, settings: payload });
  // Один батч-записи в Bridge storage (требование Playgama 3.2.1).
  // Обычный localStorage выше остаётся мгновенным локальным источником.
  persistSet(KEY, JSON.stringify(s));
  applyLang(s.lang);
  return s;
}

// Имена новых мест за столом: не «Игрок 2», а живой персонаж. Порядок
// фиксирован, поэтому при увеличении числа игроков имена не повторяются.
const SEAT_NAMES = ['Тимофей', 'Клара', 'Аркадий', 'Макс', 'Лена'];

// Имя по умолчанию для пустого поля «Настройки партии»: живое имя персонажа
// на текущем языке, а не безликое «Игрок 1». Своё прежнее имя не считаем
// занятым — очистка поля возвращает то же имя, а не следующее по списку.
export function freshPlayerName(index: number): string {
  if (!cache) loadSettings();
  const s = cache!;
  const used = new Set(
    s.player_names
      .map((name, i) => (i === index ? '' : name.trim().toLowerCase()))
      .filter((name) => name !== ''),
  );
  const pool = SEAT_NAMES.map((name) => t(name));
  for (let i = 0; i < pool.length; i += 1) {
    const candidate = pool[(index + i) % pool.length];
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return pool[index % pool.length];
}

function fixup(): void {
  const s = cache!;
  while (s.player_names.length < s.player_count) {
    const index = s.player_names.length;
    s.player_names.push(index === 0 ? t('Игрок %d', 1) : freshPlayerName(index));
  }
  while (s.player_names.length > s.player_count) s.player_names.pop();
  // Новые места (после увеличения числа игроков) — по умолчанию боты,
  // чтобы локальная игра оставалась «один человек против ботов».
  while (s.player_is_bot.length < s.player_count) s.player_is_bot.push(true);
  while (s.player_is_bot.length > s.player_count) s.player_is_bot.pop();
}

function applyLang(code: LangCode): void {
  if (getLang() !== code) setLang(code);
}

// Размер шрифта: база × шкала, но не ниже читаемого минимума.
export function fs(base: number): number {
  const s = loadSettings();
  const idx = clampi(s.text_scale, 0, TEXT_SCALES.length - 1);
  return Math.max(FS_MIN, Math.round(base * TEXT_SCALES[idx]));
}

// Тот же размер с потолком по шкале («Средний» — cap 1).
export function fsCapped(base: number, capScale: number): number {
  const s = loadSettings();
  const idx = clampi(Math.min(s.text_scale, capScale), 0, TEXT_SCALES.length - 1);
  return Math.max(FS_MIN, Math.round(base * TEXT_SCALES[idx]));
}

// Размер интерактивного контроля, растёт со шкалой текста.
export function touch(base: number): number {
  const s = loadSettings();
  const idx = clampi(s.text_scale, 0, TEXT_SCALES.length - 1);
  return Math.max(1, Math.round(base * TEXT_SCALES[idx]));
}

export function touchCapped(base: number, capScale: number): number {
  const s = loadSettings();
  const idx = clampi(Math.min(s.text_scale, capScale), 0, TEXT_SCALES.length - 1);
  return Math.max(1, Math.round(base * TEXT_SCALES[idx]));
}

// Ширина контрола с потолком по ширине окна (44%).
export function touchW(base: number, vw?: number): number {
  const w = touch(base);
  const view = vw ?? (typeof window !== 'undefined' ? window.innerWidth : 576);
  return Math.min(w, Math.floor(view * 0.44));
}

// Размер фишки: idx 0 — квадрат, остальные — высота ×1.4.
export function tileSize(): { x: number; y: number } {
  const s = loadSettings();
  const idx = clampi(s.tile_step, 0, TILE_WIDTHS.length - 1);
  const w = TILE_WIDTHS[idx];
  if (idx === 0) return { x: w, y: w };
  return { x: w, y: Math.round(w * 1.4 * 100) / 100 };
}

export function isBot(index: number): boolean {
  const s = loadSettings();
  if (index < 0 || index >= s.player_is_bot.length) return false;
  return s.player_is_bot[index];
}

export function setBot(index: number, value: boolean): void {
  const s = loadSettings();
  if (index >= 0 && index < s.player_is_bot.length) {
    s.player_is_bot[index] = value;
    saveSettings({});
  }
}

export function setPlayerCount(n: number): void {
  const s = loadSettings();
  s.player_count = clampi(n, MIN_PLAYERS, MAX_PLAYERS);
  saveSettings({});
}

export function setPlayerName(index: number, value: string): void {
  const s = loadSettings();
  if (index >= 0 && index < s.player_names.length) {
    const cleaned = value.trim().slice(0, MAX_NAME_LEN);
    s.player_names[index] = cleaned !== '' ? cleaned : t('Игрок %d', index + 1);
    saveSettings({});
  }
}

export function setLanguage(code: LangCode): void {
  saveSettings({ lang: code === 'en' ? 'en' : 'ru' });
}

// Локальная статистика: только партии «один человек против ботов».
// Игра засчитывается в момент запуска, а победа/поражение — по её итогу.
// Hot-seat (два и более человека на одном устройстве) сюда не попадает,
// сетевые партии считает сервер и в локальные счётчики они не входят.
export function recordLocalGameStarted(): void {
  const s = loadSettings();
  s.stat_games += 1;
  saveSettings({});
}

export function recordLocalGameResult(won: boolean): void {
  const s = loadSettings();
  if (won) s.stat_wins += 1;
  else s.stat_losses += 1;
  saveSettings({});
}
