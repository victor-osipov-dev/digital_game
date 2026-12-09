import {
  Button,
  Checkbox,
  Container,
  Control,
  InputText,
  Rectangle,
  ScrollViewer,
  Slider,
  StackPanel,
  TextBlock,
} from '@babylonjs/gui';

import { measureScale, viewWidth } from './viewport';
import { play } from '../core/audio';
import { unlockGameAudio } from '../core/sound';

const FONT = 'Arial, sans-serif';

export const SKIN = {
  bg: '#12151C',
  gold: '#FFD54F',
  green: '#2E7D32',
  greenHover: '#388E3C',
  greenPress: '#1B5E20',
  blueOnline: '#1F4E79',
  blueOnlineHover: '#2A6CA8',
  blueOnlinePress: '#163A5C',
  online: '#1565C0',
  onlineHover: '#1976D2',
  onlinePress: '#0D47A1',
  deck: '#2F3B4C',
  deckHover: '#4A5C73',
  deckPress: '#263040',
  text: '#F2F2F5',
  textDim: '#9A9BA8',
  flag: '#E53935',
  drawGreen: '#43A047',
  teal: '#2E9E5B',
  rowBorder: 'rgba(255,255,255,0.22)',
  rowBorderInvalid: '#E53935',
  board: '#1A1D24',
  menuBg: '#0D2A1B',
  handBg: '#1B4332',
  panelDark: '#1B2029',
  passBg: '#1565C0',
  noteGold: '#FFE0B2',
};

export const BUTTON_STYLE: { [k: string]: ButtonTheme } = {
  green: { bg: SKIN.green, hover: SKIN.greenHover, press: SKIN.greenPress },
  blueOnline: { bg: SKIN.blueOnline, hover: SKIN.blueOnlineHover, press: SKIN.blueOnlinePress },
  online: { bg: SKIN.online, hover: SKIN.onlineHover, press: SKIN.onlinePress },
  deck: { bg: SKIN.deck, hover: SKIN.deckHover, press: SKIN.deckPress },
};

// Нейтральная палитра служебных экранов: настройки партии, сетевое меню,
// формы создания и входа в комнату. Главное меню и игровой стол остаются
// зелёно-золотыми — это витрина игры. Служебные экраны держат графитовые
// поверхности, но акцент — яркое золото магазина и достижений: приглушённая
// латунь на телефоне читалась как «выключенные» элементы.
export const NEUTRAL = {
  overlay: '#14171C',
  panel: '#191C22',
  card: '#20242B',
  cardActive: '#2A2F38',
  cardHover: '#2D333C',
  field: '#12151A',
  fieldFocus: '#191D24',
  border: 'rgba(255,255,255,0.12)',
  borderStrong: 'rgba(255,255,255,0.2)',
  text: '#EDEFF3',
  dim: '#9AA3AF',
  accent: '#FFD54F',
  accentHover: '#FFE082',
  accentPress: '#E0B93F',
  accentSoft: 'rgba(255,213,79,0.14)',
  accentBorder: 'rgba(255,213,79,0.55)',
  action: '#3C6E57',
  actionHover: '#487F65',
  actionPress: '#305944',
  actionBorder: 'rgba(163,206,182,0.42)',
  info: '#A7B8CC',
  danger: '#E08A80',
};

// Готовые темы кнопок для нейтральных экранов: primary — основное действие,
// secondary — второстепенное, accent — выбранное состояние/акцент.
export const NEUTRAL_BUTTON: { [k: string]: ButtonTheme } = {
  action: {
    bg: NEUTRAL.action, hover: NEUTRAL.actionHover, press: NEUTRAL.actionPress, border: NEUTRAL.actionBorder,
  },
  secondary: {
    bg: NEUTRAL.card, hover: NEUTRAL.cardActive, press: NEUTRAL.overlay, border: NEUTRAL.border,
  },
  accent: {
    bg: NEUTRAL.accent, hover: NEUTRAL.accentHover, press: NEUTRAL.accentPress, border: '#E4D8B6',
  },
};

export function px(n: number): string {
  return `${n}px`;
}

type ScrollAxis = 'vertical' | 'horizontal';

export interface SmoothScrollOpts {
  // Может ли сейчас начаться drag фишки (в игре: только свой ход).
  // Если drag невозможен — свайп с фишек скроллит, как со свободного места.
  tileDragAllowed?: () => boolean;
}

// Единый реестр отмены touch-жестов: когда начинается drag фишки,
// все активные скролл-жесты и guard сбрасываются — поток событий целиком
// отдаётся drag, конфликта нет даже при ошибке хит-теста на pointerdown.
type GestureAborter = () => void;
const gestureAborters = new Set<GestureAborter>();
export function registerGestureAborter(fn: GestureAborter): () => void {
  gestureAborters.add(fn);
  return () => { gestureAborters.delete(fn); };
}
export function abortTouchGestures(): void {
  for (const fn of [...gestureAborters]) {
    try { fn(); } catch { /* жест уже мёртв */ }
  }
}

// Открытые модальные слои (правила, статистика, настройки, dropdown-списки).
// Жесты скролла слушают document в capture-фазе, поэтому при открытой
// модалке палец попадает в прямоугольники и её скроллера, и скроллера на
// заднем фоне — фон «прокручивался» бы одновременно. Скроллер, который не
// принадлежит открытому слою, жест игнорирует.
const modalLayers = new Set<Container>();
function activeModalLayers(): Container[] {
  for (const l of [...modalLayers]) if (!l.parent) modalLayers.delete(l);
  return [...modalLayers];
}

/** Открыта ли сейчас модалка поверх экрана (настройки, магазин, список). */
export function hasActiveModalLayer(): boolean {
  return activeModalLayers().some((l) => l.isVisible);
}
function isAncestorOf(anc: Control, node: Control): boolean {
  let c: Control | null = node;
  while (c) {
    if (c === anc) return true;
    c = (c as unknown as { parent?: Control | null }).parent ?? null;
  }
  return false;
}
export function registerModalLayer(layer: Container): () => void {  modalLayers.add(layer);
  type RemovalObserver = Parameters<Container['onControlRemovedObservable']['remove']>[0];
  const subscriptions: Array<{ container: Container; observer: RemovalObserver }> = [];
  let active = true;
  const unregister = (): void => {
    if (!active) return;
    active = false;
    modalLayers.delete(layer);
    for (const entry of subscriptions) entry.container.onControlRemovedObservable.remove(entry.observer);
    subscriptions.length = 0;
  };
  let ancestor: Control | null = layer.parent;
  while (ancestor) {
    if (ancestor instanceof Container) {
      const container = ancestor;
      const observer = container.onControlRemovedObservable.add((removed) => {
        if (removed && (removed === layer || isAncestorOf(removed, layer))) unregister();
      });
      subscriptions.push({ container, observer });
    }
    ancestor = ancestor.parent;
  }
  return unregister;
}

