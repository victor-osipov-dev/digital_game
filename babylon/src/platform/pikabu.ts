import type {
  DeviceKind,
  PlatformLeaderboard,
  PlatformPlayer,
  PlatformProgress,
} from './types';
import { BasePlatform } from './base';

// Пикабу Игры (games.pikabu.ru).
//
// Особенности платформы:
// - билд игры лежит на собственном HTTPS-сервере, Пикабу только встраивает
//   его в iframe. Поэтому сборка ничем не отличается от обычного сайта,
//   кроме подключённого SDK;
// - SDK — скрипт https://games.pikabu.ru/sdk/sdk.js, который создаёт
//   глобальный PkbSDK. Он работает ТОЛЬКО внутри страницы игры на Пикабу
//   или в тестовом окружении Студии; вне площадки init завершится ошибкой,
//   и провайдер тихо откатывается на localStorage;
// - PkbSDK.init() вызывается ровно один раз, дальше используется sdk;
// - sdk.gameStarted() сообщает платформе, что игра загружена.

const SDK_SRC = 'https://games.pikabu.ru/sdk/sdk.js';
const PROGRESS_KEY = 'dg_progress';
// Лимит облачного хранилища Пикабу — 200 КБ на все ключи. Наш прогресс
// заметно меньше, но слишком длинное значение лучше не отправлять молча:
// сохраняем только ядро (см. compactProgress в vk.ts — та же идея).
const STORAGE_VALUE_LIMIT = 120 * 1024;
// Не чаще одного flush() в 5 секунд: у Пикабу лимит 100 запросов на
// сохранение за 5 минут, а автосохранение SDK делает само.
const FLUSH_INTERVAL_MS = 5000;

interface PkbAdResult {
  rendered?: boolean;
  reason?: string;
  reward?: boolean;
}

interface PkbAdApi {
  isSupported?: boolean;
  canShow?: () => Promise<boolean>;
  show?: () => Promise<PkbAdResult>;
}

interface PkbPlayer {
  id?: string | number;
  name?: string;
  avatar?: string;
  isAuthorized?: boolean;
}

interface PkbStorage {
  get(key: string): unknown;
  set(key: string, value: unknown): unknown;
  remove(key: string): unknown;
  getAll(): Record<string, unknown>;
  clear(): void;
  flush(): Promise<{ success?: boolean; reason?: string }>;
}

interface PkbSdk {
  ads?: {
    fullscreen?: PkbAdApi;
    preloader?: PkbAdApi;
    rewarded?: PkbAdApi;
  };
  storage?: PkbStorage;
  player?: PkbPlayer;
  auth?: { openAuthDialog(): Promise<void> };
  gameStarted?: () => void;
  on?: (event: string, cb: (...args: unknown[]) => void) => void;
  once?: (event: string, cb: (...args: unknown[]) => void) => void;
}

interface PkbSdkGlobal {
  init(): Promise<PkbSdk>;
}

