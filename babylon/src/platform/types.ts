// Платформенный слой: единый интерфейс для всех браузерных площадок
// (Яндекс Игры, CrazyGames, GameDistribution, Playgama, свой сайт / standalone).
//
// Правила:
// - игра вызывает только PlatformAPI и никогда не обращается к SDK
//   площадок напрямую;
// - провайдер обязан никогда не ронять игру: любой вызов SDK обёрнут,
//   при отсутствии SDK всё превращается в no-op;
// - инициализация ограничена таймаутом и не блокирует запуск игры.
export type PlatformId =
  | 'yandex'
  | 'gamepush'
  | 'crazygames'
  | 'youtube'
  | 'gamedistribution'
  | 'playgama'
  | 'mirra'
  | 'vk'
  | 'pikabu'
  | 'standalone';

export type DeviceKind = 'desktop' | 'mobile' | 'tablet' | 'tv' | 'unknown';

export interface PlatformPlayer {
  uid: string;
  name: string;
  authorized: boolean;
}

export interface PlatformLeaderboardEntry {
  name: string;
  score: number;
  rank: number;
}

export interface PlatformLeaderboard {
  entries: PlatformLeaderboardEntry[];
  userRank: number;
  error?: string;
}

export interface PlatformProgress {
  data: Record<string, unknown>;
  savedAt: number;
}

export interface PlatformProduct {
  id: string;
  price?: number | string;
  currency?: string;
}