/** Прокрутить ScrollViewer на заданное число экранных пикселей. */
export function scrollViewerByPixels(sc: ScrollViewer, axis: ScrollAxis, deltaPx: number): number {
  if (!Number.isFinite(deltaPx) || deltaPx === 0) return 0;
  const sv = sc as unknown as {
    _verticalBar?: { value: number };
    _horizontalBar?: { value: number };
    _window?: { _currentMeasure?: { height: number; width: number } };
    _clientHeight?: number;
    _clientWidth?: number;
    host?: { idealRatio?: number };
  };
  const bar = axis === 'vertical' ? sv._verticalBar : sv._horizontalBar;
  if (!bar) return 0;
  const content = axis === 'vertical'
    ? sv._window?._currentMeasure?.height
    : sv._window?._currentMeasure?.width;
  const view = axis === 'vertical' ? sv._clientHeight : sv._clientWidth;
  const ratio = sv.host?.idealRatio ?? 1;
  if (typeof content !== 'number' || typeof view !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return 0;
  const range = Math.max(0, (content - view) / ratio);
  if (range <= 0) return 0;
  const before = bar.value;
  bar.value = Math.max(0, Math.min(1, before + deltaPx / range));
  invalidateScrollHost(sc);
  return (bar.value - before) * range;
}

// Прокрутка двигает содержимое ScrollViewer. Частичная перерисовка Babylon
// GUI очищает только область вокруг изменённого контрола и не перерисовывает
// уехавшие ряды — стол «стирается» вслед за пальцем и может остаться пустым.
// Частичная перерисовка отключена в App, но дополнительно помечаем текстуру
// грязной на каждый шаг: так кадр гарантированно обновится.
function invalidateScrollHost(sc: ScrollViewer): void {
  const host = sc.host as unknown as {
    markAsDirty?: () => void;
    invalidateRect?: (minX: number, minY: number, maxX: number, maxY: number) => void;
    getSize?: () => { width: number; height: number };
  };
  if (!host) return;
  host.markAsDirty?.();
  const size = host.getSize?.();
  if (size && host.invalidateRect) {
    host.invalidateRect(0, 0, Math.max(0, size.width - 1), Math.max(0, size.height - 1));
  }
}

// Единый инерционный скролл для мыши и touch. Babylon GUI не даёт нативной
// кинетики на мобильном, поэтому работаем непосредственно с полосой прокрутки.
export function enableSmoothScroll(sc: ScrollViewer, axis: ScrollAxis = 'vertical', opts: SmoothScrollOpts = {}): void {
  const bar = (sc as unknown as {
    _verticalBar: { value: number; onValueChangedObservable?: { notifyObservers: (v: number) => void } };
    _horizontalBar: { value: number; onValueChangedObservable?: { notifyObservers: (v: number) => void } };
  })[axis === 'vertical' ? '_verticalBar' : '_horizontalBar'];
  sc.onWheelObservable.clear();
  let velocity = 0;
  let lastPos = 0;
  let lastTime = 0;
  let dragging = false;
  let raf = 0;
  const setValue = (value: number): void => {
    const next = Math.max(0, Math.min(1, value));
    bar.value = next;
    invalidateScrollHost(sc);
  };
  // Доступная для прокрутки область в пикселях: высота содержимого минус
  // высота окна просмотра. Перевод пунктов бара (0…1) в реальные пиксели
  // зависит от неё. Раньше шаг был фиксированной долей бара, и на разных
  // размерах экрана один и тот же оборот колеса проезжал разные расстояния.
  // Теперь скорость привязана к пикселям и одинакова на любом экране.
  const scrollRangePx = (): number => {
    const sv = sc as unknown as {
      _window?: { _currentMeasure?: { height: number; width: number } };
      _clientHeight?: number;
      _clientWidth?: number;
    };
    const host = (sc as unknown as { host?: { idealRatio?: number } }).host;
    const ratio = host?.idealRatio ?? 1;
    const content = axis === 'vertical'
      ? sv._window?._currentMeasure?.height
      : sv._window?._currentMeasure?.width;
    const view = axis === 'vertical' ? sv._clientHeight : sv._clientWidth;
    if (typeof content !== 'number' || typeof view !== 'number'
      || !Number.isFinite(content) || !Number.isFinite(view)) return 0;
    return Math.max(0, (content - view) / ratio);
  };
  const valueFromPx = (px: number): number => {
    const range = scrollRangePx();
    return range > 0 ? px / range : 0;
  };
  // Потолок скорости инерции свайпов, пикселей за кадр (не зависит от экрана).
  const MAX_VELOCITY_PX = 44;
  // Один «щелчок» колеса — фиксированные 56px пути на любом экране.
  // Прокрутка идёт коротким твином (≈7 кадров), без инерции, чтобы
  // результат был одинаковым при любом размере окна.
  const WHEEL_STEP_PX = 56;
  const WHEEL_TWEEN_FRAMES = 7;
  const animate = (): void => {
    if (Math.abs(velocity) < 0.0002) {
      raf = 0;
      return;
    }
    setValue(bar.value + velocity);
    velocity *= 0.92;
    raf = requestAnimationFrame(animate);
  };
  const startInertia = (): void => {
    if (raf === 0 && Math.abs(velocity) >= 0.0002) raf = requestAnimationFrame(animate);
  };
  // Короткий твин колеса: из текущего значения в цель за фиксированное
  // число кадров. У колеса нет инерции — иначе итоговый путь зависел бы
  // от fps и размера экрана.
  let wheelRaf = 0;
  let wheelFrom = 0;
  let wheelTo = 0;
  let wheelT = 0;
  const wheelTick = (): void => {
    wheelT += 1;
    const k = Math.min(1, wheelT / WHEEL_TWEEN_FRAMES);
    const eased = 1 - Math.pow(1 - k, 3);
    setValue(wheelFrom + (wheelTo - wheelFrom) * eased);
    if (k < 1) wheelRaf = requestAnimationFrame(wheelTick);
    else wheelRaf = 0;
  };
  const wheelStep = (sign: number): void => {
    const step = valueFromPx(WHEEL_STEP_PX);
    if (step === 0) return;
    if (wheelRaf !== 0) {
      cancelAnimationFrame(wheelRaf);
      wheelRaf = 0;
    }
    if (raf !== 0) {
      cancelAnimationFrame(raf);
      raf = 0;
      velocity = 0;
    }
    wheelFrom = bar.value;
    wheelTo = Math.max(0, Math.min(1, wheelFrom + sign * step));
    wheelT = 0;
    wheelRaf = requestAnimationFrame(wheelTick);
  };
  const wheelObserver = sc.onWheelObservable.add((pi) => {
    const raw = axis === 'vertical'
      ? Number((pi as unknown as { y?: number; event?: { deltaY?: number } }).y
        ?? (pi as unknown as { event?: { deltaY?: number } }).event?.deltaY ?? 0)
      : Number((pi as unknown as { x?: number; event?: { deltaX?: number; deltaY?: number } }).x
        ?? (pi as unknown as { event?: { deltaX?: number; deltaY?: number } }).event?.deltaX
        ?? (pi as unknown as { event?: { deltaY?: number } }).event?.deltaY ?? 0);
    if (!Number.isFinite(raw) || raw === 0) return;
    wheelStep(Math.sign(raw));
  });
  // Дочерние элементы ScrollViewer (текст, фишки, кнопки) перехватывают
  // Babylon-события. Для свайпа слушаем canvas в capture-фазе и проверяем
  // фактический прямоугольник конкретного скролла.
  const canvas = document.getElementById('canvas') as HTMLCanvasElement | null;
  const controller = new AbortController();
  const disposers: Array<() => void> = [];
  let cleaned = false;
  type RemovalObserver = Parameters<Container['onControlRemovedObservable']['remove']>[0];
  const removalSubscriptions: Array<{ container: Container; observer: RemovalObserver }> = [];
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    controller.abort();
    for (const entry of removalSubscriptions) {
      entry.container.onControlRemovedObservable.remove(entry.observer);
    }
    removalSubscriptions.length = 0;
    sc.onWheelObservable.remove(wheelObserver);
    if (raf !== 0) cancelAnimationFrame(raf);
    raf = 0;
    velocity = 0;
    if (wheelRaf !== 0) cancelAnimationFrame(wheelRaf);
    wheelRaf = 0;
    dragging = false;
    pointerId = null;
    for (const d of disposers) {
      try { d(); } catch { /* уже снят */ }
    }
    disposers.length = 0;
  };
  sc.onDisposeObservable.add(cleanup);
  // clearControls/removeControl отсоединяет контрол, но не вызывает dispose.
  // Слушаем все контейнеры-предки: модалки часто удаляют вложенное поддерево
  // из popups, а не из корня экрана.
  let ancestor: Control | null = sc.parent;
  while (ancestor) {
    if (ancestor instanceof Container) {
      const container = ancestor;
      const observer = container.onControlRemovedObservable.add((removed) => {
        if (removed && (removed === sc || isAncestorOf(removed, sc))) cleanup();
      });
      removalSubscriptions.push({ container, observer });
    }
    ancestor = ancestor.parent;
  }
  let pointerId: number | null = null;
  let moved = false;
  const position = (event: PointerEvent): { x: number; y: number } | null => {
    if (!canvas) return null;
    const canvasRect = canvas.getBoundingClientRect();
    const m = (sc as unknown as { _currentMeasure?: { left: number; top: number; width: number; height: number } })._currentMeasure;
    if (!m) return null;
    const s = measureScale();
    const x = event.clientX - canvasRect.left;
    const y = event.clientY - canvasRect.top;
    if (x < m.left / s || x > (m.left + m.width) / s || y < m.top / s || y > (m.top + m.height) / s) return null;
    return { x, y };
  };
  const contains = (control: unknown, x: number, y: number): boolean => {
    const m = (control as { _currentMeasure?: { left: number; top: number; width: number; height: number } })._currentMeasure;
    if (!m) return false;
    const s = measureScale();
    return x >= m.left / s && x <= (m.left + m.width) / s
      && y >= m.top / s && y <= (m.top + m.height) / s;
  };
  const hitsTile = (control: unknown, x: number, y: number): boolean => {
    const c = control as {
      children?: unknown[];
      name?: string;
    };
    if (!contains(c, x, y)) return false;
    for (const child of [...(c.children ?? [])].reverse()) {
      if (hitsTile(child, x, y)) return true;
    }
    return c.name === 'tileFig';
  };
  // Ползунок громкости сам обрабатывает перетаскивание. Наш свайп-скролл
  // в capture-фазе перехватывал pointermove, и ползунок замирал, а вместо
  // него начинала крутиться модалка. Такие контролы скроллу не отдаём.
  const hitsSlider = (control: unknown, x: number, y: number): boolean => {
    const c = control as {
      children?: unknown[];
      name?: string;
    };
    if (!contains(c, x, y)) return false;
    if (c instanceof Slider || c.name === 'srowSlider') return true;
    for (const child of [...(c.children ?? [])].reverse()) {
      if (hitsSlider(child, x, y)) return true;
    }
    return false;
  };
  // Полоса прокрутки — аналитически по краям скролла: _currentMeasure у
  // бара бывает с нулевой толщиной (0) до первого рендера, поэтому
  // проверка по его прямоугольнику не срабатывает (свайп по полосе
  // крутил скролл). Полоса живёт у правого (vertical) / нижнего
  // (horizontal) края и имеет толщину barSize.
  const isScrollbarAt = (p: { x: number; y: number }): boolean => {
    const m = (sc as unknown as { _currentMeasure?: { left: number; top: number; width: number; height: number } })._currentMeasure;
    if (!m) return false;
    const s = measureScale();
    const left = m.left / s;
    const top = m.top / s;
    const width = m.width / s;
    const height = m.height / s;
    const barSize = Math.max(6, ((sc as unknown as { barSize?: number }).barSize ?? 0) / s);
    if (!(sc as unknown as { _verticalBar?: { isVisible: boolean } })._verticalBar?.isVisible
      && !(sc as unknown as { _horizontalBar?: { isVisible: boolean } })._horizontalBar?.isVisible) return false;
    if (axis === 'vertical') {
      return p.x >= left + width - barSize && p.x <= left + width
        && p.y >= top && p.y <= top + height;
    }
    return p.y >= top + height - barSize && p.y <= top + height
      && p.x >= left && p.x <= left + width;
  };
  // Ползунок pickable, только если у бара ненулевая мера в поперечнике
  // (у тонкого 2px-бара руки высота 0 — нативный захват там невозможен).
  const isBarPickable = (): boolean => {
    const vb = (sc as unknown as { _verticalBar?: { isVisible: boolean; _currentMeasure?: { width: number } } })._verticalBar;
    const hb = (sc as unknown as { _horizontalBar?: { isVisible: boolean; _currentMeasure?: { height: number } } })._horizontalBar;
    if (axis === 'vertical') return !!vb?.isVisible && ((vb._currentMeasure?.width ?? 0) > 0);
    return !!hb?.isVisible && ((hb._currentMeasure?.height ?? 0) > 0);
  };
  const canStartGesture = (p: { x: number; y: number }): boolean => {
    // Полоса прокрутки с pickable-ползунком — штатный drag Babylon, не
    // мешаем. Неpickable-полосу (нулевая мера) ведём сами, иначе это
    // мёртвая зона: нативный захват невозможен, а свайп мы запретили.
    if (isScrollbarAt(p) && isBarPickable()) return false;
    // Ползунок громкости/настроек: drag принадлежит ему, не скроллу.
    if ([...(sc.children ?? [])].some((child) => hitsSlider(child, p.x, p.y))) return false;
    // Фишки исключаем из скролла, только если drag реально возможен
    // (свой ход). На чужом ходу свайп с фишек скроллит как обычно.
    // Кнопки, поля и чекбоксы допускают свайп, но их клик отменяется
    // при движении.
    if ((opts.tileDragAllowed ?? (() => true))()) {
      if ([...(sc.children ?? [])].some((child) => hitsTile(child, p.x, p.y))) return false;
    }
    return true;
  };
  const axisPosition = (p: { x: number; y: number }): number => axis === 'vertical' ? p.y : p.x;
  const down = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch') return;
    // Модалка открыта, а этот скроллер не внутри неё — жест игнорируем,
    // иначе палец прокручивал бы и фон.
    for (const layer of activeModalLayers()) {
      if (layer.isVisible && !isAncestorOf(layer, sc)) return;
    }
    const p = position(event);
    if (!p || !canStartGesture(p)) return;
    pointerId = event.pointerId;
    dragging = true;
    velocity = 0;
    moved = false;
    lastPos = axisPosition(p);
    lastTime = performance.now();
  };
  const move = (event: PointerEvent): void => {
    if (!dragging || event.pointerId !== pointerId) return;
    const p = position(event);
    if (!p) return;
    const now = performance.now();
    const nextPos = axisPosition(p);
    const delta = lastPos - nextPos;
    // Палец ведёт содержимое 1:1: сдвиг в пикселях напрямую переводится
    // в пункты бара через актуальный диапазон прокрутки. Раньше диапазон
    // подменялся высотой окна, и на больших экранах тот же свайп ехал
    // медленнее.
    const change = valueFromPx(delta);
    setValue(bar.value + change);
    const elapsed = Math.max(8, now - lastTime);
    const velPx = Math.max(-MAX_VELOCITY_PX, Math.min(MAX_VELOCITY_PX, delta * (16 / elapsed)));
    velocity = valueFromPx(velPx);
    if (Math.abs(nextPos - lastPos) > 5) moved = true;
    lastPos = nextPos;
    lastTime = now;
    if (moved) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const up = (event: PointerEvent): void => {
    if (!dragging || event.pointerId !== pointerId) return;
    dragging = false;
    pointerId = null;
    if (moved) {
      // Свайп: элемент (кнопка/поле/чекбокс) не должен активироваться —
      // снимаем фокус, если поле успело его получить на pointerdown.
      if (document.activeElement && document.activeElement !== document.body) {
        (document.activeElement as HTMLElement).blur();
      }
      event.preventDefault();
      event.stopPropagation();
    }
    startInertia();
  };
  if (canvas) {
    // Document capture идёт раньше слушателей Babylon на canvas: когда
    // палец уже превратился в свайп, pointerup не активирует кнопку.
    document.addEventListener('pointerdown', down, { capture: true, signal: controller.signal });
    document.addEventListener('pointermove', move, { capture: true, passive: false, signal: controller.signal });
    document.addEventListener('pointerup', up, { capture: true, signal: controller.signal });
    document.addEventListener('pointercancel', up, { capture: true, signal: controller.signal });
  }
  // Drag фишки отменяет жест постфактум: pointerdown доходит до document
  // раньше, чем Babylon отдаёт его фишке, поэтому геометрическая проверка
  // может ошибиться — фактический старт drag сбрасывает жест.
  disposers.push(registerGestureAborter(() => {
    dragging = false;
    pointerId = null;
    moved = false;
    velocity = 0;
  }));
}