declare global {
  interface Window {
    PkbSDK?: PkbSdkGlobal;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let done = false;
    const finish = (value: T): void => {
      if (done) return;
      done = true;
      try {
        clearTimeout(timer);
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    try {
      promise.then((value) => finish(value), () => finish(fallback));
    } catch {
      finish(fallback);
    }
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/**
 * Пикабу Игры.
 *
 * Что подключено:
 * - PkbSDK: инициализация, gameStarted, профиль, авторизация;
 * - облачные сохранения (обязательны по требованиям площадки);
 * - реклама: fullscreen (interstitial) и rewarded. Preloader сознательно не
 *   используем — он доступен только до gameStarted и сильнее всего бьёт по
 *   метрикам; площадка разрешает не вызывать рекламу вообще;
 * - автопауза и отключение звука при скрытии вкладки уже реализованы в игре.
 *
 * Чего у SDK нет и что остаётся на стороне игры:
 * - нативного лидерборда: остаётся серверный рейтинг;
 * - событий паузы: игре достаточно visibilitychange/blur;
 * - IAP не подключены (в игре нет платных покупок).
 */
export class PikabuPlatform extends BasePlatform {
  readonly id = 'pikabu' as const;

  readonly supportsRewarded = true;
  readonly supportsRewardedByDesign = true;
  readonly supportsOnline = true;
  readonly menuAutoConnect = true;
  // SDK не даёт общего mute-состояния: звук выключается внутри игры,
  // а при скрытии вкладки глушится общими обработчиками main.ts.
  readonly supportsAudio = false;
  readonly supportsPayments = false;

  private sdkPromise: Promise<PkbSdk | null> | null = null;
  private lastFlush = 0;

  get isEmbedded(): boolean {
    try {
      if (typeof window === 'undefined') return false;
      if (window.self !== window.top) return true;
      return /(?:^|[?&])platform=pikabu(?:[&#]|$)/i.test(window.location?.search ?? '');
    } catch {
      // Доступ к window.top запрещён — значит, мы точно внутри iframe.
      return true;
    }
  }

  async init(): Promise<void> {
    // Скрипт SDK уже стоит тегом в <head> (см. vite.config.ts), поэтому
    // к моменту init он обычно в пути. Ждём недолго: если SDK недоступен,
    // игра всё равно должна стартовать.
    await withTimeout(this.ready(), 1500, null);
  }

  /** Единственный вызов PkbSDK.init(); повторные обращения ждут тот же промис. */
  private ready(): Promise<PkbSdk | null> {
    if (!this.sdkPromise) this.sdkPromise = this.loadSdk();
    return this.sdkPromise;
  }

  private async loadSdk(): Promise<PkbSdk | null> {
    const sdk = await withTimeout(this.initSdk(), 9000, null);
    if (sdk) this.subscribe(sdk);
    return sdk;
  }

  private async initSdk(): Promise<PkbSdk | null> {
    try {
      let ctor = typeof window !== 'undefined' ? window.PkbSDK : undefined;
      if (!ctor) {
        await this.injectScript();
        ctor = typeof window !== 'undefined' ? window.PkbSDK : undefined;
      }
      if (!ctor || typeof ctor.init !== 'function') return null;
      const sdk = await ctor.init();
      return sdk ?? null;
    } catch {
      // Вне площадки init отклоняется — это нормальный сценарий.
      return null;
    }
  }

  /** Фолбэк для dev-режима и прямого запуска: тега в <head> может не быть. */
  private injectScript(): Promise<void> {
    return new Promise((resolve) => {
      try {
        if (typeof document === 'undefined') {
          resolve();
          return;
        }
        const existing = document.querySelector<HTMLScriptElement>(`script[src="${SDK_SRC}"]`);
        if (existing) {
          if (existing.dataset.dgLoaded === '1') {
            resolve();
            return;
          }
          existing.addEventListener('load', () => resolve(), { once: true });
          existing.addEventListener('error', () => resolve(), { once: true });
          return;
        }
        const el = document.createElement('script');
        el.src = SDK_SRC;
        el.async = true;
        el.addEventListener('load', () => {
          el.dataset.dgLoaded = '1';
          resolve();
        }, { once: true });
        el.addEventListener('error', () => resolve(), { once: true });
        document.head.appendChild(el);
      } catch {
        resolve();
      }
    });
  }

  private subscribe(sdk: PkbSdk): void {
    try {
      // Ошибки автосохранения полезно видеть в консоли: при REVISION_CONFLICT
      // платформа просит перезагрузить игру, иначе прогресс не сохранится.
      sdk.on?.('storageSaveError', (reason) => {
        console.warn('[pikabu] storage save error:', reason);
      });
    } catch {
      /* ignore */
    }
  }

  gameReady(): void {
    void this.ready().then((sdk) => {
      if (!sdk) return;
      try {
        sdk.gameStarted?.();
      } catch {
        /* площадка не должна ломать запуск */
      }
    });
  }

  private async adApi(kind: 'fullscreen' | 'rewarded'): Promise<PkbAdApi | null> {
    const sdk = await this.ready();
    return sdk?.ads?.[kind] ?? null;
  }

  /** canShow() может не быть в старых версиях SDK — тогда пробуем показ. */
  private async canShow(ad: PkbAdApi): Promise<boolean> {
    if (ad.isSupported === false) return false;
    if (typeof ad.canShow !== 'function') return true;
    return withTimeout(ad.canShow(), 4000, false);
  }

  private async showAd(ad: PkbAdApi, timeoutMs: number): Promise<PkbAdResult | null> {
    if (typeof ad.show !== 'function') return null;
    return withTimeout(ad.show(), timeoutMs, null);
  }

  async showInterstitial(): Promise<boolean> {
    const ad = await this.adApi('fullscreen');
    if (!ad) return false;
    try {
      if (!(await this.canShow(ad))) return false;
      const result = await this.showAd(ad, 20000);
      return result?.rendered === true;
    } catch {
      return false;
    }
  }

  async showRewarded(): Promise<boolean> {
    const ad = await this.adApi('rewarded');
    if (!ad) return false;
    try {
      if (!(await this.canShow(ad))) return false;
      const result = await this.showAd(ad, 60000);
      // Награда только при полном просмотре: rendered + reward.
      return result?.rendered === true && result.reward === true;
    } catch {
      return false;
    }
  }

  async getPlayer(): Promise<PlatformPlayer | null> {
    const sdk = await this.ready();
    const player = sdk?.player;
    if (!player || player.id === undefined || player.id === null) return null;
    const uid = String(player.id).trim();
    if (uid === '') return null;
    return {
      uid,
      name: String(player.name ?? '').trim(),
      authorized: player.isAuthorized === true,
    };
  }

  async openAuthDialog(): Promise<boolean> {
    const sdk = await this.ready();
    if (!sdk?.auth || typeof sdk.auth.openAuthDialog !== 'function') return false;
    if (sdk.player?.isAuthorized === true) return true;
    try {
      await withTimeout(sdk.auth.openAuthDialog(), 120000, undefined);
    } catch {
      /* пользователь закрыл окно — это не ошибка */
    }
    return Boolean(sdk.player?.isAuthorized);
  }

  async getLeaderboardEntries(_name: string): Promise<PlatformLeaderboard> {
    // У SDK нет клиентского API игрового лидерборда: игра ведёт
    // собственный серверный рейтинг, он и показывается в меню.
    return { entries: [], userRank: 0, error: 'unsupported' };
  }

  async reportLeaderboardScore(_name: string, _score: number): Promise<boolean> {
    return false;
  }

  getInterfaceLang(): string | null {
    // Площадка русскоязычная, интерфейс игры должен быть русским по умолчанию.
    return 'ru';
  }

  getDevice(): DeviceKind {
    const ua = this.userAgent();
    if (ua === '') return 'unknown';
    if (ua.includes('ipad') || ua.includes('tablet')) return 'tablet';
    if (ua.includes('android') || ua.includes('iphone') || ua.includes('ipod') || ua.includes('mobile')) {
      return 'mobile';
    }
    return 'desktop';
  }

  private userAgent(): string {
    try {
      const win = typeof window !== 'undefined' ? window : null;
      const ua = win?.navigator?.userAgent;
      if (typeof ua === 'string') return ua.toLowerCase();
    } catch {
      /* ignore */
    }
    try {
      return typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
        ? navigator.userAgent.toLowerCase()
        : '';
    } catch {
      return '';
    }
  }

  async storageGet(keys: string[]): Promise<Record<string, string | null>> {
    const sdk = await this.ready();
    if (!sdk?.storage) return super.storageGet(keys);
    const out: Record<string, string | null> = {};
    for (const key of keys) {
      try {
        const value = sdk.storage.get(key);
        out[key] = value === undefined || value === null ? null : this.asString(value);
      } catch {
        out[key] = null;
      }
    }
    return out;
  }

  async storageSet(entries: Record<string, string>): Promise<void> {
    const sdk = await this.ready();
    if (!sdk?.storage) {
      await super.storageSet(entries);
      return;
    }
    try {
      for (const [key, value] of Object.entries(entries)) sdk.storage.set(key, value);
      void this.flush(sdk);
    } catch {
      await super.storageSet(entries);
    }
  }

  async storageDelete(keys: string[]): Promise<void> {
    const sdk = await this.ready();
    if (!sdk?.storage) {
      await super.storageDelete(keys);
      return;
    }
    try {
      for (const key of keys) sdk.storage.remove(key);
      void this.flush(sdk);
    } catch {
      await super.storageDelete(keys);
    }
  }

  /** Явное сохранение на сервер, но не чаще раза в 5 секунд (лимит площадки). */
  private async flush(sdk: PkbSdk): Promise<void> {
    const now = Date.now();
    if (now - this.lastFlush < FLUSH_INTERVAL_MS) return;
    this.lastFlush = now;
    try {
      if (typeof sdk.storage?.flush !== 'function') return;
      const result = await withTimeout(sdk.storage.flush(), 4000, null);
      if (result && result.success === false && result.reason) {
        console.warn('[pikabu] storage flush failed:', result.reason);
      }
    } catch {
      /* автосохранение SDK повторит запись само */
    }
  }

  private asString(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }

  async loadProgress(): Promise<PlatformProgress | null> {
    const sdk = await this.ready();
    if (!sdk?.storage) return this.loadLocalProgress();
    let raw: string | null = null;
    try {
      const value = sdk.storage.get(PROGRESS_KEY);
      raw = value === undefined || value === null ? null : this.asString(value);
    } catch {
      return this.loadLocalProgress();
    }
    if (!raw) return this.loadLocalProgress();
    return this.parseProgress(raw);
  }

  private loadLocalProgress(): PlatformProgress | null {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PROGRESS_KEY) : null;
      if (!raw) return null;
      return this.parseProgress(raw);
    } catch {
      return null;
    }
  }

  private parseProgress(raw: string): PlatformProgress | null {
    try {
      const parsed = asRecord(JSON.parse(raw));
      if (!parsed) return null;
      const savedAt = Number(parsed.saved_at ?? 0);
      return { data: parsed, savedAt: Number.isFinite(savedAt) ? savedAt : 0 };
    } catch {
      return null;
    }
  }

  async saveProgress(data: Record<string, unknown>): Promise<boolean> {
    let raw = JSON.stringify(data);
    if (raw.length > STORAGE_VALUE_LIMIT) {
      // Не теряем ядро прогресса, если он вдруг разросся: оставляем версию,
      // метку времени и настройки без тяжёлых массивов.
      const settings = asRecord(data.settings);
      raw = JSON.stringify({
        version: data.version ?? 1,
        saved_at: data.saved_at ?? Date.now(),
        settings: settings ? { ...settings, achievements: [], owned_items: [] } : {},
      });
    }
    const sdk = await this.ready();
    if (!sdk?.storage) {
      try {
        localStorage.setItem(PROGRESS_KEY, raw);
        return true;
      } catch {
        return false;
      }
    }
    try {
      sdk.storage.set(PROGRESS_KEY, raw);
      void this.flush(sdk);
      return true;
    } catch {
      return false;
    }
  }

  isAudioEnabled(): boolean {
    return true;
  }

  onAudioChange(_cb: (enabled: boolean) => void): void {
    // no-op: у площадки нет управления звуком
  }

  setAudioEnabled(_enabled: boolean): void {
    // no-op
  }
}
