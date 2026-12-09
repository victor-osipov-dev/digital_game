import { ArcRotateCamera, Engine, Scene, Vector3 } from '@babylonjs/core';
import { setAdMuted, setPageMuted } from './core/audio';
import { preloadPersist } from './core/persist';
import { loadSettings } from './core/settings';
import { loadProgress, flushProgress } from './core/progress';
import { restorePurchases, syncAchievements } from './core/meta';
import { initSound, unlockGameAudio } from './core/sound';
import { initPlatform, platform } from './platform';
import { App } from './ui/app';

async function main(): Promise<void> {
  const canvas = document.getElementById('canvas') as HTMLCanvasElement | null;
  if (!canvas) return;
  // Платформа (и bridge.initialize(), запускаемый её провайдером) — строго
  // ДО создания Engine/Scene: требование Playgama 1.2 «SDK до загрузки
  // движка». Таймаут внутри, игра стартует даже без сети/SDK.
  await initPlatform({ timeoutMs: 1500 });
  // Рендерим в физических пикселях экрана: на телефоне DPR 2–3, и при
  // аппаратном масштабе 1 холст растягивался браузером — текст и GUI
  // выглядели размытыми. Ограничиваем множитель двумя: выше почти не
  // заметно глазом, а нагрузка на GPU растёт линейно.
  const pixelRatio = (): number => {
    const raw = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    return Math.max(1, Math.min(2, raw));
  };
  let appliedRatio = pixelRatio();
  const engine = new Engine(canvas, true, { stencil: false, preserveDrawingBuffer: false });
  engine.setHardwareScalingLevel(1 / appliedRatio);
  const scene = new Scene(engine);
  const camera = new ArcRotateCamera('bootCam', -Math.PI / 2, 1.1, 20, Vector3.Zero(), scene);
  camera.detachControl();
  // GamePush-сниппет иногда подгружает SDK позже стартового таймаута.
  // Язык из gp.language нужен ДО чтения настроек, иначе перезагрузка
  // сохранит прежний язык из localStorage и смена в панели не применится.
  if (platform.id === 'gamepush') {
    const deadline = Date.now() + 1500;
    const marker = window as unknown as { __dgGP?: unknown };
    while (Date.now() < deadline && !marker.__dgGP) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
    }
  }
  // Сохранения читаются одним батчем через платформенный storage
  // (Playgama Bridge storage, требование 3.2.1) ДО любого синхронного чтения.
  await preloadPersist();
  // Облачный прогресс площадки (если он свежее локального).
  await loadProgress();
  // Постоянные покупки (темы, «без рекламы») восстанавливаем в фоне.
  void restorePurchases().then(() => syncAchievements());
  const settings = loadSettings();
  // Достижения за уже сыгранные партии: у старых сохранений статистика есть,
  // а наград ещё нет. Начисляем то, что можно проверить по сохранённым данным.
  syncAchievements();
  initSound(settings.sound, settings.music_volume, settings.sfx_volume);
  // Браузер разрешает звук только из жеста. Кнопки разблокируют его сами,
  // но тап не всегда попадает в кнопку (карточка режима, ползунок), а после
  // фонового сна iOS контекст может снова уснуть — поэтому пробуем на каждом
  // касании: повторные вызовы дешёвые (ресурсы уже загружены).
  document.addEventListener('pointerdown', unlockGameAudio);  const app = new App(scene, canvas);
  (window as unknown as Record<string, unknown>).__app = app;

  // Колесо над игрой не должно прокручивать страницу-хост. Babylon слушает
  // wheel и крутит свои ScrollViewer, но не отменяет действие браузера;
  // внутри iframe этот скролл уходит родительскому документу (scroll
  // chaining), и страница едет одновременно с игрой. preventDefault
  // оставляет прокрутку только внутри игры, не мешая Babylon.
  canvas.addEventListener('wheel', (event) => {
    // Ctrl+wheel — масштаб браузера, его не трогаем.
    if (event.ctrlKey) return;
    event.preventDefault();
  }, { passive: false });

  // Долгое нажатие и правый клик по полю игры не должны открывать системное
  // меню или выделение: требования Яндекс Игр 1.6.1.8 и 1.6.2.7, полезно и
  // на остальных площадках.
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  // Canvas может изменить размер без события window.resize: fullscreen
  // разворачивает iframe/контейнер на весь экран, а само окно сайта
  // остаётся прежним. Поэтому следим за фактическим размером canvas
  // (ResizeObserver), за fullscreen-событиями и явно пересчитываем движок.
  let lastWidth = 0;
  let lastHeight = 0;
  const syncViewport = (): void => {
    const width = Math.max(1, Math.round(canvas.clientWidth));
    const height = Math.max(1, Math.round(canvas.clientHeight));
    // Переезд окна между мониторами с разным DPR или зум браузера: держим
    // холст в физических пикселях, иначе картинка снова станет мягкой.
    const ratio = pixelRatio();
    if (ratio !== appliedRatio) {
      appliedRatio = ratio;
      engine.setHardwareScalingLevel(1 / ratio);
    }
    // engine.resize() оставляем и для программных событий resize (смена
    // языка/масштаба пересобирает UI и просит пересчитать движок), но сам
    // layout перестраиваем только при реальном изменении размера.
    engine.resize();
    if (width === lastWidth && height === lastHeight) return;
    lastWidth = width;
    lastHeight = height;
    app.relayout();
  };
  window.addEventListener('resize', syncViewport);
  document.addEventListener('fullscreenchange', syncViewport);
  document.addEventListener('webkitfullscreenchange', syncViewport);
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(syncViewport).observe(canvas);
  }
  syncViewport();

  // Прячем стартовый лоадер после первого отрисованного кадра: движок и
  // весь UI к этому моменту уже построены, пустого экрана не видно.
  // game_ready отправляется здесь для всех площадок; для Playgama провайдер
  // сам откладывает сигнал до завершения handshake Bridge (требование 1.4).
  scene.onAfterRenderObservable.addOnce(() => {
    const loader = document.getElementById('boot-loader');
    if (loader) {
      loader.classList.add('is-hidden');
      window.setTimeout(() => loader.remove(), 400);
    }
    // gameReady вызываем всегда, даже если стартовый лоадер уже удалён:
    // площадки (Яндекс/GamePush/CrazyGames/YouTube/Playgama) ждут сигнал.
    // PlaygamaPlatform.gameReady() сам ждёт завершения handshake Bridge.
    platform.gameReady();
  });

  // Потеря фокуса/скрытие вкладки: игра встаёт на паузу, а звук полностью
  // замолкает — требование Яндекс Игр 1.3, и то же правило действует на
  // остальных площадках. Возврат фокуса возобновляет и то и другое.
  let pageHidden = document.hidden;
  let windowBlurred = false;
  const syncPageMute = (): void => setPageMuted(pageHidden || windowBlurred);
  syncPageMute();

  document.addEventListener('visibilitychange', () => {
    pageHidden = document.hidden;
    syncPageMute();
    if (document.hidden) {
      platform.gameplayStop();
      app.pauseGame();
      flushProgress();
    } else {
      app.resumeGame();
      if (app.isPlaying()) platform.gameplayStart();
    }
  });
  window.addEventListener('blur', () => {
    windowBlurred = true;
    syncPageMute();
    app.pauseGame();
    platform.gameplayStop();
  });
  window.addEventListener('focus', () => {
    windowBlurred = false;
    syncPageMute();
    app.resumeGame();
    if (app.isPlaying()) platform.gameplayStart();
  });
  // Если браузер не прислал focus (бывает в iframe на мобильных), любой тап
  // по игре означает, что окно снова активно: снимаем глушение по фокусу.
  document.addEventListener('pointerdown', () => {
    if (!windowBlurred) return;
    windowBlurred = false;
    syncPageMute();
  }, { capture: true });
  window.addEventListener('beforeunload', () => flushProgress());

  // Платформенные события паузы/возобновления: платформа сама сообщает о
  // показе рекламы (включая автоматический стартовый interstitial) и
  // сворачивании вкладки. На паузе глушим звук и сохраняем прогресс.
  platform.onPause(() => {
    setAdMuted(true);
    app.pauseGame();
    flushProgress();
    platform.gameplayStop();
  });
  platform.onResume(() => {
    setAdMuted(false);
    app.resumeGame();
    if (app.isPlaying()) platform.gameplayStart();
  });

  engine.runRenderLoop(() => scene.render());
}

void main();