let textMeasureCanvas: HTMLCanvasElement | null = null;

function textMeasureContext(): CanvasRenderingContext2D | null {
  if (!textMeasureCanvas) textMeasureCanvas = document.createElement('canvas');
  return textMeasureCanvas.getContext('2d');
}

// Babylon TextBlock при переносе сравнивает не advance-width, а сумму
// actualBoundingBoxLeft/Right. Из-за этой разницы строка у границы ширины
// могла считаться одной в нашей оценке и двумя в реальном рендере — тогда
// описание наезжало на название. Считаем так же, как Babylon.
function textPixelWidth(context: CanvasRenderingContext2D, text: string): number {
  const metrics = context.measureText(text);
  if (metrics.actualBoundingBoxLeft !== undefined && metrics.actualBoundingBoxRight !== undefined) {
    return Math.abs(metrics.actualBoundingBoxLeft) + Math.abs(metrics.actualBoundingBoxRight);
  }
  return metrics.width;
}

const lineHeightCache = new Map<number, number>();

// Высота строки у Babylon — это integer-высота «Hg» в текущем шрифте
// (engine.getFontOffset), а не fontSize × 1.38. Прежняя формула давала
// запас почти в половину кегля на строку: между названием и описанием
// появлялись неестественно большие отступы.
function textLineHeight(fontSize: number): number {
  const cached = lineHeightCache.get(fontSize);
  if (cached !== undefined) return cached;
  let height = Math.ceil(fontSize * 1.3);
  if (typeof document !== 'undefined' && document.body) {
    const probeText = document.createElement('span');
    probeText.textContent = 'Hg';
    probeText.style.font = `normal ${fontSize}px ${FONT}`;
    const probeBlock = document.createElement('div');
    probeBlock.style.display = 'inline-block';
    probeBlock.style.width = '1px';
    probeBlock.style.height = '0px';
    probeBlock.style.verticalAlign = 'bottom';
    const probe = document.createElement('div');
    probe.style.whiteSpace = 'nowrap';
    probe.appendChild(probeText);
    probe.appendChild(probeBlock);
    try {
      document.body.appendChild(probe);
      height = Math.max(1, Math.round(probeBlock.getBoundingClientRect().top - probeText.getBoundingClientRect().top));
    } catch {
      /* остаётся приблизительная высота */
    } finally {
      probe.remove();
    }
  }
  lineHeightCache.set(fontSize, height);
  return height;
}

