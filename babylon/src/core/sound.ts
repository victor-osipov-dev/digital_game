// Мост между настройкой звука игрока и платформенным SDK.
//
// Пользовательская кнопка меняет локальное состояние и сообщает площадке
// (GamePush умеет mute/unmute). Площадка, наоборот, может запретить звук
// (CrazyGames muteAudio, YouTube isAudioEnabled) — это состояние важнее
// внутриигрового переключателя и учитывается аудиоменеджером.

import { platform } from '../platform';
import {
  setMusicVolume,
  setSdkAudioEnabled,
  setSfxVolume,
  setSoundEnabled,
  unlockAudio,
} from './audio';

export function applySoundPreference(enabled: boolean): void {
  setSoundEnabled(enabled);
  platform.setAudioEnabled(enabled);
}

/** Раздельная громкость музыки и эффектов (0…100 из настроек). */
export function applyVolumePreferences(musicVolume: number, sfxVolume: number): void {
  setMusicVolume(musicVolume / 100);
  setSfxVolume(sfxVolume / 100);
}

/** Вызывается после initPlatform() и загрузки настроек. */
export function initSound(enabled: boolean, musicVolume = 100, sfxVolume = 100): void {
  setSoundEnabled(enabled);
  applyVolumePreferences(musicVolume, sfxVolume);
  setSdkAudioEnabled(platform.isAudioEnabled());
  platform.onAudioChange((value) => setSdkAudioEnabled(value));
  platform.setAudioEnabled(enabled);
}

/** Первый жест игрока разблокирует AudioContext в мобильных браузерах. */
export function unlockGameAudio(): void {
  unlockAudio();
}
