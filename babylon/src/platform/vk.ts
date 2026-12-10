import type {
  DeviceKind,
  PlatformLeaderboard,
  PlatformPlayer,
  PlatformProgress,
} from './types';
import { BasePlatform } from './base';
import { browserWriteClipboard } from './browser';

// VK Games — единая платформа для ВКонтакте и Одноклассников.
// Одна и та же HTML5-игра запускается в iframe/WebView обеих соцсетей,
// а обмен данными идёт через VK Bridge. Поэтому отдельная сборка под ОК
// не нужна: достаточно одного dist-vk.
//
// Важно: библиотеку VK Bridge подключает отдельный Vite-плагин в <head>
// (см. vite.config.ts). Он же отправляет VKWebAppInit до загрузки основного
// бандла, чтобы уложиться в требование платформы «не позднее 30 секунд».
// Здесь мы работаем с уже загруженным window.vkBridge и повторная
// инициализация безопасна.

interface VkBridgeEvent {
  detail?: {
    type?: string;
    data?: unknown;
  };
}

interface VkBridgeApi {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  subscribe(cb: (event: VkBridgeEvent) => void): void;
}

declare global {
  interface Window {
    vkBridge?: VkBridgeApi;
  }
}

interface VkLaunchParams {
  vk_client?: string;
  vk_platform?: string;
  vk_language?: string;
  vk_app_id?: number | string;
  vk_ok_app_id?: number | string;
  vk_user_id?: number | string;
  vk_ok_user_id?: number | string;
  [key: string]: unknown;
}

const PROGRESS_KEY = 'dg_progress';
// VK Storage хранит строки; 4096 байт — верхняя граница на одно значение.
// Оставляем запас под JSON и не даём прогрессу молча не сохраниться.
const STORAGE_VALUE_LIMIT = 3800;