export function estimateWrappedTextHeight(text: string, width: number, fontSize: number): number {
  if (!text) return 0;
  const context = textMeasureContext();
  if (!context || width <= 0) return textLineHeight(fontSize);
  context.font = `normal ${fontSize}px ${FONT}`;
  let lines = 0;
  for (const paragraph of text.split('\n')) {
    // Перенос как в TextBlock._parseLineWordWrap: первая строка — первое слово.
    const words = paragraph.split(' ');
    let line = words[0] ?? '';
    for (let n = 1; n < words.length; n += 1) {
      const candidate = `${line} ${words[n]}`;
      if (textPixelWidth(context, candidate) > width) {
        lines += 1;
        line = words[n];
      } else {
        line = candidate;
      }
    }
    lines += 1;
  }
  return Math.ceil(lines * textLineHeight(fontSize));
}

// Подобрать кегль под доступную ширину: заголовки не должны обрезаться
// справа при максимальном размере текста.
export function fitTextFontSize(text: string, maxWidth: number, preferred: number, min = 11, bold = false): number {
  let size = Math.max(min, Math.round(preferred));
  while (size > min && measureTextWidth(text, size, bold) > maxWidth) size -= 1;
  return size;
}

// TextBlock.WordWrap разбивает строки по пробелам, но не умеет переносить
// длинное название комнаты/ник без пробелов. В таких местах заранее
// вставляем переносы по фактической ширине, чтобы текст не вылезал из плашки.
export function wrapTextToWidth(text: string, width: number, fontSize: number): string {
  const cv = document.createElement('canvas');
  const context = cv.getContext('2d');
  if (!context || width <= 0) return text;
  context.font = `${fontSize}px ${FONT}`;
  const measure = (value: string): number => context.measureText(value).width;
  return text.split('\n').map((paragraph) => {
    const words = paragraph.split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let line = '';
    for (const word of words) {
      if (measure(word) > width) {
        if (line) { lines.push(line); line = ''; }
        let part = '';
        for (const char of Array.from(word)) {
          if (part && measure(part + char) > width) {
            lines.push(part);
            part = char;
          } else part += char;
        }
        line = part;
        continue;
      }
      const candidate = line ? `${line} ${word}` : word;
      if (line && measure(candidate) > width) {
        lines.push(line);
        line = word;
      } else line = candidate;
    }
    if (line || lines.length === 0) lines.push(line);
    return lines.join('\n');
  }).join('\n');
}

export interface ButtonTheme {
  bg: string;
  hover: string;
  press: string;
  border?: string;
}

export interface ButtonOpts {
  height?: number;
  fontSize?: number;
  theme?: ButtonTheme;
  onClick?: () => void;
  width?: number;
  corner?: number;
}

// Реальная ширина текста при заданном размере шрифта (Arial).
function textWidthPx(text: string, size: number, bold = false): number {
  const cv = document.createElement('canvas');
  const ctx = cv.getContext('2d');
  if (!ctx) return text.length * size * (bold ? 0.62 : 0.58);
  ctx.font = `${bold ? 'bold ' : ''}${size}px Arial, sans-serif`;
  return ctx.measureText(text).width;
}

/** Ширина строки для раскладки: общая утилита для всех экранов. */
export function measureTextWidth(text: string, fontSize: number, bold = false): number {
  return textWidthPx(text, fontSize, bold);
}

// Если палец/мышь отжались ВНЕ кнопки, Babylon не шлёт ей pointerup: она
// остаётся «зажатой» — фон не возвращается. Глобальный слушатель сбрасывает
// фон таких кнопок.
const pressThemes = new WeakMap<Button, { base: string; press: string }>();
// Тема каждой кнопки хранится отдельно: состояние «выбрано» (сортировка,
// вкладки) перекрашивает кнопку, и hover/press обязаны использовать
// новую тему, а не ту, что была при создании.
const buttonThemes = new WeakMap<Button, ButtonTheme>();
const pressedButtons = new Set<Button>();
let buttonResetInstalled = false;
function installButtonReset(): void {
  if (buttonResetInstalled) return;
  buttonResetInstalled = true;
  const reset = (): void => {
    if (pressedButtons.size === 0) return;
    // Микротаска: обычный pointerup Babylon обработает сам и снимет кнопку из
    // набора — тогда сбрасывать нечего. Остаются только «залипшие» кнопки,
    // у которых pointerup был отменён touch-guard'ом (жест/отпускание вне).
    queueMicrotask(() => {
      if (pressedButtons.size === 0) return;
      for (const b of pressedButtons) {
        const theme = pressThemes.get(b);
        if (theme) b.background = theme.base;
        b.scaleX = 1;
        b.scaleY = 1;
        b.alpha = 1;
      }
      pressedButtons.clear();
    });
  };
  // pointerup — обычное отжатие, pointercancel — прерванный жест (например,
  // свайп или отпускание вне канваса): в обоих случаях чистим возможный press.
  document.addEventListener('pointerup', reset, { capture: true });
  document.addEventListener('pointercancel', reset, { capture: true });
}

export function mkButton(label: string, opts: ButtonOpts = {}): Button {
  const th = opts.theme ?? BUTTON_STYLE.deck;
  const b = Button.CreateSimpleButton('b', label);
  buttonThemes.set(b, th);
  // Button.color рисует рамку, а не подпись. Не смешиваем его с цветом
  // текста: полупрозрачная рамка иначе делала активные подписи блеклыми.
  b.color = th.border ?? '#00000000';
  b.textBlock!.color = '#ffffff';
  b.textBlock!.textWrapping = false;
  b.background = th.bg;
  b.disabledColor = '#3B4350';
  b.cornerRadius = opts.corner ?? 10;
  if (th.border !== undefined) {
    b.thickness = 1;
  } else {
    b.thickness = 0;
  }
  b.height = opts.height !== undefined ? px(opts.height) : '40px';
  if (opts.width !== undefined) b.width = px(opts.width);
  b.fontFamily = FONT;
  const wantedFont = opts.fontSize ?? 16;
  // У кнопок с фиксированной шириной подпись важнее масштаба: уменьшаем
  // шрифт по РЕАЛЬНОЙ ширине текста (а не по числу символов), чтобы он
  // целиком помещался и не резался по бокам.
  let fittingFont = wantedFont;
  if (opts.width !== undefined) {
    const avail = Math.max(10, opts.width - 20);
    while (fittingFont > 10 && textWidthPx(label, fittingFont) > avail) fittingFont -= 1;
  }
  b.fontSize = fittingFont;
  b.hoverCursor = 'pointer';
  // Отключаем встроенные анимации Babylon: на pointerdown он уменьшает
  // scaleX/scaleY и меняет alpha, а при отменённом жесте pointerup до кнопки
  // не доходит — масштаб «залипает» или накапливается поверх нашего сброса.
  // Визуальный отклик даём фоном (hover/press), он управляется надёжно.
  b.pointerEnterAnimation = () => undefined;
  b.pointerOutAnimation = () => undefined;
  b.pointerDownAnimation = () => undefined;
  b.pointerUpAnimation = () => undefined;
  b.onPointerEnterObservable.add(() => {
    if (!b.isEnabled) return;
    const cur = buttonThemes.get(b) ?? th;
    b.alpha = 1;
    b.background = cur.hover;
    b.textBlock!.color = '#ffffff';
  });
  b.onPointerOutObservable.add(() => { b.background = (buttonThemes.get(b) ?? th).bg; });
  b.onPointerDownObservable.add(() => {
    const cur = buttonThemes.get(b) ?? th;
    b.background = cur.press;
    pressedButtons.add(b);
    unlockGameAudio();
  });
  if (opts.onClick !== undefined) b.onPointerUpObservable.add(opts.onClick);
  b.onPointerUpObservable.add(() => {
    pressedButtons.delete(b);
    b.background = (buttonThemes.get(b) ?? th).hover;
    play('click');
  });
  pressThemes.set(b, { base: th.bg, press: th.press });
  installButtonReset();
  return b;
}

// Перекраска кнопки без пересоздания: active/hover/press берут новую тему.
export function rethemeButton(b: Button, th: ButtonTheme): void {
  buttonThemes.set(b, th);
  pressThemes.set(b, { base: th.bg, press: th.press });
  if (!b.isEnabled) return;
  b.background = th.bg;
  b.color = th.border ?? '#00000000';
  b.thickness = th.border !== undefined ? 1 : 0;
}