export interface PlatformAPI {
  readonly id: PlatformId;
  /** Игра запущена внутри iframe площадки (а не отдельной страницей). */
  readonly isEmbedded: boolean;
  /** Площадка умеет видеорекламу с вознаграждением (динамически — по доступности). */
  readonly supportsRewarded: boolean;
  /**
   * Rewarded-реклама предусмотрена самой сборкой/площадкой, даже если SDK
   * ещё не загрузился или реклама временно недоступна. По этому флагу
   * кнопки награды помечаются значком «Реклама» на всех платформах.
   */
  readonly supportsRewardedByDesign: boolean;
  /** Онлайн-партии и серверный рейтинг доступны на площадке. */
  readonly supportsOnline: boolean;
  /** Автоподключение к игровому серверу из главного меню. */
  readonly menuAutoConnect: boolean;
  /** У площадки есть API управления звуком (mute/audio state). */
  readonly supportsAudio: boolean;
  /** Площадка умеет управлять полноэкранным режимом. */
  readonly supportsFullscreen: boolean;
  /** Площадка умеет запрашивать оценку игры. */
  readonly supportsReview: boolean;
  /** Площадка умеет внутриигровые покупки (IAP). */
  readonly supportsPayments: boolean;
  /** Площадка умеет предлагать ярлык на рабочий стол. */
  readonly supportsShortcut: boolean;
  /** Подключение SDK. Никогда не бросает исключение. */
  init(): Promise<void>;
  /** Игра загрузилась и готова к взаимодействию (Yandex Game Ready и аналоги). */
  gameReady(): void;
  /** Игрок начал/возобновил игровой процесс. */
  gameplayStart(): void;
  /** Игровой процесс приостановлен/завершён. */
  gameplayStop(): void;
  /** Партия завершена: платформа получает level_completed/level_failed. */
  levelCompleted(won: boolean): void;
  /**
   * Прочитать ключи сохранения одним вызовом (требование Playgama Bridge).
   * Возвращает значения или null для отсутствующих ключей.
   */
  storageGet(keys: string[]): Promise<Record<string, string | null>>;
  /** Записать изменённые ключи сохранения одним вызовом. */
  storageSet(entries: Record<string, string>): Promise<void>;
  /** Удалить ключи сохранения. */
  storageDelete(keys: string[]): Promise<void>;
  /** Платформа сейчас разрешает звук (Playgama platform.isAudioEnabled). */
  isAudioEnabled(): boolean;
  /** Подписка на изменения разрешения звука платформой. */
  onAudioState(cb: (enabled: boolean) => void): void;
  /**
   * Полноэкранная реклама в логической паузе.
   * @returns true — реклама была показана, false — пропущена/ошибка.
   * Никогда не бросает исключение и всегда завершается (есть таймаут).
   */
  showInterstitial(): Promise<boolean>;
  /**
   * Видеореклама с вознаграждением (только после явного согласия игрока).
   * @returns true — просмотр засчитан, можно выдавать награду.
   */
  showRewarded(): Promise<boolean>;
  /** Профиль площадки без диалога входа (у гостя возвращается lite-ID). */
  getPlayer(): Promise<PlatformPlayer | null>;
  /** Явный диалог входа площадки; вызывается только после нажатия игрока. */
  openAuthDialog(): Promise<boolean>;
  /** Платформенная таблица; ошибка не должна скрывать серверный топ. */
  getLeaderboardEntries(name: string): Promise<PlatformLeaderboard>;
  /** Запись очков в таблицу площадки из подтверждённых сервером данных. */
  reportLeaderboardScore(name: string, score: number): Promise<boolean>;
  /** Язык интерфейса площадки в формате 'ru' | 'en' | ..., null — неизвестен. */
  getInterfaceLang(): string | null;
  getDevice(): DeviceKind;
  /**
   * Облачное сохранение прогресса площадки. null — облака нет или данных нет.
   * data — произвольный JSON-объект (у нас настройки/статистика + saved_at).
   */
  loadProgress(): Promise<PlatformProgress | null>;
  /** Записать прогресс в облако площадки; false — не поддерживается/ошибка. */
  saveProgress(data: Record<string, unknown>): Promise<boolean>;
  /** Разрешён ли звук настройками площадки (SDK mute). */
  isAudioEnabled(): boolean;
  /** Подписка на изменение звука в SDK площадки. */
  onAudioChange(cb: (enabled: boolean) => void): void;
  /** Сообщить SDK о собственном переключателе звука (best effort). */
  setAudioEnabled(enabled: boolean): void;
  /**
   * Текущий полноэкранный статус. На площадках без своего API — статус
   * браузерного fullscreen.
   */
  isFullscreen(): boolean;
  /**
   * Переключить полноэкранный режим (вызывать только из жеста игрока).
   * @returns новое состояние: true — игра развернута на весь экран.
   * Никогда не бросает исключение.
   */
  toggleFullscreen(): Promise<boolean>;
  /**
   * Выйти из полноэкранного режима (вызывать только из жеста игрока).
   * @returns true — игра всё ещё развернута на весь экран.
   * Никогда не бросает исключение.
   */
  exitFullscreen(): Promise<boolean>;
  /**
   * Показать/скрыть sticky-баннер площадки (если он подключён в консоли).
   * Безопасный no-op на площадках без такой возможности.
   */
  setBannerVisible(visible: boolean): void;
  /** Доступна ли оценка игры конкретному игроку (нужна авторизация). */
  canReview(): Promise<boolean>;
  /** Запросить оценку игры; true — игрок оставил оценку/отзыв. */
  requestReview(): Promise<boolean>;
  /** Можно ли предложить добавить ярлык на рабочий стол. */
  canAddShortcut(): Promise<boolean>;
  /** Показать нативный диалог ярлыка; true — игрок согласился. */
  addShortcut(): Promise<boolean>;
  /** Записать текст в буфер обмена площадки; true — успех. */
  writeClipboard(text: string): Promise<boolean>;
  /** Подписка на платформенную паузу (реклама, сворачивание окна). */
  onPause(cb: () => void): void;
  /** Подписка на платформенное возобновление игры. */
  onResume(cb: () => void): void;
  /** Ник из игры для площадок, чья витрина лидерборда берёт имя из профиля. */
  setPlayerName?(name: string): void;
  /** Каталог товаров площадки (цены в реальной валюте, если доступны). */
  getProducts(): Promise<PlatformProduct[]>;
  /** Купленные постоянные товары (id). */
  getPurchases(): Promise<string[]>;
  /** Покупка товара; true — оплата прошла и товар можно выдавать. */
  purchase(id: string): Promise<boolean>;
  /** Потребление расходуемого товара (если площадка этого требует). */
  consumePurchase(id: string): Promise<void>;
  /** Площадочное достижение (если площадка их поддерживает). */
  unlockAchievement?(id: string): void;
}