function bridge(): VkBridgeApi | null {
  try {
    return typeof window !== 'undefined' ? window.vkBridge ?? null : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function langCode(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 2) return null;
  return value.slice(0, 2).toLowerCase();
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

function parseLaunchFromUrl(): VkLaunchParams {
  const out: VkLaunchParams = {};
  try {
    if (typeof window === 'undefined' || !window.location) return out;
    const search = window.location.search ?? '';
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    params.forEach((value, key) => {
      out[key] = value;
    });
  } catch {
    /* ignore */
  }
  return out;
}

function isOkLaunch(launch: VkLaunchParams | null): boolean {
  if (!launch) return false;
  const client = String(launch.vk_client ?? '').toLowerCase();
  const platform = String(launch.vk_platform ?? '').toLowerCase();
  if (client === 'ok') return true;
  if (platform.includes('_ok')) return true;
  if (launch.vk_ok_app_id !== undefined && launch.vk_ok_app_id !== null) return true;
  if (launch.vk_ok_user_id !== undefined && launch.vk_ok_user_id !== null) return true;
  return false;
}

/**
 * VK Games / OK Games.
 *
 * Возможности платформы:
 * - VK Bridge: инициализация, параметры запуска, профиль, язык, устройство;
 * - VK Storage: облачное сохранение прогресса вместо localStorage;
 * - VK Ads: rewarded и interstitial только через VK Bridge;
 * - баннерная реклама;
 * - события сворачивания/восстановления WebView.
 *
 * Чего у VK Bridge нет и что остаётся на стороне игры:
 * - собственный сервер и WebSocket-мультиплеер работают как обычно;
 * - игровой лидерборд остаётся серверным (нативного API таблицы нет);
 * - покупки за голоса/ОКи не подключены (IAP в игре выключен).
 */
export class VkPlatform extends BasePlatform {
  readonly id = 'vk' as const;

  readonly supportsRewarded = true;
  readonly supportsRewardedByDesign = true;
  readonly supportsOnline = true;
  readonly menuAutoConnect = true;
  // VK Bridge не отдаёт общий mute-стейт: звук выключается внутри игры,
  // а пауза при сворачивании приходит событиями ViewHide/ViewRestore.
  readonly supportsAudio = false;
  readonly supportsFullscreen = false;
  readonly supportsReview = false;
  readonly supportsShortcut = false;
  readonly supportsPayments = false;

  private launch: VkLaunchParams | null = null;
  private lang: string | null = null;
  /** true, если игра запущена в Одноклассниках. */
  private ok = false;
  private player: PlatformPlayer | null = null;
  private subscribed = false;
  private pauseCbs: Array<() => void> = [];
  private resumeCbs: Array<() => void> = [];

  get isEmbedded(): boolean {
    if (this.launch) return true;
    try {
      if (typeof window === 'undefined') return false;
      if (window.self !== window.top) return true;
      return /(?:^|[?&])platform=vk(?:[&#]|$)/i.test(window.location?.search ?? '');
    } catch {
      // Доступ к window.top запрещён — значит, мы точно внутри iframe.
      return true;
    }
  }

  async init(): Promise<void> {
    const b = bridge();
    if (!b) return;
    try {
      // Повторная инициализация безопасна: первый вызов уже сделан
      // инлайн-скриптом в <head>, но при прямом импорте SDK сработает и этот.
      await withTimeout(b.send('VKWebAppInit', {}), 4000, null);
    } catch {
      /* bridge может быть ещё не готов — остальные вызовы всё равно попробуем */
    }
    const remote = await this.call<VkLaunchParams>('VKWebAppGetLaunchParams', {}, 5000);
    const fromUrl = parseLaunchFromUrl();
    this.launch = { ...fromUrl, ...(remote ?? {}) };
    this.ok = isOkLaunch(this.launch);
    this.lang = langCode(this.launch.vk_language)
      ?? langCode(typeof navigator !== 'undefined' ? navigator.language : null);
    this.subscribe();
    // Прогреваем rewarded-материалы заранее, чтобы кнопка «за рекламу»
    // открывалась без задержки. Ошибки платформы здесь не важны.
    void this.call('VKWebAppCheckNativeAds', { ad_format: 'reward' }, 5000);
  }

  private async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    ms = 10000,
  ): Promise<T | null> {
    const b = bridge();
    if (!b) return null;
    try {
      return await withTimeout<T | null>(b.send(method, params) as Promise<T | null>, ms, null);
    } catch {
      return null;
    }
  }

  private subscribe(): void {
    if (this.subscribed) return;
    const b = bridge();
    if (!b) return;
    this.subscribed = true;
    try {
      b.subscribe((event) => {
        const type = event.detail?.type;
        if (type === 'VKWebAppViewHide') this.fire(this.pauseCbs);
        else if (type === 'VKWebAppViewRestore') this.fire(this.resumeCbs);
      });
    } catch {
      /* ignore */
    }
  }

  private fire(callbacks: Array<() => void>): void {
    for (const cb of callbacks) {
      try {
        cb();
      } catch {
        /* один обработчик не должен ломать остальные */
      }
    }
  }

  onPause(cb: () => void): void {
    this.pauseCbs.push(cb);
    this.subscribe();
  }

  onResume(cb: () => void): void {
    this.resumeCbs.push(cb);
    this.subscribe();
  }

  async getPlayer(): Promise<PlatformPlayer | null> {
    if (this.player) return this.player;
    const data = await this.call<Record<string, unknown>>(
      'VKWebAppGetUserInfo',
      { use_local: this.ok },
      8000,
    );
    if (!data) return null;
    const source = asRecord(data.user) ?? data;
    const id = source.id ?? source.uid ?? source.user_id;
    if (id === undefined || id === null || String(id).trim() === '') return null;
    const first = String(source.first_name ?? '').trim();
    const last = String(source.last_name ?? '').trim();
    const name = [first, last].filter((part) => part !== '').join(' ').trim()
      || String(source.name ?? '').trim()
      || String(source.screen_name ?? '').trim();
    this.player = { uid: String(id), name, authorized: true };
    return this.player;
  }

  async openAuthDialog(): Promise<boolean> {
    // Пользователь уже авторизован в ВК/ОК до запуска игры: отдельного
    // диалога входа у игр нет. Для входа на игровой сервер используется
    // обычная форма ника/пароля.
    return false;
  }

  async getLeaderboardEntries(_name: string): Promise<PlatformLeaderboard> {
    // У VK Bridge нет клиентского API игрового лидерборда: игра ведёт
    // собственный серверный рейтинг, он и показывается в меню.
    return { entries: [], userRank: 0, error: 'unsupported' };
  }

  async reportLeaderboardScore(_name: string, _score: number): Promise<boolean> {
    return false;
  }

  getInterfaceLang(): string | null {
    return this.lang;
  }

  getDevice(): DeviceKind {
    const platform = String(this.launch?.vk_platform ?? '').toLowerCase();
    if (platform.includes('mobile_android')
      || platform.includes('mobile_iphone')
      || platform.includes('mobile_web')
      || platform.includes('mobile_ipad')) {
      return platform.includes('ipad') ? 'tablet' : 'mobile';
    }
    if (platform.includes('desktop_web')) return 'desktop';
    try {
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
      if (ua.includes('ipad') || ua.includes('tablet')) return 'tablet';
      if (ua.includes('android') || ua.includes('iphone') || ua.includes('ipod') || ua.includes('mobile')) {
        return 'mobile';
      }
      if (ua !== '') return 'desktop';
    } catch {
      /* ignore */
    }
    return 'unknown';
  }

  async storageGet(keys: string[]): Promise<Record<string, string | null>> {
    if (!bridge()) return super.storageGet(keys);
    const out: Record<string, string | null> = {};
    for (const key of keys) out[key] = null;
    if (keys.length === 0) return out;
    const result = await this.call<{ keys?: Array<{ key?: string; value?: string }> }>(
      'VKWebAppStorageGet',
      { keys },
      8000,
    );
    const list = result?.keys ?? [];
    for (const item of list) {
      if (!item || typeof item.key !== 'string') continue;
      if (!(item.key in out)) continue;
      out[item.key] = typeof item.value === 'string' ? item.value : null;
    }
    return out;
  }

  async storageSet(entries: Record<string, string>): Promise<void> {
    if (!bridge()) {
      await super.storageSet(entries);
      return;
    }
    const pairs = Object.entries(entries);
    await Promise.all(pairs.map(([key, value]) => this.call(
      'VKWebAppStorageSet',
      { key, value },
      8000,
    )));
  }

  async storageDelete(keys: string[]): Promise<void> {
    if (!bridge()) {
      await super.storageDelete(keys);
      return;
    }
    // Отдельного delete в VK Storage нет: очищаем значение пустой строкой.
    await Promise.all(keys.map((key) => this.call('VKWebAppStorageSet', { key, value: '' }, 8000)));
  }

  async loadProgress(): Promise<PlatformProgress | null> {
    if (!bridge()) {
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(PROGRESS_KEY) : null;
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const savedAt = Number(parsed.saved_at ?? 0);
        return { data: parsed, savedAt: Number.isFinite(savedAt) ? savedAt : 0 };
      } catch {
        return null;
      }
    }
    const raw = (await this.storageGet([PROGRESS_KEY]))[PROGRESS_KEY];
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const savedAt = Number(parsed.saved_at ?? 0);
      return { data: parsed, savedAt: Number.isFinite(savedAt) ? savedAt : 0 };
    } catch {
      return null;
    }
  }

  async saveProgress(data: Record<string, unknown>): Promise<boolean> {
    let raw = JSON.stringify(data);
    if (!bridge()) {
      try {
        localStorage.setItem(PROGRESS_KEY, raw);
        return true;
      } catch {
        return false;
      }
    }
    if (raw.length > STORAGE_VALUE_LIMIT) {
      // Не теряем самое важное, если прогресс вдруг разросся: обрезаем
      // длинные массивы, но оставляем настройки, монеты и статистику.
      const copy = { ...data } as Record<string, unknown>;
      const settings = asRecord(copy.settings);
      if (settings) {
        const compact = { ...settings };
        if (Array.isArray(compact.achievements)) compact.achievements = compact.achievements.slice(0, 24);
        if (Array.isArray(compact.owned_items)) compact.owned_items = compact.owned_items.slice(0, 24);
        if (Array.isArray(compact.player_names)) compact.player_names = compact.player_names.slice(0, 6);
        copy.settings = compact;
      }
      raw = JSON.stringify(copy);
    }
    if (raw.length > STORAGE_VALUE_LIMIT) {
      // Крайняя мера: отправляем только версию и настройки без тяжёлых
      // массивов. Лучше сохранить ядро прогресса, чем не сохранить ничего.
      const settings = asRecord(data.settings);
      raw = JSON.stringify({
        version: data.version ?? 1,
        saved_at: data.saved_at ?? Date.now(),
        settings: settings ? { ...settings, achievements: [], owned_items: [] } : {},
      });
    }
    await this.storageSet({ [PROGRESS_KEY]: raw });
    return true;
  }

  async showInterstitial(): Promise<boolean> {
    const result = await this.call<{ result?: boolean }>(
      'VKWebAppShowNativeAds',
      { ad_format: 'interstitial' },
      20000,
    );
    return result?.result === true;
  }

  async showRewarded(): Promise<boolean> {
    const result = await this.call<{ result?: boolean }>(
      'VKWebAppShowNativeAds',
      { ad_format: 'reward' },
      60000,
    );
    return result?.result === true;
  }

  setBannerVisible(visible: boolean): void {
    if (visible) {
      void this.call('VKWebAppShowBannerAd', { banner_location: 'bottom' }, 5000);
    } else {
      void this.call('VKWebAppHideBannerAd', {}, 5000);
    }
  }

  async writeClipboard(text: string): Promise<boolean> {
    const result = await this.call<{ result?: boolean }>(
      'VKWebAppCopyText',
      { text },
      5000,
    );
    if (result?.result === true) return true;
    return browserWriteClipboard(text);
  }

  isAudioEnabled(): boolean {
    // VK Bridge не сообщает mute-состояние платформы. Игра сама хранит
    // настройку звука и ставит его на паузу через ViewHide/ViewRestore.
    return true;
  }

  onAudioChange(_cb: (enabled: boolean) => void): void {
    // no-op
  }

  setAudioEnabled(_enabled: boolean): void {
    // no-op
  }
}