export function setButtonLabel(b: Button, s: string): void {  const tb = b.children.find((c) => c instanceof TextBlock) as TextBlock | undefined;
  if (!tb) return;
  tb.text = s;
  // Кнопки с фиксированной шириной: шрифт подбираем под НОВЫЙ текст,
  // чтобы «Продолжить» и другие динамические подписи не резались по
  // бокам при крупном масштабе.
  const w = b.widthInPixels / measureScale();
  if (w > 0) {
    const wanted = (b.fontSizeInPixels || 16) / measureScale();
    let f = wanted;
    const avail = Math.max(10, w - 20);
    while (f > 10 && textWidthPx(s, f) > avail) f -= 1;
    if (f !== wanted) {
      b.fontSize = f;
      tb.fontSize = f;
    }
  }
}

// Отложенная активация: контрол (чекбокс/поле ввода) НЕ реагирует на
// pointerdown. Действие выполняется на pointerup; touch-guard выше по
// capture-пути останавливает pointerup свайпа, поэтому control не
// срабатывает. Это позволяет держать палец на элементе и скроллить.
export function deferTapActivation(ctrl: Control, activate: () => void): void {
  ctrl.onPointerUpObservable.add(() => activate());
}

// Поле ввода фокусируется только на «чистом» тапе (отжатие без движения),
// а не при зажатии — зажатие позволяет скроллить без открытия клавиатуры.
// Невидимый DOM-input для вызова нативной клавиатуры на телефонах:
// Babylon рисует поле на канвасе и сам клавиатуру не поднимает.
//
// Ввод идёт через скрытый input: он получает клавиатуру, а введённый текст
// зеркалится в поле Babylon. Важно: фокус на скрытый input снимает фокус
// с canvas, из-за чего Babylon сбрасывает focusedControl и вызывает у поля
// onBlurObservable. Поэтому сессию завершаем не по blur поля Babylon, а по
// blur самого скрытого input — иначе она рвётся сразу после открытия.
let domProxyEl: HTMLInputElement | null = null;
let domProxyTarget: InputText | null = null;
// «Поле покинули» — аналог onBlurObservable для зеркального ввода.
const inputBlurHandlers = new WeakMap<InputText, Array<() => void>>();
// Ограничение длины ввода: у InputText нет maxLength, поэтому режем по факту.
const inputMaxLen = new WeakMap<InputText, number>();
// Подписчики «сессия ввода закончилась» (экран может отложить пересборку).
const sessionEndHandlers: Array<() => void> = [];

/** Идёт ли сейчас ввод через зеркальный DOM-input (клавиатура открыта). */
export function isInputSessionActive(): boolean {
  return domProxyTarget !== null;
}

/** Подписка на завершение сессии ввода (blur скрытого input). */
export function onInputSessionEnd(cb: () => void): void {
  sessionEndHandlers.push(cb);
}

/** Максимальная длина текста в поле (обрезается прямо при вводе). */
export function setInputMaxLength(input: InputText, max: number): void {
  inputMaxLen.set(input, max);
}

// Синхронизировать каретку Babylon с позицией в скрытом input: у Babylon
// _cursorOffset считается от КОНЦА строки, у DOM selectionStart — от начала.
function syncCaretToBabylon(): void {
  if (!domProxyTarget || !domProxyEl) return;
  const v = domProxyEl.value;
  const caret = typeof domProxyEl.selectionStart === 'number' ? domProxyEl.selectionStart : v.length;
  const target = domProxyTarget as unknown as { _cursorOffset?: number; _markAsDirty?: () => void };
  target._cursorOffset = Math.max(0, v.length - caret);
  target._markAsDirty?.();
}

// Поставить каретку по месту тапа: Babylon сам вычислит _cursorOffset из
// координаты при ближайшем draw (для этого нужно, чтобы поле было в фокусе),
// затем переносим позицию в скрытый input. Babylon обнуляет _clickedCoordinate
// сразу после обработки — по этому признаку понимаем, что пересчёт состоялся,
// и повторяем попытку, если кадр ещё не был отрисован.
function applyTapCaret(input: InputText, el: HTMLInputElement, x: number): void {
  const rec = input as unknown as {
    _clickedCoordinate?: number | null;
    _cursorOffset?: number;
    _isFocused?: boolean;
    _markAsDirty?: () => void;
  };
  const host = (input as unknown as { _host?: { moveFocusToControl?: (c: Control) => void } })._host;
  const len = (input.text ?? '').length;
  let tries = 0;
  const step = (): void => {
    if (domProxyTarget !== input) return;
    // Если Babylon успел снять фокус (blur canvas при открытии клавиатуры),
    // возвращаем его — без фокуса координата тапа не обрабатывается.
    if (!rec._isFocused) host?.moveFocusToControl?.(input);
    rec._clickedCoordinate = x;
    rec._markAsDirty?.();
    window.requestAnimationFrame(() => {
      if (domProxyTarget !== input) return;
      if (rec._clickedCoordinate != null && tries < 8) {
        tries++;
        step();
        return;
      }
      const caret = Math.max(0, Math.min(len, len - (rec._cursorOffset ?? 0)));
      try {
        el.setSelectionRange(caret, caret);
      } catch {
        /* ignore */
      }
    });
  };
  step();
}

// Программный фокус на скрытом input иногда «теряется» на мобильных
// (например, если пришёлся на момент открытия клавиатуры). Пока сессия та же,
// повторяем фокус пару кадров; новый тап в другое место завершит сессию и
// остановит повторы сам.
function ensureDomFocus(input: InputText, el: HTMLInputElement): void {
  const host = (input as unknown as { _host?: { moveFocusToControl?: (c: Control) => void } })._host;
  let attempts = 0;
  const step = (): void => {
    if (domProxyTarget !== input) return;
    if (document.activeElement === el || attempts >= 6) return;
    attempts++;
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    host?.moveFocusToControl?.(input);
    window.requestAnimationFrame(step);
  };
  window.requestAnimationFrame(step);
}

function onProxyInput(): void {
  if (!domProxyTarget || !domProxyEl) return;
  domProxyTarget.text = readProxyValue(domProxyTarget, domProxyEl);
  syncCaretToBabylon();
}

// Значение скрытого input с учётом лимита длины.
function readProxyValue(target: InputText, el: HTMLInputElement): string {
  const max = inputMaxLen.get(target);
  let value = el.value;
  if (max !== undefined && value.length > max) {
    const caret = typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
    value = value.slice(0, max);
    el.value = value;
    const pos = Math.min(caret, max);
    try {
      el.setSelectionRange(pos, pos);
    } catch {
      /* ignore */
    }
  }
  return value;
}

function fireInputBlur(input: InputText): void {
  const handlers = inputBlurHandlers.get(input);
  if (!handlers) return;
  for (const h of handlers) {
    try {
      h();
    } catch {
      /* подписчик не должен ломать остальные */
    }
  }
}

// Завершить текущую сессию ввода: поле снова только для чтения,
// подписчики onInputBlur получают финальное значение.
function finalizeProxySession(): void {
  const target = domProxyTarget;
  domProxyTarget = null;
  stopProxyPoll();
  if (!target) return;
  // Не теряем последний ввод, если событие не дошло до поля Babylon
  // (мобильные IME/автозамена, вставка из буфера): досинхронизируем.
  if (domProxyEl && domProxyEl.value !== target.text) {
    target.text = readProxyValue(target, domProxyEl);
  }
  target.isReadOnly = true;
  fireInputBlur(target);
  for (const h of sessionEndHandlers) {
    try {
      h();
    } catch {
      /* подписчик не должен ломать сессию */
    }
  }
}

/** Принудительно завершить ввод (например, перед сменой экрана). */
export function endInputSession(): void {
  if (domProxyEl && document.activeElement === domProxyEl) {
    domProxyEl.blur(); // обработчик blur сам вызовет finalizeProxySession
  } else {
    finalizeProxySession();
  }
}

// Пока сессия жива, раз в 150 мс сверяем значение: часть мобильных
// клавиатур/IME обновляет текст без события input (или присылает его
// после blur). Это страховка, чтобы введённое всегда появлялось в поле.
let proxyPollTimer: number | null = null;

function startProxyPoll(): void {
  stopProxyPoll();
  proxyPollTimer = window.setInterval(() => {
    if (!domProxyTarget || !domProxyEl) {
      stopProxyPoll();
      return;
    }
    if (domProxyEl.value !== domProxyTarget.text) onProxyInput();
  }, 150);
}

function stopProxyPoll(): void {
  if (proxyPollTimer !== null) {
    window.clearInterval(proxyPollTimer);
    proxyPollTimer = null;
  }
}

