// Звук игры: короткие синтезированные эффекты через WebAudio и фоновая
// музыка отдельным <audio>-потоком.
//
// Музыка не декодируется в AudioBuffer: пять треков по несколько минут дали
// бы сотни мегабайт PCM в памяти телефона. Браузерный <audio> стримит файл и
// сам управляет буфером, а нам остаётся громкость и переключение треков.
//
// Модуль не импортирует платформенный слой (иначе получился бы цикл):
// площадка сообщает о своём mute через setSdkAudioEnabled(), а реклама —
// через setAdMuted().
//
// Итоговое состояние: пользовательская настройка && разрешение SDK && не реклама.
// Так требование «звук выключается при рекламе» и «настройка площадки важнее
// внутриигровой» выполняются в одном месте.

type SoundKind = 'click' | 'place' | 'draw' | 'turn' | 'win' | 'lose';

// Ассеты Playgama: эффекты из public/audio/*.mp3. Если файлов нет (другие
// сборки), эффекты играют синтезированными тонами.
const MP3_FILES: Partial<Record<SoundKind, string>> = {
  click: 'audio/click.mp3',
  place: 'audio/place.mp3',
  win: 'audio/win.mp3',
  lose: 'audio/lose.mp3',
};

// Плейлист фоновой музыки. Порядок задаёт настроение: спокойное начало,
// затем более плотные треки. Треки играют по кругу без повторов подряд.
const MUSIC_FILES = [
  'audio/music/01-friendly-competition.mp3',
  'audio/music/02-strategic-board.mp3',
  'audio/music/03-club-riddle.mp3',
  'audio/music/04-space-jazz.mp3',
  'audio/music/05-electro-disco.mp3',
];
// Базовая громкость музыки при ползунке на 100 %.
const MUSIC_BASE_VOLUME = 0.32;
// Базовая громкость эффектов при ползунке на 100 %.
const SFX_BASE_VOLUME = 0.18;

let userEnabled = true;
let sdkEnabled = true;
let adMuted = false;
// Вкладка скрыта или окно потеряло фокус. Отдельно от рекламы: возврат
// фокуса не должен включать звук, если площадка всё ещё держит mute, и
// наоборот. Требование Яндекс Игр 1.3 — звук останавливается при потере
// фокуса; то же поведение полезно на всех площадках.
let pageMuted = false;
let musicVolume = 1;
let sfxVolume = 1;
let ctx: AudioContext | null = null;
let master: GainNode | null = null;
const sfxBuffers = new Map<SoundKind, AudioBuffer>();
let assetsLoading = false;
let assetsLoaded = false;
let musicEl: HTMLAudioElement | null = null;
// Музыка проходит через WebAudio-усилитель: на iOS свойство audio.volume
// игнорируется, и ползунок громкости без GainNode не работал бы.
let musicGain: GainNode | null = null;
let musicTrack = 0;
let musicFailures = 0;
// До первого жеста браузер всё равно не даст звук, поэтому и музыку не
// скачиваем: 2 МБ трафика на старте без нажатия игроку не нужны.
let audioUnlocked = false;

function audioContextCtor(): typeof AudioContext | null {
  try {
    if (typeof window === 'undefined') return null;
    const w = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    return w.AudioContext ?? w.webkitAudioContext ?? null;
  } catch {
    return null;
  }
}

function ensureContext(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor = audioContextCtor();
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
    master = ctx.createGain();
    master.gain.value = SFX_BASE_VOLUME * sfxVolume;
    master.connect(ctx.destination);
  } catch {
    ctx = null;
    master = null;
  }
  return ctx;
}

async function loadBuffer(url: string): Promise<AudioBuffer | null> {
  const c = ensureContext();
  if (!c) return null;
  try {
    const res = await fetch(new URL(url, document.baseURI));
    if (!res.ok) return null;
    return await c.decodeAudioData(await res.arrayBuffer());
  } catch {
    return null;
  }
}

/** Ленивая загрузка эффектов: только после первого жеста игрока. */
async function loadAssets(): Promise<void> {
  if (assetsLoaded || assetsLoading || !ensureContext()) return;
  assetsLoading = true;
  const kinds = Object.keys(MP3_FILES) as SoundKind[];
  const buffers = await Promise.all(kinds.map((kind) => loadBuffer(MP3_FILES[kind]!)));
  kinds.forEach((kind, i) => {
    const buffer = buffers[i];
    if (buffer) sfxBuffers.set(kind, buffer);
  });
  assetsLoaded = true;
  assetsLoading = false;
}

