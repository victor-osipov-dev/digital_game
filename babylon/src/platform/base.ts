import type {
  DeviceKind,
  PlatformAPI,
  PlatformId,
  PlatformLeaderboard,
  PlatformPlayer,
  PlatformProgress,
} from './types';
import {
  browserExitFullscreen,
  browserFullscreenAvailable,
  browserIsFullscreen,
  browserToggleFullscreen,
  browserWriteClipboard,
} from './browser';

function ls(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readLocal(key: string): string | null {
  try {
    return ls()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    ls()?.setItem(key, value);
  } catch {
    /* квота/приватный режим — молча пропускаем */
  }
}

function removeLocal(key: string): void {
  try {
    ls()?.removeItem(key);
  } catch {
    /* ignore */
  }
}

/**
 * Базовая площадка «своего сайта» и фундамент для остальных провайдеров:
 * браузерный fullscreen и буфер обмена, отсутствие рекламы, оценок и
 * ярлыков. Конкретные площадки наследуют класс и переопределяют нужное.
 */
export abstract class BasePlatform implements PlatformAPI {
  abstract readonly id: PlatformId;
  abstract get isEmbedded(): boolean;

  readonly supportsRewarded: boolean = false;
  readonly supportsRewardedByDesign: boolean = false;
  supportsOnline = true;
  menuAutoConnect = true;
  readonly supportsAudio: boolean = false;
  readonly supportsFullscreen: boolean = browserFullscreenAvailable();
  readonly supportsReview: boolean = false;
  readonly supportsShortcut: boolean = false;
  supportsPayments = false;

  abstract init(): Promise<void>;

  gameReady(): void {
    // no-op
  }

  gameplayStart(): void {
    // no-op
  }

  gameplayStop(): void {
    // no-op
  }

  levelCompleted(_won: boolean): void {
    // no-op
  }

  async storageGet(keys: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    for (const key of keys) out[key] = readLocal(key);
    return out;
  }

  async storageSet(entries: Record<string, string>): Promise<void> {
    for (const [key, value] of Object.entries(entries)) writeLocal(key, value);
  }

  async storageDelete(keys: string[]): Promise<void> {
    for (const key of keys) removeLocal(key);
  }

  onAudioState(_cb: (enabled: boolean) => void): void {
    // no-op
  }

  async showInterstitial(): Promise<boolean> {
    return false;
  }

  async showRewarded(): Promise<boolean> {
    return false;
  }

  async getPlayer(): Promise<PlatformPlayer | null> {
    return null;
  }

  async openAuthDialog(): Promise<boolean> {
    return false;
  }

  async getLeaderboardEntries(_name: string): Promise<PlatformLeaderboard> {
    return { entries: [], userRank: 0, error: 'unsupported' };
  }

  async reportLeaderboardScore(_name: string, _score: number): Promise<boolean> {
    return false;
  }

  getInterfaceLang(): string | null {
    return null;
  }

  getDevice(): DeviceKind {
    return 'unknown';
  }

  async loadProgress(): Promise<PlatformProgress | null> {
    return null;
  }

  async saveProgress(_data: Record<string, unknown>): Promise<boolean> {
    return false;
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

  isFullscreen(): boolean {
    return browserIsFullscreen();
  }

  async toggleFullscreen(): Promise<boolean> {
    return browserToggleFullscreen();
  }

  async exitFullscreen(): Promise<boolean> {
    return browserExitFullscreen();
  }

  setBannerVisible(_visible: boolean): void {
    // no-op
  }

  async canReview(): Promise<boolean> {
    return false;
  }

  async requestReview(): Promise<boolean> {
    return false;
  }

  async canAddShortcut(): Promise<boolean> {
    return false;
  }

  async addShortcut(): Promise<boolean> {
    return false;
  }

  async writeClipboard(text: string): Promise<boolean> {
    return browserWriteClipboard(text);
  }

  async getProducts(): Promise<import('./types').PlatformProduct[]> {
    return [];
  }

  async getPurchases(): Promise<string[]> {
    return [];
  }

  async purchase(_id: string): Promise<boolean> {
    return false;
  }

  async consumePurchase(_id: string): Promise<void> {
    // no-op
  }

  onPause(_cb: () => void): void {
    // no-op: платформенных событий паузы нет
  }

  onResume(_cb: () => void): void {
    // no-op
  }
}