function ensureDomProxy(): HTMLInputElement {
  if (domProxyEl && domProxyEl.isConnected) return domProxyEl;
  const el = document.createElement('input');
  el.id = 'dg-input-proxy';
  el.setAttribute('autocapitalize', 'off');
  el.setAttribute('autocomplete', 'off');
  el.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;'
    + 'border:0;padding:0;margin:0;z-index:2147483647;pointer-events:none;background:transparent;';
  // Слушатели навешиваются один раз и живут, пока элемент в DOM.
  el.addEventListener('input', onProxyInput);
  // Мобильные IME/автозамена могут менять текст только composition-событием.
  el.addEventListener('compositionupdate', onProxyInput);
  el.addEventListener('compositionend', onProxyInput);
  el.addEventListener('change', onProxyInput);
  el.addEventListener('blur', finalizeProxySession);
  // Стрелки/перемещение каретки меняют selection без события input.
  el.addEventListener('keyup', syncCaretToBabylon);
  el.addEventListener('click', syncCaretToBabylon);
  el.addEventListener('select', syncCaretToBabylon);
  document.body.appendChild(el);
  domProxyEl = el;
  return el;
}

/** Подписка на «поле потеряло фокус» для зеркального DOM-ввода. */
export function onInputBlur(input: InputText, cb: () => void): void {
  const list = inputBlurHandlers.get(input) ?? [];
  list.push(cb);
  inputBlurHandlers.set(input, list);
}

export function focusInputOnTap(input: InputText): void {
  // Babylon assigns focus from pointerdown for tabIndex controls. Defer it
  // until a clean pointerup so a held press can become a scroll gesture.
  // Resolve _host at activation time; this helper runs before tree insertion.
  input.tabIndex = -1;
  input.isReadOnly = true;
  // Отключаем нативный prompt браузера («Please enter text:»), который
  // Babylon показывает при фокусе с touch.
  (input as unknown as { disableMobilePrompt?: boolean }).disableMobilePrompt = true;
  // Запоминаем координату тапа (абсолютная x Babylon): по ней поле поставит
  // каретку в место нажатия, а не только в конец текста.
  const tap = input as unknown as { _dgTapX?: number };
  input.onPointerDownObservable.add((info) => {
    const x = (info as unknown as { x?: number }).x;
    if (typeof x === 'number' && Number.isFinite(x)) tap._dgTapX = x;
  });
  deferTapActivation(input, () => {
    const host = (input as unknown as { _host?: { moveFocusToControl?: (c: Control) => void } })._host;
    const x = tap._dgTapX;
    tap._dgTapX = undefined;
    // Повторный тап, когда сессия этого же поля ещё жива: не перезапускаем
    // её (blur+focus на мобильных срабатывает нестабильно), а только двигаем
    // каретку — ровно как в нативном поле.
    if (domProxyTarget === input && domProxyEl && document.activeElement === domProxyEl) {
      input.isReadOnly = false;
      if (typeof x === 'number') applyTapCaret(input, domProxyEl, x);
      else syncCaretToBabylon();
      return;
    }
    // Переход между полями без blur скрытого input: завершаем прошлую сессию.
    finalizeProxySession();
    const el = ensureDomProxy();
    el.value = input.text ?? '';
    input.isReadOnly = false;
    domProxyTarget = input;
    startProxyPoll();
    // 1) Фокус на скрытый input — поднимает нативную клавиатуру на телефонах.
    //    Браузер при этом снимает фокус с canvas.
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    // 2) Возвращаем визуальный фокус полю Babylon (каретка/подсветка) и
    //    включаем зеркалирование — уже после возможного сброса фокуса canvas.
    host?.moveFocusToControl?.(input);
    ensureDomFocus(input, el);
    // 3) Каретка — по месту тапа (Babylon считает индекс), иначе в конец.
    if (typeof x === 'number') {
      applyTapCaret(input, el, x);
    } else {
      try {
        el.setSelectionRange(el.value.length, el.value.length);
      } catch {
        /* ignore */
      }
      syncCaretToBabylon();
    }
  });
}