/** Потоковый элемент музыки: создаётся один раз и переживает смену треков. */
function ensureMusicElement(): HTMLAudioElement | null {
  if (musicEl) return musicEl;
  try {
    if (typeof window === 'undefined' || typeof Audio === 'undefined') return null;
    const el = new Audio();
    el.preload = 'auto';
    el.addEventListener('ended', () => nextMusicTrack());
    el.addEventListener('playing', () => { musicFailures = 0; });
    el.addEventListener('error', () => {
      // Битая ссылка/пропавший файл не должны оставить игру без музыки:
      // пробуем следующий трек, но после трёх сбоев подряд замолкаем,
      // чтобы не долбить сеть по кругу.
      musicFailures += 1;
      if (!audible() || musicFailures > MUSIC_FILES.length) return;
      window.setTimeout(() => nextMusicTrack(), 800);
    });
    el.src = musicUrl(musicTrack);
    // Громкостью управляет GainNode (см. applyMusic), поэтому сам элемент
    // держим на 100 %: на iOS volume всё равно не применяется.
    const c = ensureContext();
    if (c) {
      try {
        const source = c.createMediaElementSource(el);
        musicGain = c.createGain();
        musicGain.gain.value = 0;
        source.connect(musicGain);
        musicGain.connect(c.destination);
        el.volume = 1;
      } catch {
        // Нет WebAudio для элемента — останется прямое управление volume.
        musicGain = null;
      }
    }
    musicEl = el;
    return el;
  } catch {
    return null;
  }
}

function musicUrl(index: number): string {
  return new URL(MUSIC_FILES[index] ?? MUSIC_FILES[0], document.baseURI).href;
}

function nextMusicTrack(): void {
  const el = ensureMusicElement();
  if (!el) return;
  musicTrack = (musicTrack + 1) % MUSIC_FILES.length;
  try {
    el.src = musicUrl(musicTrack);
  } catch {
    return;
  }
  applyMusic();
}

/** Фоновая музыка: играет только при audible() и ненулевой громкости. */
function applyMusic(): void {
  if (!audioUnlocked) return;
  if (!audible() || musicVolume <= 0) {
    // Не создаём <audio> ради загрузки трека, который сейчас не нужен.
    if (musicEl && !musicEl.paused) musicEl.pause();
    return;
  }
  const el = ensureMusicElement();
  if (!el) return;
  // Контекст мог уснуть в фоне: будим его перед стартом (жест уже был).
  if (ctx && ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  const target = Math.min(1, MUSIC_BASE_VOLUME * musicVolume);
  if (musicGain && ctx) {
    try {
      musicGain.gain.setTargetAtTime(target, ctx.currentTime, 0.12);
    } catch {
      musicGain.gain.value = target;
    }
  } else {
    try {
      el.volume = target;
    } catch {
      /* некоторые WebView игнорируют громкость до старта */
    }
  }
  if (el.paused) {
    const started = el.play();
    if (started && typeof started.catch === 'function') {
      // Автоплей до первого жеста браузер отклоняет — это нормально:
      // unlockAudio() повторит попытку на следующем нажатии.
      started.catch(() => {});
    }
  }
}

function audible(): boolean {
  return userEnabled && sdkEnabled && !adMuted && !pageMuted;
}

/** Пользовательская настройка звука (кнопка в меню/настройках). */
export function setSoundEnabled(enabled: boolean): void {
  userEnabled = enabled;
  // AudioContext НЕ создаём здесь: его можно создать только из жеста.
  // Разбудит его play()/unlockAudio() при первом нажатии.
  if (!enabled) stopAll();
  applyMusic();
}

export function isSoundEnabled(): boolean {
  return userEnabled;
}

/** Разрешение звука со стороны SDK площадки (muteAudio и аналоги). */
export function setSdkAudioEnabled(enabled: boolean): void {
  sdkEnabled = enabled;
  if (!enabled) stopAll();
  applyMusic();
}

/** Глушение на время показа рекламы. */
export function setAdMuted(muted: boolean): void {
  adMuted = muted;
  if (muted) stopAll();
  applyMusic();
}

/**
 * Вкладка скрыта или окно потеряло фокус: музыка и эффекты замолкают.
 * Вызывается браузерными событиями в main.ts, поэтому работает одинаково
 * на всех площадках.
 */
export function setPageMuted(muted: boolean): void {
  if (pageMuted === muted) return;
  pageMuted = muted;
  if (muted) stopAll();
  applyMusic();
}

/** Громкость музыки 0…1 (ползунок в настройках). */
export function setMusicVolume(volume: number): void {
  musicVolume = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 1));
  applyMusic();
}