// Глобальный touch-guard: если палец начал на элементе UI (кнопка, поле,
// чекбокс) и сдвинулся больше порога — это жест (скролл/свайп), и элемент
// не должен активироваться. Работает в capture-фазе до Babylon: pointerup
// при движении не доходит до контрола, а фокус с полей снимается. Фишки
// (tileFig) исключены — там свой drag&drop.
let touchGuardInstalled = false;
export function installGlobalTouchGuard(rootControl: Control): void {
  if (touchGuardInstalled) return;
  touchGuardInstalled = true;
  let pid: number | null = null;
  let sx = 0;
  let sy = 0;
  let moved = false;
  const pointIn = (c: unknown, x: number, y: number): boolean => {
    const m = (c as { _currentMeasure?: { left: number; top: number; width: number; height: number } })._currentMeasure;
    if (!m) return false;
    const s = measureScale();
    return x >= m.left / s && x <= (m.left + m.width) / s
      && y >= m.top / s && y <= (m.top + m.height) / s;
  };
  const toGui = (e: PointerEvent): { x: number; y: number } => {
    try {
      const cv = document.getElementById('canvas') as HTMLCanvasElement | null;
      if (!cv) return { x: e.clientX, y: e.clientY };
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    } catch {
      return { x: e.clientX, y: e.clientY };
    }
  };
  const isTileAt = (x: number, y: number): boolean => {
    const walk = (c: unknown): boolean => {
      if (!c) return false;
      const cc = c as { children?: unknown[]; name?: string };
      if (!pointIn(c, x, y)) return false;
      if (cc.name === 'tileFig') return true;
      for (const child of [...(cc.children ?? [])].reverse()) {
        if (walk(child)) return true;
      }
      return false;
    };
    return walk(rootControl);
  };
  // Ползунки громкости сами ведут drag. Раньше guard считал движение пальца
  // «свайпом» и гасил pointermove — в меню ползунок замирал, хотя в игре
  // успевал сработать. Такие контролы не трогаем.
  const isSliderAt = (x: number, y: number): boolean => {
    const walk = (c: unknown): boolean => {
      if (!c) return false;
      const cc = c as { children?: unknown[]; name?: string };
      if (!pointIn(c, x, y)) return false;
      if (cc.name === 'srowSlider' || c instanceof Slider) return true;
      for (const child of [...(cc.children ?? [])].reverse()) {
        if (walk(child)) return true;
      }
      return false;
    };
    return walk(rootControl);
  };
  // Полоса прокрутки — штатный drag Babylon: guard её не трогает, иначе
  // нативный захват ползунка ломается (pointermove не доходит до canvas).
  const isOnAnyScrollbar = (x: number, y: number): boolean => {
    let hit = false;
    const walk = (c: unknown): void => {
      if (!c || hit) return;
      const n = c as {
        children?: unknown[];
        barSize?: number;
        _verticalBar?: { isVisible: boolean };
        _horizontalBar?: { isVisible: boolean };
        _currentMeasure?: { left: number; top: number; width: number; height: number };
      };
      if (n._verticalBar !== undefined || n._horizontalBar !== undefined) {
        const m = n._currentMeasure;
        if (m) {
          const s = measureScale();
          const left = m.left / s;
          const top = m.top / s;
          const width = m.width / s;
          const height = m.height / s;
          const barSize = Math.max(6, (n.barSize ?? 0) / s);
          if (n._verticalBar?.isVisible
            && x >= left + width - barSize && x <= left + width
            && y >= top && y <= top + height) hit = true;
          if (!hit && n._horizontalBar?.isVisible
            && y >= top + height - barSize && y <= top + height
            && x >= left && x <= left + width) hit = true;
        }
      }
      for (const child of [...(n.children ?? [])].reverse()) {
        if (hit) return;
        walk(child);
      }
    };
    walk(rootControl);
    return hit;
  };
  const down = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    const g = toGui(e);
    if (isTileAt(g.x, g.y)) return;
    if (isSliderAt(g.x, g.y)) return;
    if (isOnAnyScrollbar(g.x, g.y)) return;
    pid = e.pointerId;
    sx = e.clientX;
    sy = e.clientY;
    moved = false;
  };
  const move = (e: PointerEvent): void => {
    if (pid === null || e.pointerId !== pid) return;
    if (Math.abs(e.clientX - sx) > 5 || Math.abs(e.clientY - sy) > 5) {
      moved = true;
    }
    if (moved) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  // Drag фишки сбрасывает guard постфактум (см. abortTouchGestures):
  // геометрическая проверка на pointerdown может ошибиться.
  registerGestureAborter(() => {
    pid = null;
    moved = false;
  });
  const up = (e: PointerEvent): void => {
    if (pid === null || e.pointerId !== pid) return;
    pid = null;
    if (moved) {
      if (document.activeElement && document.activeElement !== document.body) {
        (document.activeElement as HTMLElement).blur();
      }
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const opts = { capture: true, passive: false } as const;
  document.addEventListener('pointerdown', down, opts);
  document.addEventListener('pointermove', move, opts);
  document.addEventListener('pointerup', up, { capture: true });
  document.addEventListener('pointercancel', up, { capture: true });
}

const ComboBoxDefaultHeight = '30px';

export interface LabelOpts {
  color?: string;
  fontSize?: number;
  noWrap?: boolean;
  align?: 'left' | 'right' | 'center';
  hAlign?: 'left' | 'right' | 'center';
  vAlign?: 'top' | 'bottom' | 'center';
  width?: number | string;
  height?: number | string;
  outline?: string;
  outlineWidth?: number;
}

export function mkLabel(text: string, opts: LabelOpts = {}): TextBlock {
  const tb = new TextBlock('label', text);
  tb.color = opts.color ?? SKIN.text;
  tb.fontSize = opts.fontSize ?? 16;
  tb.fontFamily = FONT;
  tb.textWrapping = !opts.noWrap;
  tb.resizeToFit = false;
  tb.textHorizontalAlignment =
    opts.align === 'left' ? Control.HORIZONTAL_ALIGNMENT_LEFT :
    opts.align === 'right' ? Control.HORIZONTAL_ALIGNMENT_RIGHT :
    Control.HORIZONTAL_ALIGNMENT_CENTER;
  tb.textVerticalAlignment =
    opts.vAlign === 'top' ? Control.VERTICAL_ALIGNMENT_TOP :
    opts.vAlign === 'bottom' ? Control.VERTICAL_ALIGNMENT_BOTTOM :
    Control.VERTICAL_ALIGNMENT_CENTER;
  if (opts.hAlign !== undefined) {
    tb.horizontalAlignment =
      opts.hAlign === 'left' ? Control.HORIZONTAL_ALIGNMENT_LEFT :
      opts.hAlign === 'right' ? Control.HORIZONTAL_ALIGNMENT_RIGHT :
      Control.HORIZONTAL_ALIGNMENT_CENTER;
  }
  if (opts.width !== undefined) tb.width = typeof opts.width === 'number' ? px(opts.width) : opts.width;
  if (opts.height !== undefined) tb.height = typeof opts.height === 'number' ? px(opts.height) : opts.height;
  else tb.height = ComboBoxDefaultHeight;
  if (opts.outline !== undefined) {
    tb.outlineColor = opts.outline;
    tb.outlineWidth = opts.outlineWidth ?? Math.max(3, Math.floor((opts.fontSize ?? 16) / 6));
  }
  return tb;
}

export interface SoftPanelOpts {
  bg?: string;
  bgAlpha?: number;
  border?: string;
  thickness?: number;
  corner?: number;
  width?: number | string;
  height?: number | string;
}

export interface SoftPanel {
  root: Container;
  fill: Rectangle;
}

// Панель с полупрозрачной заливкой: заливка — отдельный слой, чтобы
// прозрачность не касалась содержимого (в Godot это StyleBoxFlat с альфой).
export function softPanel(opts: SoftPanelOpts = {}): SoftPanel {
  const root = new Container('sp');
  root.width = opts.width !== undefined ? (typeof opts.width === 'number' ? px(opts.width) : opts.width) : '100%';
  root.height = opts.height !== undefined ? (typeof opts.height === 'number' ? px(opts.height) : opts.height) : '100%';
  const fill = new Rectangle('fill');
  fill.cornerRadius = opts.corner ?? 10;
  fill.thickness = opts.thickness ?? 0;
  fill.color = opts.border ?? '#00000000';
  fill.background = opts.bg ?? '#00000000';
  fill.alpha = opts.bgAlpha ?? 1;
  fill.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  fill.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  fill.width = '100%';
  fill.height = '100%';
  root.addControl(fill);
  return { root, fill };
}

export function gapControl(h: number): Control {
  const c = new Control('gap');
  c.height = px(h);
  return c;
}

export function spacerW(w: number): Control {
  const c = new Control('gapw');
  c.width = px(w);
  return c;
}

export function column(gapPx = 14): StackPanel {
  const sp = new StackPanel('col');
  sp.isVertical = true;
  sp.spacing = gapPx;
  return sp;
}

export function hrow(gapPx = 12): StackPanel {
  const sp = new StackPanel('hrow');
  sp.isVertical = false;
  sp.spacing = gapPx;
  return sp;
}

export interface CheckRowOpts {
  height: number;
  fontSize: number;
  maxLabelWidth?: number;
  onChange?: (v: boolean) => void;
  /** Цвет галочки: служебные экраны передают приглушённый акцент. */
  color?: string;
}

// Горизонтальный ряд: чекбокс + подпись, вся пара центрируется —
// соответствие fit_checkbox оригинала.
export function checkboxRow(label: string, checked: boolean, opts: CheckRowOpts): { root: StackPanel; setChecked: (v: boolean) => void } {
  const row = new StackPanel('crow');
  row.isVertical = false;
  row.height = px(opts.height);
  row.spacing = 8;
  row.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  const cb = new Checkbox('cb');
  cb.width = px(Math.round(opts.height * 0.45));
  cb.height = cb.width;
  cb.isChecked = checked;
  cb.color = opts.color ?? SKIN.gold;
  cb.background = '#00000000';
  cb.thickness = Math.max(2, Math.round(opts.height / 15));
  // Тoggle только на «чистом» тапе (отжатие без движения): зажатие
  // позволяет скроллить, не меняя состояние.
  // Checkbox Babylon переключается внутри _onPointerDown, поэтому
  // блокируем штатный toggle и выполняем его вручную при pointerup.
  cb.isReadOnly = true;
  // Один переключатель на чекбокс и на его подпись: тап по тексту тоже
  // меняет состояние — иначе по маленькой галочке на телефоне не попасть.
  const toggle = (): void => {
    cb.isChecked = !cb.isChecked;
  };
  deferTapActivation(cb, toggle);
  cb.onIsCheckedChangedObservable.add((v: boolean) => {
    opts.onChange?.(v);
  });
  // Ширина подписи — оценка по числу символов (ширина глифа ≈ 0.62em),
  // чтобы ряд «обнимал» содержимое целиком.
  const naturalLabelWidth = Math.round(opts.fontSize * 0.62 * label.length) + Math.round(opts.fontSize * 0.5);
  const lblW = opts.maxLabelWidth === undefined ? naturalLabelWidth : Math.min(naturalLabelWidth, opts.maxLabelWidth);
  const lbl = mkLabel(label, { fontSize: opts.fontSize, width: lblW, height: opts.height, hAlign: 'left' });
  lbl.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  lbl.isHitTestVisible = true;
  // Подпись — часть переключателя: тап по тексту срабатывает как тап
  // по самому чекбоксу (со свайп-защитой, как у галочки).
  deferTapActivation(lbl, toggle);
  row.addControl(cb);
  row.addControl(lbl);
  return { root: row, setChecked: (v: boolean) => { cb.isChecked = v; } };
}

export interface SliderRowOpts {
  fontSize: number;
  /** Цвет заполненной части и ползунка. */
  color?: string;
  /** Цвет незаполненной дорожки. */
  track?: string;
  height?: number;
  /** Живое изменение (во время перетаскивания) — для звука. */
  onChange?: (v: number) => void;
  /** Отпустили ползунок — можно сохранять настройку. */
  onCommit?: (v: number) => void;
}

/**
 * Строка «подпись + процент» и ползунок 0…100 под ней.
 * Подпись сверху, а не сбоку: при крупном тексте длинные названия не
 * влезают в узкую колонку рядом с дорожкой.
 */
export function sliderRow(
  label: string,
  value: number,
  opts: SliderRowOpts,
): { root: StackPanel; setValue: (v: number) => void; getValue: () => number } {
  let current = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  const root = new StackPanel('srow');
  root.isVertical = true;
  root.width = '100%';
  root.spacing = 2;

  const headH = Math.max(20, Math.round(opts.fontSize * 1.5));
  const head = new Container('srowHead');
  head.width = '100%';
  head.height = px(headH);
  const lbl = mkLabel(label, {
    fontSize: opts.fontSize,
    height: '100%',
    align: 'left',
    hAlign: 'left',
    noWrap: true,
  });
  lbl.width = '72%';
  const val = mkLabel(`${current}%`, {
    fontSize: opts.fontSize,
    height: '100%',
    align: 'right',
    hAlign: 'right',
    noWrap: true,
  });
  val.width = '28%';
  head.addControl(lbl);
  head.addControl(val);
  root.addControl(head);

  const slider = new Slider('srowSlider');
  slider.minimum = 0;
  slider.maximum = 100;
  slider.value = current;
  slider.width = '100%';
  slider.height = px(opts.height ?? 26);
  slider.thumbWidth = px(18);
  slider.barOffset = px(3);
  slider.isThumbCircle = true;
  slider.color = opts.color ?? SKIN.gold;
  slider.background = opts.track ?? '#FFFFFF33';
  slider.borderColor = '#00000000';
  slider.thumbColor = '#FFFFFF';
  slider.isPointerBlocker = true;
  // Шаг 1 %: проценты — целые, дробные доли не нужны.
  slider.step = 1;
  root.addControl(slider);

  const apply = (v: number): void => {
    current = Math.max(0, Math.min(100, Math.round(v)));
    val.text = `${current}%`;
    opts.onChange?.(current);
  };
  slider.onValueChangedObservable.add((v: number) => apply(v));
  slider.onPointerUpObservable.add(() => opts.onCommit?.(current));
  // Тап по дорожке тоже меняет значение: onValueChanged сработает сам.
  return {
    root,
    setValue: (v: number) => {
      current = Math.max(0, Math.min(100, Math.round(v)));
      slider.value = current;
      val.text = `${current}%`;
    },
    getValue: () => current,
  };
}

export interface DropOpt {
  label: string;
  value: string;
}// Кастомный dropdown: кнопка OptionButton + попап-список поверх экрана
// (в @babylonjs/gui v8 выпадающих списков нет).
export interface DropdownHandle {
  root: StackPanel;
  setOptions: (items: string[], currentIndex: number, onPick?: (index: number) => void) => void;
  getSelected: () => number;
}

export interface DropdownCtx {
  openFor: (anchor: Control, items: string[], currentIndex: number, onPick: (index: number) => void, widthPx?: number) => void;
}

export function dropdownRow(
  label: string,
  ctx: DropdownCtx,
  opts: { height?: number; fontSize?: number; btnWidth?: number; lblWidth?: number; stacked?: boolean },
): DropdownHandle {
  const height = opts.height ?? 42;
  const fontSize = opts.fontSize ?? 16;
  const row = new StackPanel('dro');
  row.isVertical = !!opts.stacked;
  if (opts.stacked) {
    // Узкий экран: подпись сверху, кнопка под ней — иначе ряд шире
    // доступного места и уезжает за край модалки/меню.
    row.width = '100%';
    row.height = px(height * 2 + 4);
    row.spacing = 4;
  } else {
    row.height = px(height);
    row.spacing = label ? 10 : 0;
    row.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  }
  // Подпись всегда прижата к левому краю своего места: раньше текст
  // центрировался внутри фиксированной ширины метки и ряды «плясали».
  const lbl = mkLabel(label, { fontSize, noWrap: true, height, hAlign: 'left', align: 'left' });
  if (!label) {
    lbl.width = px(0);
  } else if (opts.stacked) {
    lbl.width = '100%';
  } else if (opts.lblWidth !== undefined) {
    lbl.width = px(opts.lblWidth);
  } else {
    lbl.resizeToFit = true;
  }
  let items: string[] = [];
  let cur = -1;
  let pick: (i: number) => void = () => {};
  const btnW = opts.btnWidth ?? Math.round(height * 2.8);
  const btn = mkButton('', { height, fontSize, theme: BUTTON_STYLE.deck });
  btn.width = px(btnW);
  // Подпись кнопки подгоняем под ширину: длинные значения («Невозможный»)
  // иначе упираются в края. Базовый шрифт запоминаем, чтобы при выборе
  // короткого значения размер вернулся к прежнему.
  // Базовый шрифт берём из переданного значения: у ещё не добавленной в
  // дерево кнопки fontSizeInPixels не учитывает idealRatio, и деление на
  // measureScale() уменьшало подпись вдвое.
  const btnBaseFont = fontSize;
  const applyBtnText = (s: string): void => {
    btn.textBlock!.text = s;
    const avail = Math.max(10, btnW - 20);
    let f = btnBaseFont;
    while (f > 10 && textWidthPx(s, f) > avail) f -= 1;
    btn.fontSize = f;
    btn.textBlock!.fontSize = f;
  };
  if (opts.stacked) btn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  row.addControl(lbl);
  row.addControl(btn);
  btn.onPointerClickObservable.add(() => {
    ctx.openFor(btn, items, cur, (i) => {
      cur = i;
      applyBtnText(items[i] ?? '');
      pick(i);
    }, btnW);
  });
  return {
    root: row,
    setOptions: (lst, currentIndex, onPick) => {
      items = lst;
      cur = currentIndex;
      applyBtnText(lst[currentIndex] ?? '');
      if (onPick !== undefined) pick = onPick;
    },
    getSelected: () => cur,
  };
}

// Полноэкранный catcher с меню-списком; закрывается тапом мимо.
export function popupList(
  rootOverlay: Container,
  anchor: Control,
  items: string[],
  currentIdx: number,
  onPick: (idx: number) => void,
  fontSize: number,
  widthPx?: number,
): void {
  const catcher = new Container('catch');
  catcher.width = '100%';
  catcher.height = '100%';
  catcher.isPointerBlocker = true;
  catcher.zIndex = 1000;
  let closed = false;
  let unregister = (): void => undefined;
  const closePopup = (): void => {
    if (closed) return;
    closed = true;
    rootOverlay.removeControl(catcher);
    unregister();
    window.removeEventListener('wheel', onWheelClose);
    window.removeEventListener('keydown', onKeyClose);
  };
  const onWheelClose = (): void => closePopup();
  const onKeyClose = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') closePopup();
  };
  // Тап мимо списка — закрыть; скролл/нажатие другого элемента — тоже.
  catcher.onPointerUpObservable.add(() => closePopup());
  window.addEventListener('wheel', onWheelClose);
  window.addEventListener('keydown', onKeyClose);
  let listW = 200;
  try {
    const m = (anchor as unknown as { _currentMeasure?: { width: number; top: number } })._currentMeasure;
    if (m && m.width > 20) listW = Math.round(m.width / measureScale());
  } catch {
    listW = 200;
  }
  listW = Math.max(listW, 160);
  if (widthPx !== undefined && widthPx > 40) listW = Math.max(listW, widthPx);
  let ax = 8;
  let ay = 8;
  try {
    const m = (anchor as unknown as { _currentMeasure?: { left: number; top: number; height: number; width: number } })._currentMeasure;
    if (m && Number.isFinite(m.left) && Number.isFinite(m.top)) {
      const s = measureScale();
      ax = Math.max(4, Math.round(m.left / s));
      ay = Math.round((m.top + m.height) / s + 2);
    }
  } catch {
    ax = 8;
    ay = 8;
  }
  // Список не должен быть уже самой длинной подписи: иначе текст липнет к
  // краям («Невозможный» и т. п.). Расширяем под пункт, но не за экран.
  let widest = 0;
  for (const it of items) widest = Math.max(widest, Math.ceil(textWidthPx(it, fontSize)));
  const screenW = viewWidth();
  const maxAllowed = screenW > 0 ? Math.max(160, screenW - ax - 10) : listW + 40;
  listW = Math.min(Math.max(listW, widest + 28), maxAllowed);
  const list = new StackPanel('list');
  list.width = px(listW);
  list.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  list.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
  list.left = px(Math.min(Math.max(4, ax), 2000));
  list.top = px(Math.min(Math.max(4, ay), 2000));
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const b = mkButton(it, {
      theme: i === currentIdx
        ? { bg: '#37578C', hover: '#3B5D96', press: '#2C456E' }
        : BUTTON_STYLE.deck,
      height: fontSize + 12,
      fontSize,
      width: listW,
      corner: 6,
    });
    b.width = px(listW);
    b.onPointerClickObservable.add(() => {
      closePopup();
      onPick(i);
    });
    list.addControl(b);
  }
  catcher.addControl(list);
  rootOverlay.addControl(catcher);
  unregister = registerModalLayer(catcher);
}

// Модальный оверлей: Container-корень (иначе дети-кнопки не получают
// события) + отдельный «затемнитель»-лист, который перехватывает клики
// мимо панели.
export function modalOverlay(
  host: Container,
  name: string,
  opts: { alpha?: number; zIndex?: number } = {},
): { overlay: Container; close: () => void } {
  const overlay = new Container(name);
  overlay.width = '100%';
  overlay.height = '100%';
  overlay.zIndex = opts.zIndex ?? 900;
  const dim = new Rectangle(name + 'Dim');
  dim.background = '#000000';
  dim.alpha = opts.alpha ?? 0.78;
  dim.thickness = 0;
  dim.width = '100%';
  dim.height = '100%';
  dim.isPointerBlocker = true;
  overlay.addControl(dim);
  host.addControl(overlay);
  const unregister = registerModalLayer(overlay);
  return {
    overlay,
    close: () => {
      host.removeControl(overlay);
      unregister();
    },
  };
}