/** Громкость эффектов 0…1 (ползунок в настройках). */
export function setSfxVolume(volume: number): void {
  sfxVolume = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 1));
  const c = ctx;
  if (!c || !master) return;
  try {
    master.gain.setTargetAtTime(SFX_BASE_VOLUME * sfxVolume, c.currentTime, 0.05);
  } catch {
    master.gain.value = SFX_BASE_VOLUME * sfxVolume;
  }
}

/** Итоговое состояние — учитывает и настройку игрока, и SDK, и рекламу. */
export function isAudible(): boolean {
  return audible();
}

async function resumeContext(): Promise<void> {
  const c = ensureContext();
  if (!c) return;
  try {
    if (c.state === 'suspended') await c.resume();
  } catch {
    /* автоплей заблокирован — оживёт на следующем жесте */
  }
}

function stopAll(): void {
  try {
    if (musicEl && !musicEl.paused) musicEl.pause();
    // Быстрый способ оборвать уже запланированные ноты: пересоздаём мастер.
    if (ctx && master) {
      master.gain.cancelScheduledValues(ctx.currentTime);
      master.gain.setValueAtTime(0, ctx.currentTime);
      master.disconnect();
      master = ctx.createGain();
      master.gain.value = SFX_BASE_VOLUME * sfxVolume;
      master.connect(ctx.destination);
    }
  } catch {
    /* ignore */
  }
}

function tone(
  freq: number,
  delay: number,
  duration: number,
  type: OscillatorType = 'sine',
  volume = 1,
): void {
  const c = ensureContext();
  if (!c || !master) return;
  try {
    const start = c.currentTime + Math.max(0, delay);
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    // Плавная атака/затухание без щелчков.
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.001, volume), start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain);
    gain.connect(master);
    osc.start(start);
    osc.stop(start + duration + 0.02);
  } catch {
    /* звук не критичен для игры */
  }
}

/** Проиграть короткий эффект. Безопасно вызывать когда угодно. */
export function play(kind: SoundKind): void {
  if (!audible()) return;
  const c = ensureContext();
  if (!c) return;
  if (c.state === 'suspended') void resumeContext();
  // Сначала mp3-ассет, если он уже загружен; синтез — фолбэк.
  const buffer = sfxBuffers.get(kind);
  if (buffer && master) {
    try {
      const src = c.createBufferSource();
      src.buffer = buffer;
      src.connect(master);
      src.start();
      return;
    } catch {
      /* пробуем синтезированный эффект */
    }
  }
  switch (kind) {
    case 'click':
      tone(720, 0, 0.05, 'triangle', 0.5);
      break;
    case 'place':
      tone(440, 0, 0.07, 'triangle', 0.7);
      tone(660, 0.06, 0.1, 'triangle', 0.6);
      break;
    case 'draw':
      tone(320, 0, 0.08, 'sine', 0.6);
      tone(380, 0.07, 0.09, 'sine', 0.5);
      break;
    case 'turn':
      tone(880, 0, 0.09, 'sine', 0.5);
      break;
    case 'win':
      tone(523, 0, 0.14, 'triangle', 0.7);
      tone(659, 0.12, 0.14, 'triangle', 0.7);
      tone(784, 0.24, 0.18, 'triangle', 0.7);
      tone(1046, 0.38, 0.26, 'triangle', 0.6);
      break;
    case 'lose':
      tone(392, 0, 0.16, 'sine', 0.6);
      tone(294, 0.14, 0.22, 'sine', 0.5);
      tone(196, 0.3, 0.3, 'sine', 0.45);
      break;
  }
}

/** Разбудить AudioContext и музыку из пользовательского жеста (первый тап). */
export function unlockAudio(): void {
  audioUnlocked = true;
  void resumeContext();
  void loadAssets();
  // Браузер разрешает звук только из жеста: каждая попытка тапа — шанс
  // запустить музыку, если предыдущая была отклонена автоплеем.
  applyMusic();
}

/** Алиас для кода, использовавшего сfx() до объединения аудио-модулей. */
export function sfx(name: SoundKind): void {
  play(name);
}
