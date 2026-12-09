import {
  Button,
  Container,
  Control,
  Ellipse,
  Image as GuiImage,
  Rectangle,
  ScrollViewer,
  StackPanel,
  TextBlock,
} from '@babylonjs/gui';
import { PointerEventTypes, Scene } from '@babylonjs/core';
import { hintTilesText, t } from '../core/lang';
import {
  fs,
  fsCapped,
  HandSort,
  loadSettings,
  recordLocalGameResult,
  recordLocalGameStarted,
  saveSettings,
  tileSize,
} from '../core/settings';
import { GameState, GsRow, MatchMode } from '../core/game_state';
import { LEVEL_IMPOSSIBLE, TurnPlanner } from '../core/turn_planner';
import { AchievementDef, DAILY_BOT_LEVEL, botCharacterFor, claimDailyReward, dayKey, onGameEnd, addCoins, unlockAchievement, recordDailyStars } from '../core/meta';
import { dailyModifierById, dailyStarsFor } from '../core/daily';
import { TileFace } from '../core/tile';
import { validateRow } from '../core/rules';
import { tileById } from '../core/deck';
import { flowGap, layoutFlow, FlowItem } from './flow';
import { TileFigure, TileMarks } from './tile_figure';
import { planFlights } from './flight_plan';
import {
  avatarTexture,
  menuIconTexture,
  roomTexture,
  tableMatTexture,
  TableTheme,
  themeById,
  woodTexture,
} from './skin_art';
import {
  abortTouchGestures,
  BUTTON_STYLE,
  DropdownCtx,
  enableSmoothScroll,
  estimateWrappedTextHeight,
  gapControl,
  mkButton,
  mkLabel,
  modalOverlay,
  popupList,
  rethemeButton,
  setButtonLabel,
  scrollViewerByPixels,
  SKIN,
  wrapTextToWidth,
  softPanel,
  px,
  type ButtonTheme,
} from './uiskin';
import { openRulesOverlay, openSettingsOverlay } from './overlays';
import { platform, withInterstitial } from '../platform';
import { play } from '../core/audio';
import { measureTextWidth } from './uiskin';
import { measureScale, viewHeight, viewWidth } from './viewport';
import type { OfflineHost } from './ports';
import type { DraftMsg, GameEnvelope, GameErrorMsg, GameView, RematchStateMsg } from '../net/protocol';

interface RowFig {
  rowId: number;
  root: Container;
  fill: Rectangle;
  host: Container;
  figures: TileFigure[];
  items: FlowItem[];
  // визуальная строка каждого тайла (ряды переносятся при переполнении)
  lineOf: number[];
  hintZone: boolean;
  // размеры блока в потоке стола
  w: number;
  h: number;
  // подсветка места вставки при перетаскивании
  caret: Rectangle;
  empty: boolean;
  baseBorder: string;
  baseBg: string;
  baseThickness: number;
}

interface DropTarget {
  rowId: number;
  index: number;
  caretX: number;
  rect: { x: number; y: number; w: number; h: number };
  /** Ряд станет валидным сразу после вставки (иначе подсветка красная). */
  valid: boolean;
  /** Фишка встаёт на место этого джокера, а джокер уходит в руку. */
  swapJokerId?: number;
}

interface TileSrc {
  kind: 'hand' | 'row';
  rowId: number;
  index: number;
}

interface DragData {
  face: TileFace;
  src: TileSrc;
  previewHost: Container;
  targetRow?: number;
  index?: number;
  swapJokerId?: number;
  obs: import('@babylonjs/core').Observer<import('@babylonjs/core').PointerInfo>;
}

interface TileSnapshot {
  face: TileFace;
  rect: { x: number; y: number; w: number; h: number };
  slot?: string;
  rowId?: number;
  // Скрытые фишки (рука бота) не должны «просвечивать» во время полёта.
  faceDown?: boolean;
}

// Пауза после взятия, прежде чем передать ход/показать титр: анимация
// (крупная карточка + полёт) должна доиграть, иначе её закрывает затемнение.
const DRAW_ANIM_MS = 1500;
const BOT_THINK_MS = 1500;
const BOT_STEP_MS = 550;
const BOT_MIN_WAIT_MS = 1400;
// Локальные перелёты: максимум 80 мс задержки. Иначе ряд успевает
// перестроиться, а фишка ещё висит на старом месте.
const LOCAL_FLIGHT_MAX_DELAY_MS = 80;
// Как часто максимум перезапускается автопрокрутка стола за ходом бота.
const BOT_SCROLL_THROTTLE_MS = 1000;
// Единый боковой отступ экрана и отступ сверху: верхняя панель, чипы,
// стол, рука и нижние кнопки живут в одной сетке.
const SIDE_PAD = 12;
const TOP_PAD = 10;
// Толщина деревянной рамы стола.
const TABLE_INSET = 12;

// Кнопка запускает rewarded-рекламу: помечаем её значком «Реклама» на всех
// площадках, где такая реклама предусмотрена сборкой, даже если SDK ещё
// грузится или реклама временно недоступна. На своём сайте (standalone)
// рекламы нет — там пометки не будет.
function adMarkedButton(): boolean {
  return platform.supportsRewarded || platform.supportsRewardedByDesign;
}

// Оффлайн-экран: стол, рука, drag&drop, боты, пас/победа-оверлеи.
// В onlineMode тот же интерфейс обслуживает сетевую партию: состояние
// приходит с сервера (GAME_STATE/DRAFT), ходы уходят через API.
export class OfflineGame {
  private boardRoot!: Container;
  private state: GameState | null = null;
  private planner = new TurnPlanner();
  running = false;

  // сетевая партия
  onlineMode = false;
  private roomCode = '';
  private onlineTimer: ReturnType<typeof setInterval> | null = null;
  // запрос в полёте: сеть не возвращает мгновенно, двойной ход недопустим
  private sending = false;
  // красная подсветка рядов от серверного game.error (row → reason)
  private serverErrorRows = new Map<number, string>();
  // подтверждённый сервером стол: эталон для expire чужого черновика
  private lastConfirmedTable: { id: number; tiles: number[] }[] = [];
  private lastDraftPayload = '';
  private draftNewIds = new Set<number>();
  private draftFrom = -1;
  // Черновик, пришедший во время чужой анимации: применяем его только после
  // того, как очередь презентаций доиграет (refresh посреди полёта ломает
  // призраков и дублирует фишки).
  private pendingDraft: DraftMsg | null = null;
  private draftExpireTimer = 0;
  private draftResendTimer = 0;
  // ===== очередь презентаций сетевых ходов (game.gd _present_queue) =====
  // Данные применяются сразу (стол всегда актуален), а показываются
  // строго по очереди: шаги — титр — шаги. Цепочки ботов иначе рвут
  // друг друга: следующий коммит прилетал раньше предыдущего.
  private presentQueue: Array<
    | { kind: 'title'; seat: number; text: string }
    | {
        kind: 'steps'; seat: number; ids: number[]; rowId: number;
        before: Map<number, TileSnapshot>; scrollTop: number;
      }
    | {
        kind: 'draft'; seat: number; ids: number[]; rowId: number;
        before: Map<number, TileSnapshot>; scrollTop: number;
      }
  > = [];
  private presentBusy = false;
  private presentGen = 0;
  private shownSeat = -1;
  private flightActive = false;
  private refreshPending = false;
  private titlePendingSeat = -1;
  private titleShownFor = -1;
  private pendingSteps: {
    ids: number[]; seat: number; rowId: number;
    before: Map<number, TileSnapshot>; scrollTop: number;
  }[] = [];
  private tableScrollRaf = 0;
  private tableScrollGeneration = 0;
  private tableScrollDone: (() => void) | null = null;
  // Троттлинг автопрокрутки стола за ходом бота: первое изменение поля
  // подхватываем сразу, дальше — не чаще раза в интервал, чтобы анимация
  // выкладки не перезапускалась на каждом шаге.
  private botScrollTimer = 0;
  private botScrollLastAt = 0;
  private botScrollRowId = -1;
  private botScrollGen = -1;
  private botScrollWaiters: Array<() => void> = [];
  private lastWaitEnv: GameEnvelope | null = null;
  // локальная статистика: партия считается, только если за столом ровно
  // один живой игрок (остальные — боты). Hot-seat не учитывается.
  private localStatsEligible = false;
  private localStatsHumanSeat = -1;
  private localStatsResultDone = false;
  private platformScoreReported = false;
  // wait-панель (paused/waiting/grace)
  private waitHost: Container | null = null;
  private waitLab: TextBlock | null = null;
  private graceTick: ReturnType<typeof setInterval> | null = null;

  private topRow!: Container;
  private actionsHost!: Container;
  private topActions!: StackPanel;
  private deckBtn!: Button;
  private saveBtn!: Button;
  private hintBtn!: Button;
  // Значок «Реклама» на кнопке подсказки: виден на всех сборках, где
  // подсказка выдаётся за rewarded-видео.
  private hintAdBadge!: Rectangle;
  private timerLab!: TextBlock;
  private timerOverflowRow!: Container;
  private timerOverflowLab!: TextBlock;
  private timerText = '';
  private timerSample = '';
  private timerName = '';
  private timerMine = false;
  private timerOverflowByFit = false;
  private timerSecond = 0;
  private timerInOverflow = false;
  private timerOverflowHeight = 0;
  private allTopActionButtons: Button[] = [];
  private hiddenTopActionNames: string[] = [];
  private chipsRow!: StackPanel;
  private chipsScroll!: ScrollViewer;
  // Плавная горизонтальная прокрутка ряда чипов к игроку, чей сейчас ход.
  private chipsScrollRaf = 0;
  private chipsScrollToken = 0;
  private lastChipSeat = -1;
  private rowsScroll!: ScrollViewer;
  private rowsInner!: Container;
  private tableBox!: Container;
  private tableMat!: GuiImage;
  private handPanel!: Container;
  private handHost!: Container;
  private handWood!: GuiImage;
  private handToolbar!: Container;
  private sortColorBtn!: Button;
  private sortValueBtn!: Button;
  private newRowBtn!: Button;
  // ряд, созданный кнопкой «+ Новый ряд» и ещё не получивший фишку
  private openRowId = -1;
  // Каретка места вставки: живёт поверх перетаскиваемой фишки.
  private dropCaret: Rectangle | null = null;
  private dropCaretGlow: Rectangle | null = null;
  private dropArrow: TextBlock | null = null;
  private bottomBtn!: Button;
  private undoBtn!: Button;
  private restoreBtn!: Button;
  private popups!: Container;
  // отдельный слой для бейджей-«галочек»: они шире фишки и не должны
  // обрезаться ни ею, ни соседними фишками
  private badgeLayer!: Container;
  // Призраки перелёта находятся под бейджами, чтобы карточка не закрывала
  // собственную галочку во время движения.
  private flightLayer!: Container;
  // прежние фишки по id на время пересборки — чтобы перенести бейджи
  private inheritFigs: Map<number, TileFigure> | null = null;
  private ctx!: DropdownCtx;

  private rowFigs: RowFig[] = [];
  private handFigs: TileFigure[] = [];
  // Поколение покачивания руки: старый RAF завершается при пересборке экрана.
  private handBobGen = 0;
  private dragData: DragData | null = null;
  private dragPointer: { x: number; y: number } | null = null;
  private dragPointerAbort: AbortController | null = null;
  private dragAutoScrollRaf = 0;
  private dragAutoScrollLast = 0;
  // Награды за комбинации текущего хода: ряд → уже выданные монеты.
  private rowCoinAwards = new Map<number, number>();
  private toastTimer = 0;
  private hintsUsed = new Set<number>();
  // Подсветка должна переживать rebuildHand/resize, которые могут случиться
  // при возврате из rewarded-рекламы.
  private hintTileIds = new Set<number>();
  private toastHost: Container | null = null;
  private toastLabel: TextBlock | null = null;
  private flashTimer = 0;
  // Взятые из колоды: место -> id фишки. Пока фишка в руке взявшего —
  // галочка с кружочком в углу (game.gd _draw_marks, tile_view.gd badge).
  private drawMarks = new Map<number, number>();
  // Таймер бейджа «взял»: он не должен висеть до конца партии, если больше
  // никто не берёт из колоды.
  private drawBadgeTimer = 0;
  // Сколько анимаций взятия сейчас играет. Пока они идут, пересортировку
  // руки не гоняем тенями: крупная карточка в центре — главный акцент.
  private drawRevealCount = 0;
  // Кто последним брал из колоды: чип показывает «· взял» до следующего
  // взятия или новой партии (game.gd _drew_seat).
  private drewSeat = -1;
  // Диалог подтверждения (Godot: _ask_confirm — «Взять карту», «Выход в меню»).
  private confirmUi: { overlay: Container; close: () => void } | null = null;
  private confirmAction: (() => void) | null = null;
  private flightOrigins = new Map<number, TileSnapshot>();
  // Уникальный z-index для летящих призраков: при одинаковом 680 и
  // наложении Babylon выбирает порядок рисования нестабильно, и одна
  // карточка могла мигать/исчезать за другой.
  private flightZ = 680;
  private layoutAnimationId = 0;
  // Фишка текущего шага бота: её перелёт ставим первым, чтобы она начинала
  // лететь сразу, а не висела на старом месте, пока ряд уже перестроился.
  private priorityFlightId = -1;
  // Режим и мета текущей партии.
  private matchMode: MatchMode = 'classic';
  private dailyGame = false;
  // Дата ежедневного вызова, зафиксированная на старте: полночь посреди
  // партии не должна переписать награду на следующий день.
  private dailyDay = '';
  private startedAt = 0;
  private matchTimer: ReturnType<typeof setInterval> | null = null;
  private matchLeft = 0;
  private timeBonusMs = 0;
  private lastMinute = false;
  // Когда локальный отсчёт «на время» поставлен на паузу (0 — идёт).
  private clockPausedAt = 0;
  private modeFlashUntil = 0;
  private modePill: Container | null = null;
  private modeLab: TextBlock | null = null;
  private maxTurnTiles = 0;
  private usedJoker = false;
  private dailyStars = 0;
  private rewardCoins = 0;
  private rewardUnlocked: AchievementDef[] = [];
  private rewardDoubled = false;
  // Реванш в сетевой партии: голоса соперников и своя кнопка на итогах.
  private rematchVotes: number[] = [];
  private rematchNeeded = 0;
  private rematchSent = false;
  private rematchGone = false;
  private rematchBtn: Button | null = null;
  private leavingToMenu = false;

  constructor(private host: OfflineHost) {}

  get root(): Container {
    return this.boardRoot;
  }

  build(root: Container): void {
    this.cancelActiveDrag();
    this.cancelTableScroll();
    this.cancelBotTableScroll();
    this.cancelChipsScroll();
    // Старые анимации взятия живут в прежнем дереве: их очистка придёт
    // следующим кадром, но счётчик не должен блокировать новые пересборки.
    this.drawRevealCount = 0;
    this.lastChipSeat = -1;
    this.layoutAnimationId += 1;
    this.boardRoot = root;
    root.clearControls();
    // панель ожидания жила в прежнем дереве — ссылки больше не валидны
    this.waitHost = null;
    this.waitLab = null;
    const bg = new GuiImage('bg', roomTexture(viewWidth(), viewHeight()));
    bg.width = '100%';
    bg.height = '100%';
    bg.stretch = GuiImage.STRETCH_FILL;
    bg.isHitTestVisible = false;
    bg.isPointerBlocker = false;
    root.addControl(bg);

    this.popups = new Container('popups');
    this.popups.width = '100%';
    this.popups.height = '100%';
    this.popups.isHitTestVisible = false;
    root.addControl(this.popups);
    this.ctx = {
      openFor: (a, items, cur, cb, w) => popupList(this.popups, a, items, cur, cb, fs(15), w),
    };

    const col = new StackPanel('main');
    col.isVertical = true;
    col.width = '100%';
    col.height = '100%';
    col.paddingTop = px(TOP_PAD);
    root.addControl(col);

    this.buildTopbar(col);
    this.buildChipsRow(col);
    this.buildTable(col);
    this.buildHandArea(col);
    this.buildBottom(col);

    this.flightLayer = new Container('flightLayer');
    this.flightLayer.width = '100%';
    this.flightLayer.height = '100%';
    this.flightLayer.isHitTestVisible = false;
    this.flightLayer.isPointerBlocker = false;
    this.flightLayer.clipChildren = false;
    root.addControl(this.flightLayer);

    // Слой бейджей-«галочек»: поверх стола и руки, но ниже модалок —
    // как отдельный слой бейджей в оригинале (tile_view.gd _badge_host).
    // Кружок выходит за карточку и не режется ни фишкой, ни соседями.
    this.badgeLayer = new Container('badgeLayer');
    this.badgeLayer.width = '100%';
    this.badgeLayer.height = '100%';
    this.badgeLayer.isHitTestVisible = false;
    this.badgeLayer.isPointerBlocker = false;
    this.badgeLayer.clipChildren = false;
    root.addControl(this.badgeLayer);

    // Каретка вставки — прямой ребёнок корня с высоким zIndex: она должна
    // быть видна поверх призрака перетаскиваемой фишки (zIndex 600).
    this.dropCaretGlow = new Rectangle('dropCaretGlow');
    this.dropCaretGlow.width = px(14);
    this.dropCaretGlow.height = px(60);
    this.dropCaretGlow.background = 'rgba(255,213,79,0.32)';
    this.dropCaretGlow.thickness = 0;
    this.dropCaretGlow.cornerRadius = 4;
    this.dropCaretGlow.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.dropCaretGlow.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.dropCaretGlow.isHitTestVisible = false;
    this.dropCaretGlow.isPointerBlocker = false;
    this.dropCaretGlow.zIndex = 758;
    this.dropCaretGlow.isVisible = false;
    root.addControl(this.dropCaretGlow);

    this.dropCaret = new Rectangle('dropCaretGlobal');
    this.dropCaret.width = px(4);
    this.dropCaret.height = px(60);
    this.dropCaret.background = '#FFD54F';
    this.dropCaret.color = 'rgba(0,0,0,0.55)';
    this.dropCaret.thickness = 1;
    this.dropCaret.cornerRadius = 2;
    this.dropCaret.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.dropCaret.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.dropCaret.isHitTestVisible = false;
    this.dropCaret.isPointerBlocker = false;
    this.dropCaret.zIndex = 760;
    this.dropCaret.isVisible = false;
    root.addControl(this.dropCaret);

    // Стрелка над рядом: видна даже когда призрак фишки закрывает каретку.
    this.dropArrow = mkLabel('▼', {
      fontSize: fs(20), color: '#FFD54F', width: 22, height: 22,
      align: 'center', hAlign: 'center', vAlign: 'center',
    });
    this.dropArrow.outlineColor = 'rgba(0,0,0,0.7)';
    this.dropArrow.outlineWidth = 3;
    this.dropArrow.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.dropArrow.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.dropArrow.isHitTestVisible = false;
    this.dropArrow.isPointerBlocker = false;
    this.dropArrow.zIndex = 770;
    this.dropArrow.isVisible = false;
    root.addControl(this.dropArrow);

    // popups → последним ребёнком root: порядок рисования в ADT — по
    // детям контейнера, модалки обязаны лежать над столом/рукой.
    if (this.popups.parent) this.popups.parent.removeControl(this.popups);
    root.addControl(this.popups);

    if (this.running) this.refresh();
    // Пересборка (смена масштаба/языка) не должна оставлять финальный стол
    // без выхода к итогам: возвращаем плавающую кнопку «Результат».
    else if (this.state?.finished) this.showResultChip();
    // Панель ожидания/grace тоже жила в старом дереве — возвращаем её.
    if (this.onlineMode && this.lastWaitEnv) this.applyWaitState(this.lastWaitEnv);
  }

  private buildTopbar(col: StackPanel): void {
    this.topRow = new Container('topRow');
    this.topRow.width = '100%';
    this.topRow.height = px(46);
    this.topRow.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    col.addControl(this.topRow);

    this.deckBtn = mkButton(t('Колода: %d', 0), {
      height: 46, width: 108, fontSize: fs(15), theme: BUTTON_STYLE.deck,
    });
    this.deckBtn.onPointerUpObservable.clear();
    this.deckBtn.onPointerUpObservable.add(() => this.onDeckButton());
    this.deckBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.deckBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.deckBtn.left = px(SIDE_PAD);
    this.topRow.addControl(this.deckBtn);

    // таймер хода (только сетевая партия)
    this.timerLab = mkLabel('', { fontSize: fs(14), color: SKIN.gold, width: 130, height: 46, noWrap: true, vAlign: 'center' });
    this.timerLab.textWrapping = false;
    this.timerLab.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.timerLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.timerLab.left = px(SIDE_PAD + 114);
    this.topRow.addControl(this.timerLab);

    // Кнопки действий прижаты к правому краю; контейнер — обычный, поэтому
    // процентные ширины внутри StackPanel больше не нужны.
    this.actionsHost = new Container('topActionsHost');
    this.actionsHost.height = px(46);
    this.actionsHost.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.actionsHost.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    this.actionsHost.isHitTestVisible = false;
    this.actionsHost.isPointerBlocker = false;
    this.topRow.addControl(this.actionsHost);
    const actions = new StackPanel('topActions');
    actions.isVertical = false;
    actions.height = px(46);
    actions.spacing = 6;
    actions.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    actions.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.actionsHost.addControl(actions);
    this.topActions = actions;

    const mkTop = (label: string, onClick: () => void): Button => {
      // Godot (_make_top_button): минимум 60px, ширина — по фактическому
      // тексту (_top_button_need); текст не должен резаться всухую.
      const w = Math.max(60, Math.ceil(measureTextWidth(label, fs(15))) + 26);
      const b = mkButton(label, { height: 46, width: w, fontSize: fs(15), corner: 10, theme: { bg: '#26303F', hover: '#46566D', press: '#1E2733', border: '#ffffff22' } });
      b.onPointerUpObservable.clear();
      b.onPointerUpObservable.add(onClick);
      return b;
    };
    const save = mkTop(t('Сохр.'), () => this.onSaveCheckpoint());
    this.saveBtn = save;
    const restore = mkTop(t('Вернуть'), () => this.onRestoreCheckpoint());
    this.restoreBtn = restore;
    const hint = mkTop(t('Подск.'), () => this.onHint());
    this.hintBtn = hint;
    // Пометка «с рекламой» в правом верхнем углу кнопки подсказки.
    const badge = this.mkAdBadge();
    badge.isVisible = false;
    hint.addControl(badge);
    this.hintAdBadge = badge;
    const help = mkTop('?', () => this.showRulesOverlay());
    const settings = mkTop(t('Настр.'), () => this.showSettingsOverlay());
    const menu = mkTop(t('Меню'), () => {
      if (this.onlineMode) {
        // сетевая партия: подтверждение выхода из комнаты в лобби
        this.askConfirm(t('Выход в меню'), t('Выйти из партии в главное меню? Вы сможете вернуться.'), t('Выйти'), () => this.leaveToMenu());
        return;
      }
      this.askConfirm(t('Выход в меню'), t('Выйти в главное меню?'), t('Выйти'), () => {
        this.running = false;
        this.showAdThen(() => this.host.toMenu());
      });
    });
    save.name = 'topSave';
    restore.name = 'topRestore';
    hint.name = 'topHint';
    help.name = 'topHelp';
    settings.name = 'topSettings';
    menu.name = 'topMenu';
    for (const b of [save, restore, hint, help, settings, menu]) actions.addControl(b);
    this.allTopActionButtons = [save, restore, hint, help, settings, menu];

    this.syncTopBar();
  }

  // Узкий экран: три «переполняющих» действия прячем в бургер.
  private syncTopBar(): boolean {
    const vw = viewWidth();
    const actions = this.topActions;
    if (!actions) return false;
    const sep = 6;
    const widthOf = (b: Control): number => {
      const measured = b.widthInPixels / measureScale();
      const configured = Number.parseFloat(String(b.width));
      return measured || (Number.isFinite(configured) ? configured : 0) || 60;
    };
    const desiredTimerW = this.timerSample
      ? Math.ceil(measureTextWidth(this.timerSample, fs(14))) + 12
      : 0;
    const widthFor = (list: Control[], burger: boolean): number => {
      const actionWidth = list.reduce((acc, b) => acc + widthOf(b), 0)
        + Math.max(0, list.length - 1) * sep
        + (burger ? 60 + (list.length ? sep : 0) : 0);
      return actionWidth + widthOf(this.deckBtn) + 2 * sep;
    };
    const chooseActions = (timerW: number): { shown: Button[]; hasBurger: boolean } => {
      let shown = [...this.allTopActionButtons];
      let hasBurger = false;
      const fits = (): boolean => widthFor(shown, hasBurger) + timerW <= vw - SIDE_PAD * 2;
      while (shown.length > 0 && !fits()) {
        shown.pop();
        hasBurger = true;
      }
      return { shown, hasBurger };
    };
    let { shown, hasBurger } = chooseActions(desiredTimerW);
    // Сначала сохраняем таймер в верхней строке и убираем лишние действия
    // в бургер. Только если даже с одним бургером не хватает ширины —
    // переносим таймер и возвращаем максимум кнопок в строку.
    this.timerOverflowByFit = !!this.timerSample
      && widthFor(shown, hasBurger) + desiredTimerW > vw - SIDE_PAD * 2;
    if (this.timerOverflowByFit) {
      ({ shown, hasBurger } = chooseActions(0));
    }
    this.timerLab.width = px(this.timerOverflowByFit ? 0 : desiredTimerW);
    this.hiddenTopActionNames = this.allTopActionButtons
      .filter((b) => !shown.includes(b))
      .map((b) => b.name ?? '');
    let list: Control[] = shown;
    if (hasBurger) {
      const burger = mkButton('', {
        height: 46, width: 60, fontSize: fs(15), corner: 10,
        theme: { bg: '#26303F', hover: '#46566D', press: '#1E2733', border: '#ffffff22' },
      });
      // Классический бургер: три горизонтальные полоски. Рисуем их
      // прямоугольниками, чтобы значок не зависел от шрифта/глифа.
      const icon = new StackPanel('burgerIcon');
      icon.isVertical = true;
      icon.spacing = 8;
      icon.width = px(28);
      icon.height = px(25);
      icon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      icon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      icon.isPointerBlocker = false;
      icon.isHitTestVisible = false;
      for (let s = 0; s < 3; s += 1) {
        const stripe = new Rectangle(`burgerStripe${s}`);
        stripe.width = '100%';
        stripe.height = px(3);
        stripe.background = '#ffffffCC';
        stripe.thickness = 0;
        stripe.cornerRadius = 2;
        stripe.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
        stripe.isPointerBlocker = false;
        stripe.isHitTestVisible = false;
        icon.addControl(stripe);
      }
      burger.addControl(icon);
      burger.onPointerUpObservable.clear();
      burger.onPointerUpObservable.add(() => this.openBurger());
      list = [...shown, burger];
    }
    actions.clearControls();
    for (const c of list) actions.addControl(c);
    const totalW = list.reduce((acc, b) => acc + widthOf(b), 0) + Math.max(0, list.length - 1) * sep;
    actions.width = px(totalW);
    this.actionsHost.width = px(totalW);
    this.timerLab.left = px(SIDE_PAD + widthOf(this.deckBtn) + 6);
    return this.resizeTimerLayout();
  }

  private resetDrawMark(): void {
    if (this.drawBadgeTimer) {
      window.clearTimeout(this.drawBadgeTimer);
      this.drawBadgeTimer = 0;
    }
    this.drawMarks.clear();
    this.drewSeat = -1;
  }

  private clearDraftPresentation(): void {
    if (this.draftExpireTimer) window.clearTimeout(this.draftExpireTimer);
    this.draftExpireTimer = 0;
    this.draftNewIds.clear();
    this.draftFrom = -1;
    this.lastDraftPayload = '';
    // Ход сменился — отложенный черновик уже неактуален.
    this.pendingDraft = null;
    this.presentQueue = this.presentQueue.filter((segment) => segment.kind !== 'draft');
    this.cancelTableScroll();
  }

  // Запомнить взятие (game.gd _note_draw): чип «· взял» у любого места,
  // галочка — на фишке в руке, пока она там. Взятие всегда показываем
  // крупной фишкой в центре стола: у кнопки колоды в углу анимацию легко
  // пропустить.
  private noteDraw(seat: number, tileId: number | null): void {
    if (tileId !== null && tileId > 0) this.drawMarks.set(seat, tileId);
    this.showDrawBadge(seat);
    if (!this.state) return;
    const seatIsBot = this.state.players[seat]?.is_bot === true;
    // Рука, которая сейчас показана внизу (в соло — рука человека, в сети —
    // наша, в hot-seat — текущего игрока). В неё и «прилетает» фишка.
    const toHand = !seatIsBot && seat === this.shownHandSeat();
    // Чужие руки в сети не раскрываем: соперники берут рубашкой вверх.
    const faceUp = !this.onlineMode && !seatIsBot;
    const face = tileId !== null && tileId > 0
      ? (this.state.hand().find((tile) => tile.id === tileId) ?? tileById(tileId) ?? null)
      : null;
    if (toHand) {
      // Крупная карточка сама летит в руку и растворяется на месте фишки:
      // так нет ни дырки в лотке, ни второй летящей копии.
      const drawnId = face?.id ?? -1;
      this.playDrawReveal(seat, face, !!face, () => this.handRevealTarget(drawnId));
    } else {
      const ts = tileSize();
      const target = this.chipSpawnRect(seat, ts);
      this.playDrawReveal(
        seat,
        faceUp ? face : null,
        faceUp,
        target.y >= 0
          ? () => ({ cx: target.x + ts.x / 2, cy: target.y + ts.y / 2, w: ts.x * 0.55, h: ts.y * 0.55 })
          : () => null,
      );
      this.pulseDeck();
    }
  }

  // Куда «приземлится» крупная карточка взятия: центр фишки в руке.
  private handRevealTarget(tileId: number): { cx: number; cy: number; w: number; h: number } | null {
    if (tileId < 0) return null;
    const fig = this.handFigs.find((f) => f.face.id === tileId);
    if (!fig) return null;
    const r = rectOf(fig.root);
    if (r.w <= 1 || r.h <= 1) return null;
    return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, w: r.w, h: r.h };
  }

  // Чья рука показана внизу — та же логика, что в rebuildHand.
  private shownHandSeat(): number {
    if (!this.state) return -1;
    if (this.onlineMode) return this.state.local_seat;
    const humanSolo = this.localStatsEligible && this.localStatsHumanSeat >= 0;
    return humanSolo ? this.localStatsHumanSeat : this.state.current;
  }

  // Центр стола — старт анимации взятия. Если стол ещё не измерен,
  // берём центр экрана.
  private drawCenterRect(ts: { x: number; y: number }): { x: number; y: number; w: number; h: number } {
    const view = rectOf(this.rowsScroll);
    const cx = view.w > 1 ? view.x + view.w / 2 : viewWidth() / 2;
    const cy = view.h > 1 ? view.y + view.h / 2 : viewHeight() / 2;
    return { x: cx - ts.x / 2, y: cy - ts.y / 2, w: ts.x, h: ts.y };
  }

  // Крупная карточка в центре: вспышка, ореол, подпись «берёт фишку»,
  // затем полёт к чипу соперника или к фишке в руке. Цель вычисляется в
  // момент старта полёта: рука к этому времени уже разложена.
  private playDrawReveal(
    seat: number,
    face: TileFace | null,
    faceUp: boolean,
    target: () => { cx: number; cy: number; w: number; h: number } | null,
  ): void {
    if (!this.running || !this.flightLayer) return;
    this.drawRevealCount += 1;
    const ts = tileSize();
    const big = { x: Math.round(ts.x * 1.55), y: Math.round(ts.y * 1.55) };
    const center = this.drawCenterRect(big);
    const fig = new TileFigure(
      face ?? { id: 0, color: 0, value: 0, is_joker: false },
      !faceUp,
      {},
      big,
    );
    const card = fig.root;
    card.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    card.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    card.left = px(center.x);
    card.top = px(center.y);
    card.zIndex = 3000;
    card.isPointerBlocker = false;
    card.scaleX = 0.45;
    card.scaleY = 0.45;
    card.alpha = 0;
    this.flightLayer.addControl(card);

    const glowSize = Math.round(big.x * 1.8);
    const glow = new Ellipse('drawGlow');
    glow.width = px(glowSize);
    glow.height = px(glowSize);
    glow.thickness = 4;
    glow.color = '#FFD54F';
    glow.background = 'rgba(255,213,79,0.10)';
    glow.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    glow.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    glow.left = px(center.x + big.x / 2 - glowSize / 2);
    glow.top = px(center.y + big.y / 2 - glowSize / 2);
    glow.zIndex = 2999;
    glow.isPointerBlocker = false;
    glow.alpha = 0;
    this.flightLayer.addControl(glow);

    const isLocal = seat === this.shownHandSeat();
    const name = this.state ? this.state.playerName(seat) : '';
    // «Вы берёт» — неграмотно; для своего места отдельная форма.
    const text = isLocal || name === t('Вы')
      ? t('Вы берёте фишку')
      : t('%s берёт фишку', name);
    const labelFont = fs(15);
    const labelW = Math.min(viewWidth() - 24, 320);
    const labelH = Math.ceil(labelFont * 1.5);
    const label = mkLabel(text, {
      color: '#FFE9B0', fontSize: labelFont, width: labelW, height: labelH,
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    label.outlineColor = 'rgba(24,16,4,0.85)';
    label.outlineWidth = 3;
    label.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    label.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    label.left = px(center.x + big.x / 2 - labelW / 2);
    label.top = px(center.y + big.y + 6);
    label.zIndex = 3001;
    label.alpha = 0;
    label.isHitTestVisible = false;
    label.isPointerBlocker = false;
    this.flightLayer.addControl(label);

    const POP = 220;
    // Дольше держим фишку в центре: за это время успеваешь прочитать,
    // кто именно взял из колоды.
    const HOLD = 650;
    const FLY = 480;
    const start = performance.now();
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      this.drawRevealCount = Math.max(0, this.drawRevealCount - 1);
      for (const c of [card, glow, label]) {
        if (c.parent) c.parent.removeControl(c);
      }
    };
    let targetRect: { cx: number; cy: number; w: number; h: number } | null = null;
    let targetResolved = false;
    let flyMs = 300;
    const tick = (now: number): void => {
      if (!this.running || card.parent !== this.flightLayer) {
        cleanup();
        return;
      }
      const t = now - start;
      let scale = 1.12;
      let alpha = 1;
      let cx = center.x;
      let cy = center.y;
      if (t < POP) {
        const k = Math.max(0, t / POP);
        const e = 1 - (1 - k) ** 3;
        scale = 0.45 + 0.75 * e;
        alpha = e;
      } else if (t < POP + HOLD) {
        scale = 1.2 - 0.08 * ((t - POP) / HOLD);
      } else {
        if (!targetResolved) {
          targetRect = target();
          targetResolved = true;
          flyMs = targetRect ? FLY : 300;
        }
        const k = Math.min(1, (t - POP - HOLD) / flyMs);
        if (targetRect) {
          const e = 1 - (1 - k) ** 2;
          const endScale = Math.max(0.25, targetRect.w / big.x);
          cx = center.x + (targetRect.cx - big.x / 2 - center.x) * e;
          cy = center.y + (targetRect.cy - big.y / 2 - center.y) * e;
          scale = 1.12 + (endScale - 1.12) * e;
          alpha = 1 - k;
        } else {
          scale = 1.12 - 0.16 * k;
          alpha = 1 - k;
        }
      }
      card.left = px(cx);
      card.top = px(cy);
      card.scaleX = scale;
      card.scaleY = scale;
      card.alpha = alpha;
      const gs = glowSize * (0.65 + 0.45 * Math.min(1, t / (POP + HOLD)));
      glow.width = px(gs);
      glow.height = px(gs);
      glow.left = px(cx + big.x / 2 - gs / 2);
      glow.top = px(cy + big.y / 2 - gs / 2);
      glow.alpha = Math.max(0, 0.55 * (1 - Math.max(0, t - POP - HOLD) / flyMs));
      label.left = px(cx + big.x / 2 - labelW / 2);
      label.top = px(cy + big.y + 6);
      const labelIn = Math.min(1, t / POP);
      // Подпись не летит до самого лотка: гаснет в первые ~0,2 с полёта,
      // чтобы не наезжать на нижние кнопки.
      const labelOut = Math.max(0, 1 - Math.max(0, t - POP - HOLD) / 220);
      label.alpha = labelIn * labelOut;
      if (t < POP + HOLD + flyMs) window.requestAnimationFrame(tick);
      else cleanup();
    };
    window.requestAnimationFrame(tick);
  }

  // Бейдж «+1» у чипа держим 8 секунд: этого хватает, чтобы заметить
  // взятие, и он не остаётся навсегда, если больше никто не берёт.
  private showDrawBadge(seat: number): void {
    this.drewSeat = seat;
    if (this.drawBadgeTimer) window.clearTimeout(this.drawBadgeTimer);
    this.drawBadgeTimer = window.setTimeout(() => {
      this.drawBadgeTimer = 0;
      if (this.drewSeat !== seat) return;
      this.drewSeat = -1;
      if (this.running) this.rebuildChips();
    }, 8000);
  }

  // Короткий импульс колоды: взятие видно даже если смотреть на руку, а не
  // на чипы игроков.
  private pulseDeck(): void {
    if (!this.deckBtn || !this.running) return;
    const start = performance.now();
    const tick = (now: number): void => {
      const k = Math.min(1, (now - start) / 380);
      const s = 1 + Math.sin(k * Math.PI) * 0.09;
      this.deckBtn.scaleX = s;
      this.deckBtn.scaleY = s;
      if (k < 1) window.requestAnimationFrame(tick);
      else {
        this.deckBtn.scaleX = 1;
        this.deckBtn.scaleY = 1;
      }
    };
    window.requestAnimationFrame(tick);
  }

  // Взятие соперником: крупная рубашка появляется в центре стола и летит
  // к его чипу. Это единственный видимый след взятия у чужих игроков,
  // поэтому старт из центра важнее траектории от кнопки колоды.
  private flyDrawnToSeat(seat: number): void {
    if (!this.state) return;
    const ts = tileSize();
    const target = this.chipSpawnRect(seat, ts);
    if (target.y < 0) return;
    this.playDrawReveal(seat, null, false, () => ({
      cx: target.x + ts.x / 2,
      cy: target.y + ts.y / 2,
      w: ts.x * 0.55,
      h: ts.y * 0.55,
    }));
  }

  // Место взяло из колоды: рука выросла на одну при том же столе и без
  // выкладки (game.gd _seat_drew, 1766-1785).
  private seatDrew(prev: GameState, view: GameView, seat: number): boolean {
    if (seat < 0 || seat >= prev.playerCount()) return false;
    if ((view.lastTurn ?? []).length > 0) return false;
    const hc = view.players[seat]?.handCount ?? -1;
    if (prev.handSize(seat) + 1 !== hc) return false;
    const a = prev.table.map((r) => r.tiles.map((t) => t.id));
    const b = view.table.map((r) => r.tileIds);
    return JSON.stringify(a) === JSON.stringify(b);
  }

  private turnTitleText(): string {
    if (!this.state) return '';
    const nm = this.state.playerName(this.state.current);
    return this.currentPlayerIsBot() ? t('Ход: %s (бот)', nm) : t('Ход: %s', nm);
  }

  // Титр хода: большой текст по центру, появление — плавное, как в
  // Godot (_flash_turn_title): 0.3с проявление, 0.7с пауза, 0.35с уход.
  private flashTurnTitle(text: string): void {
    if (this.flashTimer) window.clearTimeout(this.flashTimer);
    // Убираем только прежний титр и пас-оверлей. Бургер с кнопками и
    // другие модалки не трогаем: меню должно переживать смену хода.
    for (const c of [...this.popups.children]) {
      if (c.name === 'flash' || c.name === 'pass') this.popups.removeControl(c);
    }
    const overlay = new Container('flash');
    overlay.width = '100%';
    overlay.height = '100%';
    overlay.zIndex = 640;
    overlay.isPointerBlocker = false;
    const dim = new Rectangle('flashDim');
    dim.background = '#0D1017';
    dim.thickness = 0;
    dim.width = '100%';
    dim.height = '100%';
    dim.isPointerBlocker = true;
    overlay.addControl(dim);
    const titleWidth = Math.max(180, viewWidth() - 48);
    let titleSize = fs(56);
    const minSize = 18;
    const maxTitleHeight = Math.max(72, Math.floor(viewHeight() * 0.46));
    let wrappedTitle = text;
    let titleHeight = 0;
    // Сохраняем крупный титр, пока он укладывается в ширину/высоту. Для
    // длинного имени переносим слова и лишь затем уменьшаем шрифт — никакой
    // части «Ход» или суффикса «(бот)» не обрезаем.
    while (true) {
      wrappedTitle = wrapTextToWidth(text, titleWidth, titleSize);
      titleHeight = estimateWrappedTextHeight(wrappedTitle, titleWidth, titleSize);
      if (titleHeight <= maxTitleHeight || titleSize <= minSize) break;
      titleSize = Math.max(minSize, titleSize - 2);
    }
    const lab = mkLabel(wrappedTitle, {
      fontSize: titleSize,
      color: SKIN.gold,
      width: titleWidth,
      height: titleHeight,
    });
    overlay.addControl(lab);
    this.popups.addControl(overlay);
    overlay.alpha = 0;
    const t0 = Date.now();
    const tick = (): void => {
      const el = Date.now() - t0;
      if (el < 300) overlay.alpha = el / 300;
      else if (el < 1000) overlay.alpha = 1;
      else if (el < 1350) overlay.alpha = 1 - (el - 1000) / 350;
      else {
        if (overlay.parent) this.popups.removeControl(overlay);
        this.flashTimer = 0;
        // титр стирал попапы, включая панель ожидания — вернуть её
        if (this.lastWaitEnv) this.applyWaitState(this.lastWaitEnv);
        return;
      }
      this.flashTimer = window.setTimeout(tick, 32);
    };
    tick();
  }

  private buildChipsRow(col: StackPanel): void {
    const scroll = new ScrollViewer('chipsScroll');
    this.chipsScroll = scroll;
    scroll.thickness = 0;
    scroll.width = '100%';
    scroll.height = px(50);
    scroll.paddingLeft = px(SIDE_PAD);
    scroll.paddingRight = px(SIDE_PAD);
    // Полоса прокрутки чипов не нужна: на телефоне она рисовала светлую
    // линию на всю ширину над столом. Свайп работает и без неё.
    scroll.barSize = 0;
    col.addControl(scroll);
    enableSmoothScroll(scroll, 'horizontal');
    this.timerOverflowRow = new Container('timerOverflowRow');
    this.timerOverflowRow.width = '100%';
    this.timerOverflowRow.height = px(0);
    this.timerOverflowRow.isVisible = false;
    this.timerOverflowRow.isHitTestVisible = false;
    this.timerOverflowLab = mkLabel('', {
      fontSize: fs(14), color: SKIN.gold, width: Math.max(120, viewWidth() - 24),
      height: 0, noWrap: true, hAlign: 'center', align: 'center', vAlign: 'center',
    });
    this.timerOverflowLab.isHitTestVisible = false;
    this.timerOverflowRow.addControl(this.timerOverflowLab);
    col.addControl(this.timerOverflowRow);
    const box = new StackPanel('chips');
    box.isVertical = false;
    box.spacing = 6;
    box.adaptWidthToChildren = true;
    box.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    scroll.addControl(box);
    this.chipsRow = box;
  }

  // Фиксированная вертикаль: верхний отступ колонки, верхняя панель,
  // ряд игроков и нижние кнопки.
  private fixedVSpace(): number {
    return TOP_PAD + 46 + 50 + 50 + this.timerOverflowHeight + 58;
  }

  // Минимальная высота стола: на очень низких окнах стол ужимается,
  // чтобы рука и нижние кнопки остались на экране, а не уехали за край.
  private static readonly MIN_TABLE_H = 100;

  // Стол — весь остаток экрана, поэтому низ прижат к нижнему краю. Рука
  // считается в худшем случае (14 фишек, уменьшенный размер), чтобы стол
  // никогда не забирал себе её место.
  private tableHeightPx(): number {
    const vh = viewHeight();
    const hs = this.handTileSize();
    return Math.max(OfflineGame.MIN_TABLE_H, Math.floor(vh - this.fixedVSpace() - (hs.y + 26)));
  }

  private buildTable(col: StackPanel): void {
    const vw = viewWidth();
    const tableW = Math.max(200, vw - SIDE_PAD * 2);
    const matH = this.tableHeightPx();
    this.tableBox = new Container('tableBox');
    this.tableBox.width = px(tableW);
    this.tableBox.height = px(matH);
    this.tableBox.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    this.tableBox.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.tableBox.clipChildren = false;
    col.addControl(this.tableBox);

    this.tableMat = new GuiImage('tableMat', tableMatTexture(tableTheme(), tableW, matH, TABLE_INSET));
    this.tableMat.width = '100%';
    this.tableMat.height = '100%';
    this.tableMat.stretch = GuiImage.STRETCH_FILL;
    this.tableMat.isHitTestVisible = false;
    this.tableMat.isPointerBlocker = false;
    this.tableBox.addControl(this.tableMat);

    this.rowsScroll = new ScrollViewer('tableScroll');
    this.rowsScroll.thickness = 0;
    this.rowsScroll.width = px(Math.max(160, tableW - TABLE_INSET * 2));
    this.rowsScroll.height = px(Math.max(48, matH - TABLE_INSET * 2));
    this.rowsScroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    this.rowsScroll.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    // Оставляем тонкий индикатор вертикальной прокрутки.
    this.rowsScroll.barSize = 4;
    // Горизонтального скролла у стола быть не должно: он сдвигал бы ряды
    // вправо и обрезал их. Прячем полосу и запрещаем её появление.
    (this.rowsScroll as unknown as { _horizontalBar: Control })._horizontalBar.isVisible = false;
    (this.rowsScroll as unknown as { _forceHorizontalBar: boolean })._forceHorizontalBar = false;
    this.tableBox.addControl(this.rowsScroll);
    enableSmoothScroll(this.rowsScroll, 'vertical', { tileDragAllowed: () => this.canInteract() });
    // Любое изменение полосы может привести к пересчёту позиции окна. Если
    // размеры в этот момент не готовы, Babylon запишет NaN — чиним сразу.
    this.rowsScroll.verticalBar.onValueChangedObservable.add(() => this.repairTableScrollWindow());
    const innerHolder = new Container('innerHolder');
    innerHolder.width = '100%';
    innerHolder.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    // Контент стола всегда прижат к верхнему краю: ScrollViewer иначе
    // центрирует короткое содержимое, и первый ряд заезжает на раму.
    innerHolder.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    // бейджи-«галочки» выходят за карточку — не режем их рядами
    innerHolder.clipChildren = false;
    this.rowsScroll.addControl(innerHolder);
    this.rowsInner = innerHolder;

    // Плашка режима/таймера поверх сукна (не участвует в раскладке).
    this.modePill = new Container('modePill');
    this.modePill.width = px(174);
    this.modePill.height = px(30);
    this.modePill.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    this.modePill.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.modePill.left = px(-10);
    this.modePill.top = px(16);
    this.modePill.zIndex = 30;
    this.modePill.isVisible = false;
    this.modePill.isHitTestVisible = false;
    this.modePill.isPointerBlocker = false;
    const pillBg = softPanel({ bg: '#00000066', border: '#FFD54F88', thickness: 1, corner: 15 });
    pillBg.root.width = '100%';
    pillBg.root.height = '100%';
    this.modePill.addControl(pillBg.root);
    this.modeLab = mkLabel('', {
      fontSize: fsCapped(13, 1), color: '#FFE6A0', width: 164, height: 30,
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    this.modePill.addControl(this.modeLab);
    this.tableBox.addControl(this.modePill);
  }

  // Внутренняя ширина стола, доступная рядам (без деревянной рамы).
  private tableContentW(): number {
    const vw = viewWidth();
    const tableW = Math.max(200, vw - SIDE_PAD * 2);
    return Math.max(160, tableW - TABLE_INSET * 2 - 8);
  }

  // Ширина области руки (внутри зелёной панели).
  private handAvailW(): number {
    const panelW = Math.max(180, viewWidth() - SIDE_PAD * 2);
    return Math.max(120, panelW - 16);
  }

  // Эффективный размер фишки в руке. На маленьких экранах с крупными
  // карточками 14 фишек даже с переносом строк не помещаются — уменьшаем
  // их так, чтобы вся рука влезала на экран целиком.
  private handTileSize(): { x: number; y: number } {
    const ts = tileSize();
    const availW = this.handAvailW();
    // Сохраняем минимум высоты стола, кнопки и отступы. Уменьшение
    // пересчитывает число карточек в ряду — важно: при крупном размере
    // достаточно уменьшить ширину, чтобы 14 фишек уместились в 2–3 ряда.
    const maxHandH = Math.min(
      Math.max(1, viewHeight() - this.fixedVSpace() - OfflineGame.MIN_TABLE_H - 26),
      // На телефоне рука не должна занимать пол-экрана: три ряда максимум.
      Math.max(170, Math.round(viewHeight() * 0.34)),
    );
    const layoutAt = (scale: number): { size: { x: number; y: number }; height: number } => {
      const size = {
        x: Math.max(18, Math.round(ts.x * scale)),
        y: Math.max(22, Math.round(ts.y * scale)),
      };
      const gap = flowGap(size);
      const perRow = Math.max(1, Math.floor((availW + gap) / (size.x + gap)));
      const rows = Math.ceil(14 / perRow);
      return { size, height: rows * (size.y + gap) - gap };
    };
    const full = layoutAt(1);
    if (full.height <= maxHandH) return ts;
    let low = 0.05;
    let high = 1;
    for (let i = 0; i < 16; i += 1) {
      const mid = (low + high) / 2;
      if (layoutAt(mid).height <= maxHandH) low = mid;
      else high = mid;
    }
    return layoutAt(low).size;
  }

  private buildHandArea(col: StackPanel): void {
    const ts = this.handTileSize();
    const barW = Math.max(180, viewWidth() - SIDE_PAD * 2);
    this.handToolbar = new Container('handToolbar');
    this.handToolbar.width = px(barW);
    this.handToolbar.height = px(50);
    this.handToolbar.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    col.addControl(this.handToolbar);

    const left = new StackPanel('handSort');
    left.isVertical = false;
    left.spacing = 6;
    left.height = px(34);
    left.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    left.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.handToolbar.addControl(left);
    const mkSort = (label: string, onClick: () => void): Button => {
      // Кнопки панели руки не растут бесконечно: на 320 px крупный шрифт
      // заставлял «+ Ряд» наезжать на «По числу».
      const font = fsCapped(13, 1);
      const b = mkButton(label, {
        height: 34, width: Math.max(72, Math.ceil(measureTextWidth(label, font)) + 24),
        fontSize: font, corner: 9,
        theme: { bg: '#26303FCC', hover: '#46566D', press: '#1E2733', border: '#ffffff22' },
      });
      b.onPointerUpObservable.clear();
      b.onPointerUpObservable.add(onClick);
      return b;
    };
    this.sortColorBtn = mkSort(t('По цвету'), () => this.setHandSort('color'));
    this.sortValueBtn = mkSort(t('По числу'), () => this.setHandSort('value'));
    left.addControl(this.sortColorBtn);
    left.addControl(this.sortValueBtn);

    const newRowFont = fsCapped(13, 1);
    this.newRowBtn = mkButton(t('+ Ряд'), {
      height: 34, width: Math.max(76, Math.ceil(measureTextWidth(t('+ Ряд'), newRowFont)) + 24),
      fontSize: newRowFont, corner: 9,
      theme: { bg: '#2E7D32', hover: '#388E3C', press: '#1B5E20', border: '#ffffff33' },
    });
    this.newRowBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    this.newRowBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.newRowBtn.onPointerUpObservable.clear();
    this.newRowBtn.onPointerUpObservable.add(() => this.onNewRow());
    this.handToolbar.addControl(this.newRowBtn);
    this.updateHandToolbar();

    this.handPanel = new Container('handPanel');
    this.handPanel.width = px(Math.max(180, viewWidth() - SIDE_PAD * 2));
    this.handPanel.height = px(ts.y + 26);
    this.handPanel.clipChildren = false;
    this.handPanel.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    col.addControl(this.handPanel);
    // Деревянный лоток без тёмно-зелёной выемки: фишки стоят прямо на доске.
    this.handWood = new GuiImage(
      'handWood',
      woodTexture(tableTheme(), Math.max(180, viewWidth() - SIDE_PAD * 2), ts.y + 26, false, 14),
    );
    this.handWood.width = '100%';
    this.handWood.height = '100%';
    this.handWood.stretch = GuiImage.STRETCH_FILL;
    this.handWood.isHitTestVisible = false;
    this.handWood.isPointerBlocker = false;
    this.handPanel.addControl(this.handWood);
    // Рука без скролла: фишки переносятся на следующие ряды (layoutFlow),
    // высота панели растёт под фактическое число рядов.
    this.handHost = new Container('handHost');
    this.handHost.width = px(this.handAvailW());
    this.handHost.height = px(ts.y);
    this.handHost.clipChildren = false;
    this.handHost.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    this.handPanel.addControl(this.handHost);
  }

  // Доска руки меняет размер вместе с числом рядов/шириной экрана.
  private updateHandRack(): void {
    if (!this.handWood) return;
    const w = this.handPanel.widthInPixels;
    const h = this.handPanel.heightInPixels;
    if (w <= 0 || h <= 0) return;
    this.handWood.source = woodTexture(tableTheme(), w, h, false, 14);
  }

  private bottomButtonWidth(): number {
    // 10px отступы контейнера + 10px зазор между кнопками.
    return Math.max(80, Math.floor((viewWidth() - 20 - 10) / 2));
  }

  private buildBottom(col: StackPanel): void {
    const bottom = new StackPanel('bottom');
    bottom.isVertical = false;
    bottom.width = '100%';
    // 6px сверху + 52px кнопка: внизу под кнопками зазора нет
    bottom.height = px(58);
    bottom.spacing = 10;
    bottom.verticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
    bottom.paddingLeft = px(10);
    bottom.paddingRight = px(10);
    bottom.paddingTop = px(6);
    col.addControl(bottom);
    const bw = this.bottomButtonWidth();
    this.undoBtn = mkButton(t('Отменить ход'), { height: 52, fontSize: fs(16), width: bw, theme: BUTTON_STYLE.deck });
    this.undoBtn.onPointerUpObservable.clear();
    this.undoBtn.onPointerUpObservable.add(() => this.onUndo());
    bottom.addControl(this.undoBtn);
    this.bottomBtn = mkButton(t('Взять'), { height: 52, fontSize: fs(16), width: bw, theme: BUTTON_STYLE.green });
    this.bottomBtn.onPointerUpObservable.clear();
    this.bottomBtn.onPointerUpObservable.add(() => this.onMainButton());
    bottom.addControl(this.bottomBtn);
    // Всплывающее предупреждение — крупная панель сверху по центру
    // (Godot *toast*); убирается кликом по ней.
    const toastHost = new Container('toast');
    toastHost.width = px(Math.min(viewWidth() - 40, 480));
    toastHost.height = px(52);
    toastHost.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    toastHost.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    toastHost.top = px(96);
    toastHost.zIndex = 620;
    toastHost.isPointerBlocker = true;
    toastHost.isVisible = false;
    const fill = new Rectangle('toastFill');
    fill.background = '#26201A';
    fill.alpha = 0.96;
    fill.cornerRadius = 12;
    fill.color = '#FFD54F88';
    fill.thickness = 2;
    fill.width = '100%';
    fill.height = '100%';
    toastHost.addControl(fill);
    this.toastLabel = mkLabel('', { fontSize: fs(18), color: '#FFE0B2', noWrap: false });
    toastHost.addControl(this.toastLabel);
    // тап по тосту — убрать
    toastHost.onPointerUpObservable.add(() => {
      if (this.toastTimer) window.clearTimeout(this.toastTimer);
      this.toastTimer = 0;
      if (this.toastHost) this.toastHost.isVisible = false;
    });
    this.boardRoot.addControl(toastHost);
    this.toastHost = toastHost;
  }

  startGame(state: GameState, opts: { daily?: boolean; dailyDay?: string } = {}): void {
    this.state = state;
    this.running = true;
    this.matchMode = state.mode;
    this.dailyGame = opts.daily === true || state.mode === 'daily';
    // В обычных партиях дата не нужна; в ежедневной — это день старта.
    this.dailyDay = this.dailyGame ? (opts.dailyDay || dayKey()) : '';
    this.startedAt = Date.now();
    this.clockPausedAt = 0;
    this.sending = false;
    this.maxTurnTiles = 0;
    this.usedJoker = false;
    this.rewardCoins = 0;
    this.rewardUnlocked = [];
    this.rewardDoubled = false;
    // Новая партия (в том числе реванш) — старые голоса и кнопка не нужны.
    this.rematchVotes = [];
    this.rematchNeeded = 0;
    this.rematchSent = false;
    this.rematchGone = false;
    this.rematchBtn = null;
    this.leavingToMenu = false;
    this.timeBonusMs = 0;
    this.lastMinute = false;
    this.modeFlashUntil = 0;
    this.dailyStars = 0;
    state.scoreMultiplier = 1;
    this.stopMatchTimer();
    if (state.mode === 'timed') {
      this.matchLeft = OfflineGame.TIMED_SECONDS;
      this.startMatchTimer();
    }
    this.platformScoreReported = false;
    this.cancelBotTableScroll();
    this.clearDraftPresentation();
    this.hintsUsed.clear();
    this.hintTileIds.clear();
    this.initLocalStats();
    this.resetDrawMark();
    this.startHandBob();
    // новый матч: очередь показа и её метки — с чистого листа
    this.presentGen += 1;
    this.presentQueue = [];
    this.presentBusy = false;
    this.flightActive = false;
    this.refreshPending = false;
    this.titlePendingSeat = -1;
    this.pendingSteps = [];
    this.shownSeat = -1;
    this.titleShownFor = -1;
    this.lastWaitEnv = null;
    this.build(this.boardRoot ?? this.host.screenRoot());
    this.updateModePill();
    this.refresh();
    this.checkPassOrBot(true);
    if (state.mode === 'puzzle') {
      // Без подсказки кажется, что фишки просто «не влезают».
      window.setTimeout(() => {
        if (this.running && this.matchMode === 'puzzle') {
          this.toast(t('Ряды перемешаны: разберите их на серии и наборы'));
        }
      }, 700);
    }
    // Партия началась (локальная и сетевая через applyOnlineView) —
    // разметка геймплея для площадок.
    platform.gameplayStart();
  }

  private static readonly TIMED_SECONDS = 300;

  private startMatchTimer(): void {
    this.stopMatchTimer();
    this.matchTimer = setInterval(() => this.tickMatchTimer(), 500);
  }

  private stopMatchTimer(): void {
    if (this.matchTimer) {
      clearInterval(this.matchTimer);
      this.matchTimer = null;
    }
  }

  /**
   * Остановить локальные часы режима «на время» (свёрнутая вкладка, реклама).
   * Сетевую партию не трогаем: её таймер идёт на сервере.
   */
  pauseClock(): void {
    if (!this.running || !this.state || this.state.finished || this.onlineMode
      || this.matchMode !== 'timed' || this.clockPausedAt !== 0) return;
    this.clockPausedAt = Date.now();
    this.stopMatchTimer();
  }

  /** Вернуться к игре: сдвигаем старт на длительность паузы, часы идут дальше. */
  resumeClock(): void {
    if (this.clockPausedAt === 0) return;
    const pausedMs = Math.max(0, Date.now() - this.clockPausedAt);
    this.clockPausedAt = 0;
    if (!this.running || !this.state || this.state.finished || this.onlineMode
      || this.matchMode !== 'timed') return;
    this.startedAt += pausedMs;
    this.startMatchTimer();
    this.tickMatchTimer();
  }

  private tickMatchTimer(): void {
    if (!this.running || !this.state || this.state.finished) {
      this.stopMatchTimer();
      return;
    }
    if (this.clockPausedAt !== 0) return;
    const total = OfflineGame.TIMED_SECONDS + Math.floor(this.timeBonusMs / 1000);
    this.matchLeft = Math.max(0, total - Math.floor((Date.now() - this.startedAt) / 1000));
    // Бонус за ход может вернуть время выше минуты: множитель снова x1.
    this.lastMinute = this.matchLeft <= 60;
    this.state.scoreMultiplier = this.lastMinute ? 2 : 1;
    this.updateModePill();
    if (this.matchLeft <= 0) {
      this.stopMatchTimer();
      // Время вышло посреди хода: незавершённый ход (выложенные и
      // переставленные фишки) откатываем — итоговый стол должен показывать
      // завершённые ходы, а не обрывок.
      if (this.state.turn_dirty) this.state.restoreTurnSnapshot();
      this.state.finishByTime();
      this.recordResult();
      this.showWin();
    }
  }

  /** Бонус времени за результативный ход (и отдельно за крупный ход). */
  private addTimedBonus(seconds: number): void {
    if (!this.running || this.matchMode !== 'timed' || seconds <= 0) return;
    this.timeBonusMs += seconds * 1000;
    this.modeFlashUntil = performance.now() + 1200;
    const total = OfflineGame.TIMED_SECONDS + Math.floor(this.timeBonusMs / 1000);
    this.matchLeft = Math.max(0, total - Math.floor((Date.now() - this.startedAt) / 1000));
    this.updateModePill();
  }

  private updateModePill(): void {
    if (!this.modePill || !this.modeLab) return;
    let color = '#FFFFFF';
    if (this.matchMode === 'timed') {
      const m = Math.floor(this.matchLeft / 60);
      const sec = this.matchLeft % 60;
      const x2 = this.state?.scoreMultiplier === 2 || this.lastMinute;
      this.modeLab.text = t('Время %d:%s', m, sec < 10 ? `0${sec}` : String(sec)) + (x2 ? ' · x2' : '');
      this.modePill.isVisible = true;
      if (x2) color = SKIN.gold;
    } else if (this.matchMode === 'quick') {
      // В hot-seat у каждого свой счётчик серии: показываем множитель того,
      // кто ходит сейчас, а не всегда первого места.
      const seat = this.localStatsHumanSeat >= 0
        ? this.localStatsHumanSeat
        : (this.state?.handSeat() ?? 0);
      const mult = this.state?.comboMultiplier(seat) ?? 1;
      const label = mult > 1 ? ` · x${mult % 1 === 0 ? mult : mult.toFixed(1)}` : '';
      this.modeLab.text = t('До %d очков', this.state?.target ?? 100) + label;
      this.modePill.isVisible = true;
      if (mult > 1) color = SKIN.gold;
    } else if (this.matchMode === 'puzzle') {
      this.modeLab.text = t('Соло-раскладка');
      this.modePill.isVisible = true;
    } else if (this.dailyGame) {
      const mod = dailyModifierById(this.state?.dailyModifier ?? '');
      this.modeLab.text = t('День: %s', t(mod.short));
      this.modePill.isVisible = true;
    } else {
      this.modePill.isVisible = false;
    }
    if (this.matchMode === 'timed' && performance.now() < this.modeFlashUntil) color = '#7CFF9A';
    this.modeLab.color = color;
    if (this.modePill.isVisible) {
      // Плашка растягивается под текст: при крупном шрифте фиксированная
      // ширина обрезала начало подписи.
      const width = Math.min(
        Math.max(140, viewWidth() - 40),
        Math.ceil(measureTextWidth(this.modeLab.text, this.modeLab.fontSizeInPixels / measureScale())) + 26,
      );
      this.modePill.width = px(width);
      this.modeLab.width = px(width - 8);
    }
  }

  // Локальная статистика ведётся только для «один человек против ботов».
  // Если людей за одним устройством двое и больше — это hot-seat, его не
  // считаем ни в партиях, ни в победах/поражениях. Сетевые партии сюда
  // тоже не попадают: их считает сервер.
  private initLocalStats(): void {
    this.localStatsEligible = false;
    this.localStatsHumanSeat = -1;
    this.localStatsResultDone = false;
    if (this.onlineMode || !this.state) return;
    const humans: number[] = [];
    this.state.players.forEach((p, i) => {
      if (!p.is_bot) humans.push(i);
    });
    if (humans.length !== 1) return;
    this.localStatsEligible = true;
    this.localStatsHumanSeat = humans[0];
    recordLocalGameStarted();
  }

  // ===== сетевая партия =====

  // GAME_STATE/DRAFT приходят из wireApi; все локальные правки — превью,
  // сервер подтверждает их (commit) либо отклоняет (GAME_ERROR).
  applyOnlineView(env: GameEnvelope): void {
    this.onlineMode = true;
    const view = env.state;
    // Повтор финального состояния не должен перезапускать матч и обнулять
    // награды. Новую партию после финала в той же комнате разрешаем.
    if (this.state && this.state.finished && view.finished
      && this.roomCode === view.code) return;
    // Серверное состояние может прийти пока палец держит фишку. Старый
    // источник нельзя оставлять в отсоединённом дереве во время refresh.
    if (this.dragData) this.cancelActiveDrag();
    // Сервер подтвердил ход — старая подсветка подсказки уже неактуальна.
    this.hintTileIds.clear();
    const continuing = this.running && !!this.state && !this.state.finished
      && this.roomCode === view.code;
    const prev = continuing ? this.state : null;
    // Визуальные источники нужны для сетевой анимации перемещения уже
    // лежащих фишек: сервер присылает только конечное состояние ряда.
    const beforeVisuals = continuing ? this.captureTileSnapshots() : new Map<number, TileSnapshot>();
    const beforeScrollTop = this.tableScrollOffsetPx();
    const prevHandIds = prev ? prev.hand().map((t) => t.id) : null;
    // «прилетающие» фишки: впервые попали в серверный стол с этим
    // состоянием (game.gd _fresh_committed_ids)
    const freshIds: number[] = [];
    if (prev) {
      const old = new Set<number>();
      for (const r of prev.table) for (const t of r.tiles) old.add(t.id);
      for (const r of view.table) {
        for (const id of r.tileIds) {
          if (id > 0 && !old.has(id) && !freshIds.includes(id)) freshIds.push(id);
        }
      }
    }
    const changedRowId = prev ? this.changedTableRowId(prev, view.table) : -1;
    const nSeats = view.players.length || 1;
    const curSeat = Math.min(Math.max(view.current, 0), nSeats - 1);
    if (prev && prev.current !== curSeat) this.lastDraftPayload = '';
    // Черновик живёт только до окончания хода автора. Как только сервер
    // передал ход дальше (commit/draw/skip), прозрачность и бейджи draft
    // снимаются немедленно; committed tiles остаются зелёными через
    // lastTurnTileIds до следующего перехода хода.
    if (this.draftFrom >= 0 && (view.finished || curSeat !== this.draftFrom)) {
      this.clearDraftPresentation();
      this.cancelTableScroll();
    }
    const moverSeat = (view.lastTurn ?? []).length === 0
      ? (changedRowId >= 0 && prev ? prev.current : curSeat)
      : (curSeat - 1 + nSeats) % nSeats;
    this.roomCode = view.code;
    this.clearServerErrorRows();
    this.stopRejoinLoop();
    this.stopDraftResend();
    const st = GameState.fromView(view);
    // наша незавершённая раскладка переживает промежуточный game.state
    st.keepLocalTurnFrom(prev);
    if (!continuing) {
      // первое состояние — загрузка стола, а не ход: без очереди
      this.presentGen += 1;
      this.presentQueue = [];
      this.presentBusy = false;
      this.flightActive = false;
      this.refreshPending = false;
      this.titlePendingSeat = -1;
      this.pendingSteps = [];
      this.shownSeat = -1;
      this.startGame(st);
      this.applyWaitState(env);
    } else {
      this.state = st;
      // галочка и чип «· взял»: наша рука выросла ровно на одну фишку —
      // это наше взятие (game.gd _mark_drawn_diff, 2405-2419)
      if (prevHandIds) {
        const added = view.hand.filter((id) => !prevHandIds.includes(id));
        if (added.length === 1) this.noteDraw(view.you, added[0]);
      }
      // Чужое взятие: тот, кто ходил перед текущим, увеличил руку при том
      // же столе и пустом lastTurn (game.gd _seat_drew:1781). Взятие
      // передаёт ход, поэтому место берём СМЕЩЁННЫМ от current, а не
      // mv_seat презентации (при пустом lastTurn он равен текущему).
      const drawSeat = (curSeat - 1 + nSeats) % nSeats;
      if (prev && drawSeat >= 0 && drawSeat !== view.you
        && this.seatDrew(prev, view, drawSeat)) {
        this.showDrawBadge(drawSeat);
        this.flyDrawnToSeat(drawSeat);
        this.pulseDeck();
      }
      // пока летит сегмент чужого хода, виды не пересобираем: пересборка
      // убивает полёт. Данные уже применены — откладываем только показ.
      if (this.flightActive) {
        this.refreshPending = true;
        if (!view.finished && (freshIds.length > 0 || changedRowId >= 0) && moverSeat !== view.you) {
          this.pendingSteps.push({
            ids: freshIds, seat: moverSeat, rowId: changedRowId,
            before: beforeVisuals, scrollTop: beforeScrollTop,
          });
        }
        this.titlePendingSeat = view.current;
      } else {
        this.refresh();
        if (!view.finished && (freshIds.length > 0 || changedRowId >= 0) && moverSeat !== view.you) {
          this.enqueueSteps(freshIds, moverSeat, beforeVisuals, beforeScrollTop, changedRowId);
        }
        this.enqueueTurnTitle();
      }
      this.applyWaitState(env);
    }
    this.sending = false;
    this.lastConfirmedTable = view.table.map((r) => ({ id: r.id, tiles: [...r.tileIds] }));
    // Сетевые партии в локальные счётчики не пишем: сервер ведёт свою
    // статистику, и её показывает отдельный блок «Сетевые партии».
    this.setTurnTimer(view.turnLeft, view.myTurn, view.current);
    if (view.finished) {
      // показ прерван: подсветка — на победителя по состоянию
      this.presentGen += 1;
      this.presentQueue = [];
      this.presentBusy = false;
      this.flightActive = false;
      this.refreshPending = false;
      this.titlePendingSeat = -1;
      this.pendingSteps = [];
      this.shownSeat = -1;
      this.refresh();
      this.showWin();
    }
  }

  // ===== очередь презентаций =====

  private turnTitleFor(seat: number): string {
    if (!this.state) return '';
    // свой ход в сети кричим явно (game.gd:1958-1972)
    if (this.onlineMode && this.state.local_seat >= 0 && seat === this.state.local_seat) {
      return t('Ваш ход!');
    }
    const nm = this.state.playerName(seat);
    const isBot = seat >= 0 && seat < this.state.players.length
      ? !!this.state.players[seat].is_bot : false;
    return isBot ? t('Ход: %s (бот)', nm) : t('Ход: %s', nm);
  }

  private enqueueTurnTitle(): void {
    if (!this.state || this.state.finished) return;
    const seat = this.state.current;
    if (this.refreshPending) {
      this.titlePendingSeat = seat;
      return;
    }
    this.appendTurnTitle(seat);
  }

  private appendTurnTitle(seat: number): void {
    if (!this.state || this.state.finished || seat < 0) return;
    // Одно и то же место подряд не титруем: свой ход после своего же
    // показа («Ход: вы» дважды) мигал бы. А вот «Ваш ход!» после чужого
    // взятия (шагов нет, но ход перешёл к нам) показываем — как и для
    // других игроков.
    if (seat === this.titleShownFor) return;
    this.titleShownFor = seat;
    this.presentQueue.push({ kind: 'title', seat, text: this.turnTitleFor(seat) });
    void this.pumpPresent();
  }

  private enqueueSteps(
    ids: number[],
    seat: number,
    before: Map<number, TileSnapshot>,
    scrollTop: number,
    rowIdHint: number,
  ): void {
    // GAME_STATE подтверждает весь сетевой ход одним пакетом, в отличие от
    // локального бота, который обновляет стол после каждой фишки. Запоминаем
    // ряд последней фишки хода, чтобы прокрутить к нему при показе коммита.
    const moved = new Set(ids);
    let targetTile = -1;
    const lastTurn = this.state?.last_turn_tile_ids ?? [];
    for (let i = lastTurn.length - 1; i >= 0; i -= 1) {
      if (moved.has(lastTurn[i])) {
        targetTile = lastTurn[i];
        break;
      }
    }
    if (targetTile < 0) targetTile = ids[ids.length - 1];
    const rowId = rowIdHint >= 0 ? rowIdHint : this.rowIdOfTile(targetTile);
    if (rowId < 0 && ids.length === 0) return;
    this.presentQueue.push({ kind: 'steps', seat, ids: [...ids], rowId, before, scrollTop });
    void this.pumpPresent();
  }

  // Титр ещё актуален: тот игрок ходит прямо сейчас или только что сходил
  private titleFresh(seat: number): boolean {
    if (!this.state || this.state.finished || seat < 0) return false;
    const n = this.state.playerCount();
    if (n <= 0) return false;
    let back = (this.state.current - seat) % n;
    if (back < 0) back += n;
    return back <= 1;
  }

  // Чип подсвечиваем того, кого ПОКАЗЫВАЕМ, а не current по серверу:
  // сервер уже передал ход, а фишки прошлого игрока ещё летят.
  private highlightSeat(): number {
    if (this.shownSeat >= 0) return this.shownSeat;
    return this.state ? this.state.current : -1;
  }

  private showSeat(seat: number): void {
    if (this.shownSeat === seat) return;
    this.shownSeat = seat;
    this.rebuildChips();
  }

  // Крутит очередь: шаги — титр — шаги. Данные уже применены, здесь
  // только показ; следующий сегмент стартует после предыдущего.
  private async pumpPresent(): Promise<void> {
    if (this.presentBusy) return;
    this.presentBusy = true;
    const gen = this.presentGen;
    while (this.presentQueue.length > 0 && gen === this.presentGen && this.running) {
      // Взятие из колоды: не запускаем титр/шаги поверх крупной карточки —
      // затемнение титра спрятало бы всю анимацию.
      if (this.drawRevealCount > 0) {
        await new Promise<void>((r) => window.setTimeout(r, 80));
        continue;
      }
      // Немедленный DRAFT может проигрываться, пока эта очередь ждёт титр;
      // не запускаем следующий committed-сегмент поверх его анимации.
      if (this.flightActive) {
        await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
        continue;
      }
      const seg = this.presentQueue.shift()!;
      if (seg.kind === 'title') {
        if (this.titleFresh(seg.seat)) {
          this.showSeat(seg.seat);
          this.flashTurnTitle(seg.text);
          await new Promise<void>((r) => window.setTimeout(r, 1450));
        }
      } else {
        this.showSeat(seg.seat);
        if (seg.kind === 'draft') {
          if (this.draftFrom !== seg.seat || !this.state || this.state.myTurn()) {
            if (!this.finishPresentedSegment(gen)) return;
            continue;
          }
          this.flightActive = true;
          await this.playQueuedRemoteMove(
            seg.before, seg.ids, seg.seat, seg.rowId, seg.scrollTop, gen, false,
          );
          if (!this.finishPresentedSegment(gen)) return;
          continue;
        } else {
          this.flightActive = true;
          // Один и тот же путь для ботов и людей: перестановки уже лежащих
          // фишек + новые по одной из чипа + прокрутка стола к ряду. Раньше
          // для людей вызывался playQueuedSteps, где все новые фишки летели
          // из одной точки с перекрытием по времени и ряд мог быть вне экрана.
          const isBot = !!this.state?.players[seg.seat]?.is_bot;
          await this.playQueuedRemoteMove(
            seg.before, seg.ids, seg.seat, seg.rowId, seg.scrollTop, gen, isBot,
          );
          if (!this.finishPresentedSegment(gen)) return;
          continue;
        }
      }
    }
    if (gen === this.presentGen) {
      this.presentQueue = [];
      this.presentBusy = false;
      this.showSeat(-1);
      // Черновик, отложенный на время анимации, показываем только сейчас:
      // стол уже доиграл чужой ход и его можно безопасно пересобрать.
      const draft = this.pendingDraft;
      this.pendingDraft = null;
      if (draft && this.running) this.applyDraft(draft);
    }
  }

  private finishPresentedSegment(gen: number): boolean {
    this.flightActive = false;
    if (gen !== this.presentGen) return false;
    if (this.refreshPending) {
      this.refreshPending = false;
      this.refresh();
    }
    const pending = this.pendingSteps.splice(0);
    for (const p of pending) this.enqueueSteps(p.ids, p.seat, p.before, p.scrollTop, p.rowId);
    if (this.titlePendingSeat >= 0) {
      const seat = this.titlePendingSeat;
      this.titlePendingSeat = -1;
      this.appendTurnTitle(seat);
    }
    return true;
  }

  private async playDraftPreview(seg: {
    seat: number; ids: number[]; rowId: number;
    before: Map<number, TileSnapshot>; scrollTop: number;
  }): Promise<void> {
    const gen = this.presentGen;
    this.showSeat(seg.seat);
    this.flightActive = true;
    if (this.draftFrom !== seg.seat || !this.state || this.state.myTurn()) {
      if (this.finishPresentedSegment(gen)) void this.pumpPresent();
      return;
    }
    await this.playQueuedRemoteMove(
      seg.before, seg.ids, seg.seat, seg.rowId, seg.scrollTop, gen, false,
    );
    if (!this.finishPresentedSegment(gen)) return;
    void this.pumpPresent();
  }

  private cancelTableScroll(): void {
    this.tableScrollGeneration += 1;
    if (this.tableScrollRaf) window.cancelAnimationFrame(this.tableScrollRaf);
    this.tableScrollRaf = 0;
    const done = this.tableScrollDone;
    this.tableScrollDone = null;
    done?.();
  }

  // Поставить/сдвинуть цель автопрокрутки. Первый вызов (или если с прошлой
  // прокрутки прошло достаточно времени) срабатывает сразу; частые вызовы
  // в пределах окна троттлинга схлопываются в один отложенный — им уедет
  // самая свежая цель.
  private queueBotTableScroll(rowId: number, gen: number): Promise<void> {
    if (rowId < 0) return Promise.resolve();
    this.botScrollRowId = rowId;
    this.botScrollGen = gen;
    const waitForScroll = new Promise<void>((resolve) => this.botScrollWaiters.push(resolve));
    const since = performance.now() - this.botScrollLastAt;
    if (since >= BOT_SCROLL_THROTTLE_MS) {
      this.flushBotTableScroll();
    } else if (!this.botScrollTimer) {
      this.botScrollTimer = window.setTimeout(
        () => this.flushBotTableScroll(),
        Math.max(0, BOT_SCROLL_THROTTLE_MS - since),
      );
    }
    return waitForScroll;
  }

  private flushBotTableScroll(): void {
    if (this.botScrollTimer) {
      window.clearTimeout(this.botScrollTimer);
      this.botScrollTimer = 0;
    }
    const rowId = this.botScrollRowId;
    const gen = this.botScrollGen;
    const waiters = this.botScrollWaiters.splice(0);
    this.botScrollRowId = -1;
    if (rowId < 0 || gen !== this.presentGen || !this.running) {
      for (const resolve of waiters) resolve();
      return;
    }
    this.botScrollLastAt = performance.now();
    void this.scrollTableToRow(rowId, gen).then(() => {
      for (const resolve of waiters) resolve();
    });
  }

  private cancelBotTableScroll(): void {
    if (this.botScrollTimer) {
      window.clearTimeout(this.botScrollTimer);
      this.botScrollTimer = 0;
    }
    this.botScrollRowId = -1;
    this.botScrollGen = -1;
    this.botScrollLastAt = 0;
    for (const resolve of this.botScrollWaiters.splice(0)) resolve();
  }

  // Текущий вертикальный scroll offset в экранных пикселях. Нужен, чтобы
  // сдвинуть сохранённые экранные координаты фишек на величину автоскролла.
  private tableScrollOffsetPx(): number {
    const sc = this.rowsScroll as unknown as {
      _verticalBar?: { value: number };
      _window?: { _currentMeasure?: { height: number } };
      _clientHeight?: number;
      host?: { idealRatio?: number };
    };
    const value = sc._verticalBar?.value;
    const content = sc._window?._currentMeasure?.height;
    const view = sc._clientHeight;
    const ratio = sc.host?.idealRatio ?? 1;
    if (typeof value !== 'number' || typeof content !== 'number'
      || typeof view !== 'number' || !Number.isFinite(ratio) || ratio <= 0) return 0;
    return value * Math.max(0, (content - view) / ratio);
  }

  private scrollTableToRow(rowId: number, gen: number): Promise<void> {
    this.cancelTableScroll();
    if (rowId < 0) return Promise.resolve();
    const token = this.tableScrollGeneration + 1;
    this.tableScrollGeneration = token;
    return new Promise<void>((resolve) => {
      this.tableScrollDone = resolve;
      let layoutFrames = 0;
      let stalledFrames = 0;
      let last = performance.now();
      // На мобильных WebView Babylon иногда обновляет размеры ScrollViewer
      // позже кадра пересборки ряда. Не отменяем автоскролл из-за первых
      // нулевых замеров/шага: ждём повторного layout и пробуем прокрутить ещё.
      const MAX_LAYOUT_FRAMES = 30;
      const MAX_STALLED_FRAMES = 10;
      const finish = (): void => {
        if (this.tableScrollGeneration !== token) return;
        if (this.tableScrollRaf) window.cancelAnimationFrame(this.tableScrollRaf);
        this.tableScrollRaf = 0;
        this.tableScrollDone = null;
        resolve();
      };
      const tick = (now: number): void => {
        this.tableScrollRaf = 0;
        if (token !== this.tableScrollGeneration || gen !== this.presentGen || !this.running) {
          finish();
          return;
        }
        const row = this.rowFigs.find((fig) => !fig.hintZone && fig.rowId === rowId);
        const target = row ? rectOf(row.root) : { x: 0, y: 0, w: 0, h: 0 };
        const viewport = rectOf(this.rowsScroll);
        if (!row || target.w <= 0 || target.h <= 0 || viewport.h <= 0) {
          if (layoutFrames++ < MAX_LAYOUT_FRAMES) this.tableScrollRaf = window.requestAnimationFrame(tick);
          else finish();
          return;
        }
        const margin = Math.min(18, viewport.h * 0.08);
        let delta = 0;
        if (target.h >= viewport.h - margin * 2) {
          delta = target.y - (viewport.y + margin);
        } else if (target.y < viewport.y + margin) {
          delta = target.y - (viewport.y + margin);
        } else if (target.y + target.h > viewport.y + viewport.h - margin) {
          delta = target.y + target.h - (viewport.y + viewport.h - margin);
        }
        if (Math.abs(delta) < 2) {
          finish();
          return;
        }
        const elapsed = Math.max(8, Math.min(34, now - last));
        last = now;
        const step = Math.sign(delta) * Math.min(Math.abs(delta), 720 * elapsed / 1000);
        if (Math.abs(scrollViewerByPixels(this.rowsScroll, 'vertical', step)) < 0.1) {
          if (stalledFrames++ < MAX_STALLED_FRAMES) {
            last = now;
            this.tableScrollRaf = window.requestAnimationFrame(tick);
          } else finish();
          return;
        }
        stalledFrames = 0;
        this.tableScrollRaf = window.requestAnimationFrame(tick);
      };
      this.tableScrollRaf = window.requestAnimationFrame(tick);
    });
  }

  // Пошаговый прилёт фишек из очереди: прячем их и «привозим» по одной,
  // как в оригинале (_play_queued_steps, game.gd:3404-3447): шаг 0.18 с,
  // полёт TILE_FLY_DUR = 0.34 с, старт — из чипа автора хода. Титр
  // следующего хода встаёт в очередь ПОСЛЕ этих шагов, поэтому сначала
  // проигрывается весь чужой ход, и только потом надпись «Ход: …».
  private async playQueuedSteps(ids: number[], gen: number, seat: number): Promise<void> {
    const figures = this.currentTileFigures();
    const figs: TileFigure[] = [];
    for (const id of ids) {
      const fig = figures.get(id);
      if (fig) figs.push(fig);
    }
    if (figs.length === 0) return;
    // Прячем сразу все: иначе фишки, чья очередь ещё не дошла, мигают на
    // своём месте до начала полёта.
    for (const f of figs) f.root.alpha = 0;
    // Только что пересобранный ряд ещё не получил ширины: Babylon считает
    // раскладку на кадре рендера, и цель полёта сейчас — (0,0). Ждём до
    // трёх кадров, как _views_laid_out в оригинале (game.gd:3423-3433).
    const restore = (): void => {
      // Не оставляем фишки alpha=0, если показ прерван: иначе они остаются
      // невидимыми до следующей полной пересборки экрана.
      for (const f of figs) f.root.alpha = f.rgbaAlpha;
    };
    for (let i = 0; i < 3; i += 1) {
      if (figs.every((f) => rectOf(f.root).w > 0)) break;
      await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
      if (gen !== this.presentGen || !this.running) {
        restore();
        return;
      }
    }
    if (gen !== this.presentGen || !this.running) {
      restore();
      return;
    }
    const ts = tileSize();
    const targets: { fig: TileFigure; to: { x: number; y: number; w: number; h: number } }[] = [];
    for (const fig of figs) {
      const to = rectOf(fig.root);
      if (to.w <= 0 || to.h <= 0) continue;
      targets.push({ fig, to });
    }
    if (targets.length === 0) {
      restore();
      return;
    }
    // Сверху вниз и слева направо: карточки «раздаются» по порядку.
    targets.sort((a, b) => a.to.y - b.to.y || a.to.x - b.to.x);
    const sourceChip = this.chipsRow.children[seat];
    if (sourceChip) this.ensureSeatChipVisible(sourceChip);
    await new Promise<void>((r) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => r())));
    if (gen !== this.presentGen || !this.running) {
      restore();
      return;
    }
    const spawn = this.chipSpawnRect(seat, ts);
    // Конвейер: каждый следующий вылетает раньше, чем предыдущий
    // приземлился, но планировщик не даёт призракам наложиться.
    const timings = planFlights(
      targets.map(({ to }) => ({
        from: { x: spawn.x, y: spawn.y, w: to.w, h: to.h },
        to,
      })),
      { duration: 340, gap: 150, maxBend: Math.max(ts.y * 1.6, 70) },
    );
    await Promise.all(targets.map(({ fig, to }, index) => new Promise<void>((resolve) => {
      const timing = timings[index];
      const launch = (): void => {
        if (gen !== this.presentGen || !this.running) {
          fig.root.alpha = fig.rgbaAlpha;
          resolve();
          return;
        }
        const from: TileSnapshot = {
          face: fig.face,
          rect: { x: spawn.x, y: spawn.y, w: to.w, h: to.h },
        };
        this.playTileFlight(from, fig, to, {
          duration: timing.duration,
          bend: timing.bend,
          fromScale: 0.45,
          fromAlpha: 0,
        }, undefined, resolve);
      };
      if (timing.delay > 0) window.setTimeout(launch, timing.delay);
      else launch();
    })));
  }

  // Удалённый ход приходит целиком одним состоянием. До первого кадра
  // скрываем целевые копии и оставляем призраки на реальных исходных местах.
  // Показ этапный: ряд прокручивается к цели, уже лежащие фишки переезжают
  // на новые места, затем новые фишки вылетают из чипа конвейером.
  private async playQueuedRemoteMove(
    before: Map<number, TileSnapshot>,
    freshIds: number[],
    seat: number,
    rowId: number,
    scrollTop: number,
    gen: number,
    slowNew = true,
  ): Promise<void> {
    const slots = this.tileSlotKeys();
    const fresh = new Set(freshIds);
    const reorderedRows = this.reorderedRowIds(before);
    const sourceChip = this.chipsRow.children[seat];
    if (sourceChip) this.ensureSeatChipVisible(sourceChip);
    const moves: Array<{
      source: TileSnapshot | null;
      target: TileFigure;
      isNew: boolean;
      ghost: TileFigure | null;
      rowId: number;
    }> = [];
    for (const row of this.rowFigs) {
      if (row.hintZone) continue;
      for (const target of row.figures) {
        const id = target.face.id;
        const previous = before.get(id);
        let source: TileSnapshot | null = null;
        const isNew = fresh.has(id);
        if (!isNew && previous && (
          previous.slot !== slots.get(id)
          || (previous.rowId !== undefined && reorderedRows.has(previous.rowId))
        )) {
          source = {
            ...previous,
            rect: { ...previous.rect },
          };
        }
        if (!source && !isNew) continue;
        // Важно скрыть конечные фигуры до первого кадра нового layout:
        // иначе ряд успевает целиком «телепортироваться» на новые места.
        target.hideBadgeForFlight();
        target.root.alpha = 0;
        const ghost = source ? this.createFlightGhost(source, target) : null;
        moves.push({ source, target, isNew, ghost, rowId: row.rowId });
      }
    }
    if (moves.length === 0) {
      // Защитный фолбэк для первого обновления без исходных координат.
      await this.playQueuedSteps(freshIds, gen, seat);
      return;
    }

    const abortAll = (): void => {
      for (const move of moves) this.settleFlight(move);
    };

    try {
      // showSeat/rebuildChips пересоздаёт чипы: даём Babylon пару кадров на
      // раскладку и только затем читаем позиции.
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())));
      if (gen !== this.presentGen || !this.running) return;
      if (sourceChip) {
        this.ensureSeatChipVisible(sourceChip);
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      }
      // Позицию чипа читаем ТОЛЬКО после раскладки: до кадра рендера
      // Babylon ещё не измерил пересозданные чипы, и спавн уехал бы в
      // резервную точку за экраном.
      const spawn = this.chipSpawnRect(seat, tileSize());

      // Старые фишки остаются видны призраками на своих прежних местах, пока
      // стол плавно прокручивается к цели. Следим за scroll offset, чтобы эти
      // источники двигались вместе со старым содержимым ScrollViewer.
      let trackingScroll = true;
      let scrollTrackRaf = 0;
      const trackSources = (): void => {
        scrollTrackRaf = 0;
        if (!trackingScroll) return;
        const delta = this.tableScrollOffsetPx() - scrollTop;
        for (const move of moves) {
          if (!move.isNew && move.ghost && move.source) {
            move.ghost.root.top = px(Math.round(move.source.rect.y - delta));
          }
        }
        scrollTrackRaf = window.requestAnimationFrame(trackSources);
      };
      scrollTrackRaf = window.requestAnimationFrame(trackSources);
      await this.queueBotTableScroll(rowId, gen);
      trackingScroll = false;
      if (scrollTrackRaf) window.cancelAnimationFrame(scrollTrackRaf);
      const scrollDelta = this.tableScrollOffsetPx() - scrollTop;
      for (const move of moves) {
        if (!move.isNew && move.source) move.source.rect.y -= scrollDelta;
      }
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())));
      if (gen !== this.presentGen || !this.running) return;

      // Обрабатываем затронутые ряды по очереди. Так глаз успевает за
      // перестановкой, и фишки разных рядов не пересекаются. Внутри ряда
      // два этапа: 1) уже лежащие фишки переезжают на новые места (все
      // сразу, конфликтующие траектории разводит планировщик); 2) новые
      // фишки вылетают из чипа конвейером — по одной, но с перекрытием.
      const byRow = new Map<number, typeof moves>();
      for (const move of moves) {
        const group = byRow.get(move.rowId) ?? [];
        group.push(move);
        byRow.set(move.rowId, group);
      }
      const rowOrder = this.rowFigs.filter((row) => !row.hintZone).map((row) => row.rowId);
      // Порядок рядов зависит от общего направления перелётов: если фишки
      // смещаются вниз (или в основном по горизонтали), нижние ряды играем
      // первыми, освобождая траектории; при движении вверх — сверху вниз.
      let verticalTravel = 0;
      for (const move of moves) {
        if (!move.source) continue;
        const to = rectOf(move.target.root);
        if (to.w > 0 && to.h > 0) verticalTravel += to.y - move.source.rect.y;
      }
      const animationRowOrder = verticalTravel >= 0 ? rowOrder.slice().reverse() : rowOrder;
      const newDuration = slowNew ? 380 : 340;
      for (const rowId of animationRowOrder) {
        const group = byRow.get(rowId);
        if (!group) continue;
        if (gen !== this.presentGen || !this.running) return;
        await this.flyMoveStage(
          group.filter((move) => !move.isNew),
          { duration: 300, gap: 0 },
          gen,
          spawn,
        );
        if (gen !== this.presentGen || !this.running) return;
        await this.flyMoveStage(
          group.filter((move) => move.isNew),
          { duration: newDuration, gap: 150 },
          gen,
          spawn,
        );
      }
    } finally {
      // Страховка на любой выход (включая исключение): не оставляем
      // призраков и фишек с alpha=0 — иначе карточки «исчезают» до
      // следующей полной пересборки экрана. На нормальном финише это no-op:
      // все полёты уже завершены и цели видимы.
      abortAll();
    }
  }

  // Один этап анимации: готовит призраков, планирует траектории и
  // дожидается приземления всех фишек этапа.
  private async flyMoveStage(
    moves: Array<{
      source: TileSnapshot | null;
      target: TileFigure;
      isNew: boolean;
      ghost: TileFigure | null;
    }>,
    opts: { duration: number; gap: number },
    gen: number,
    spawn: { x: number; y: number },
  ): Promise<void> {
    if (moves.length === 0) return;
    const ts = tileSize();
    const ready: Array<{
      move: (typeof moves)[number];
      from: TileSnapshot;
      to: { x: number; y: number; w: number; h: number };
    }> = [];
    for (const move of moves) {
      // Источник новой фишки — чип автора хода. Призрака создаём только в
      // момент старта: иначе все новые фишки висят в одной точке у чипа,
      // пока ждут своей очереди в конвейере.
      if (move.isNew && !move.source) {
        move.source = {
          face: move.target.face,
          faceDown: false,
          rect: { x: spawn.x, y: spawn.y, w: ts.x, h: ts.y },
        };
      }
      const to = rectOf(move.target.root);
      if (to.w <= 0 || to.h <= 0 || !move.source || (!move.isNew && !move.ghost)
        || Math.hypot(to.x - move.source.rect.x, to.y - move.source.rect.y) < 3) {
        this.settleFlight(move);
        continue;
      }
      ready.push({ move, from: move.source, to });
    }
    if (ready.length === 0) return;
    // Планировщик разводит конфликтующие траектории: встречные фишки
    // расходятся дугой, а если дуги мало — вторая стартует после первой.
    const timings = planFlights(
      ready.map(({ from, to }) => ({ from: from.rect, to })),
      { duration: opts.duration, gap: opts.gap, maxBend: Math.max(ts.y * 1.6, 70) },
    );
    await Promise.all(ready.map(({ move, from, to }, index) => new Promise<void>((resolve) => {
      const timing = timings[index];
      const launch = (): void => {
        if (gen !== this.presentGen || !this.running) {
          this.settleFlight(move);
          resolve();
          return;
        }
        // Призрак новой фишки появляется ровно в момент её вылета.
        if (move.isNew && !move.ghost) {
          move.ghost = this.createFlightGhost(from, move.target);
        }
        this.playTileFlight(from, move.target, to, {
          duration: timing.duration,
          bend: timing.bend,
          fromScale: move.isNew ? 0.62 : 0.94,
          fromAlpha: move.isNew ? 0.35 : move.target.rgbaAlpha,
        }, move.ghost ?? undefined, resolve);
      };
      if (timing.delay > 0) window.setTimeout(launch, timing.delay);
      else launch();
    })));
  }

  private settleFlight(move: {
    ghost: TileFigure | null;
    target: TileFigure;
  }): void {
    move.ghost?.disposeBadge();
    if (move.ghost?.root.parent) move.ghost.root.parent.removeControl(move.ghost.root);
    move.target.root.alpha = move.target.rgbaAlpha;
    move.target.revealBadge();
  }

  private chipSpawnRect(seat: number, ts: { x: number; y: number }): { x: number; y: number } {
    const chip = seat >= 0 ? this.chipsRow.children[seat] ?? null : null;
    const r = chip ? rectOf(chip) : { x: 0, y: 0, w: 0, h: 0 };
    if (r.w > 1 && r.h > 1) return { x: r.x + r.w / 2 - ts.x / 2, y: r.y + r.h / 2 - ts.y / 2 };
    return { x: viewWidth() - 40, y: -60 };
  }

  private ensureSeatChipVisible(chip: Control): void {
    const row = rectOf(this.chipsScroll);
    const item = rectOf(chip);
    if (row.w <= 0 || item.w <= 0) return;
    const margin = 8;
    if (item.x < row.x + margin) {
      scrollViewerByPixels(this.chipsScroll, 'horizontal', item.x - row.x - margin);
    } else if (item.x + item.w > row.x + row.w - margin) {
      scrollViewerByPixels(this.chipsScroll, 'horizontal', item.x + item.w - (row.x + row.w - margin));
    }
  }

  // Сколько пикселей не хватает, чтобы чип места был виден целиком (0 — уже виден).
  private chipsSeatDelta(seat: number): number {
    const chip = seat >= 0 ? this.chipsRow.children[seat] ?? null : null;
    if (!chip) return 0;
    const row = rectOf(this.chipsScroll);
    const item = rectOf(chip);
    if (row.w <= 0 || item.w <= 0) return 0;
    const margin = 10;
    if (item.x < row.x + margin) return item.x - row.x - margin;
    if (item.x + item.w > row.x + row.w - margin) return item.x + item.w - (row.x + row.w - margin);
    return 0;
  }

  // Плавно прокрутить ряд чипов к месту, чей сейчас ход. Вызывается при
  // смене ходящего, чтобы активное имя всегда было видно без рывка.
  //
  // Позиции считаем ВНУТРИ кадра: сразу после rebuildChips меры детей ещё
  // не пересчитаны, и синхронный расчёт давал нулевую цель — прокрутка не
  // запускалась. Поэтому ждём пару кадров, пока появятся размеры.
  private scrollChipsToSeat(seat: number): void {
    if (seat < 0) return;
    if (this.chipsScrollRaf) window.cancelAnimationFrame(this.chipsScrollRaf);
    this.chipsScrollRaf = 0;
    const token = ++this.chipsScrollToken;
    let last = performance.now();
    let layoutTries = 0;
    const tick = (now: number): void => {
      this.chipsScrollRaf = 0;
      if (token !== this.chipsScrollToken || !this.running) return;
      const chip = this.chipsRow.children[seat] ?? null;
      const row = rectOf(this.chipsScroll);
      const item = chip ? rectOf(chip) : { x: 0, y: 0, w: 0, h: 0 };
      if (row.w <= 0 || item.w <= 0) {
        if (layoutTries++ < 6) {
          last = now;
          this.chipsScrollRaf = window.requestAnimationFrame(tick);
        }
        return;
      }
      const delta = this.chipsSeatDelta(seat);
      if (Math.abs(delta) < 1) return;
      const elapsed = Math.max(8, Math.min(40, now - last));
      last = now;
      const step = Math.sign(delta) * Math.min(Math.abs(delta), 900 * elapsed / 1000);
      if (Math.abs(scrollViewerByPixels(this.chipsScroll, 'horizontal', step)) < 0.1) return;
      this.chipsScrollRaf = window.requestAnimationFrame(tick);
    };
    this.chipsScrollRaf = window.requestAnimationFrame(tick);
  }

  private cancelChipsScroll(): void {
    this.chipsScrollToken += 1;
    if (this.chipsScrollRaf) window.cancelAnimationFrame(this.chipsScrollRaf);
    this.chipsScrollRaf = 0;
  }

  // Ряд, в котором лежит фишка (по id) — чтобы прокрутить стол к ходу бота.
  private rowIdOfTile(tileId: number): number {
    if (!this.state || tileId <= 0) return -1;
    for (const row of this.state.table) {
      if (row.tiles.some((t) => t.id === tileId)) return row.id;
    }
    return -1;
  }

  // Находим изменившийся ряд и тогда, когда серверный ход переместил только
  // уже лежащие фишки (в таком случае freshIds может быть пустым).
  private changedTableRowId(prev: GameState, next: GameView['table']): number {
    const oldRows = new Map(prev.table.map((row) => [row.id, row.tiles.map((tile) => tile.id)]));
    let changed = -1;
    for (const row of next) {
      const old = oldRows.get(row.id);
      if (!old || old.length !== row.tileIds.length || old.some((id, i) => id !== row.tileIds[i])) {
        changed = row.id;
      }
    }
    if (changed >= 0) return changed;
    const oldOrder = prev.table.map((row) => row.id);
    const nextOrder = next.map((row) => row.id);
    if (oldOrder.length === nextOrder.length && oldOrder.every((id, i) => id === nextOrder[i])) return -1;
    for (let i = 0; i < Math.min(oldOrder.length, nextOrder.length); i += 1) {
      if (oldOrder[i] !== nextOrder[i]) return nextOrder[i] ?? nextOrder[nextOrder.length - 1] ?? -1;
    }
    return nextOrder[nextOrder.length - 1] ?? -1;
  }

  // Входящий DRAFT: стол другого игрока подменяется его раскладкой.
  // Guard «чей ход», дедуп и устаревание 15 с — как в оригинале
  // (game.gd:2844-2910, 3887-3899).
  applyDraft(msg: DraftMsg): void {
    if (!this.onlineMode || !this.state || this.state.finished) return;
    if (msg.from === this.state.local_seat) return;
    if (msg.from !== this.state.current) return;
    // Пока проигрывается чужой ход или очередь презентаций, стол
    // пересобирать нельзя: refresh() пересоздаёт ряды, призраки летят к уже
    // несуществующим целям, и фишки дублируются/накладываются. Откладываем
    // самый свежий черновик до конца показа.
    if (this.flightActive || this.presentBusy || this.presentQueue.length > 0) {
      this.pendingDraft = msg;
      return;
    }
    this.pendingDraft = null;
    this.draftFrom = msg.from;
    // Срок жизни черновика обновляем ВСЕГДА, даже если стол тот же:
    // автор повторяет висящий черновик каждые 3 с, и этот повтор и есть
    // «я ещё здесь» (game.gd:2851). Иначе повторный пакет дедуплицировался
    // и черновик протухал через 15 с прямо посреди хода соперника.
    if (this.draftExpireTimer) window.clearTimeout(this.draftExpireTimer);
    const expire = (): void => {
      this.draftExpireTimer = 0;
      // автор замолчал: вернуть последний подтверждённый стол
      if (!this.running || !this.state || this.state.finished || this.state.myTurn()) return;
      // не рвём чужой полёт пересборкой стола — проверим через секунду
      if (this.flightActive || this.presentBusy) {
        this.draftExpireTimer = window.setTimeout(expire, 1000);
        return;
      }
      this.applyServerRows(this.lastConfirmedTable);
      this.clearDraftPresentation();
      this.refresh();
    };
    this.draftExpireTimer = window.setTimeout(expire, 15000);
    const payload = JSON.stringify(msg.rows);
    if (payload === this.lastDraftPayload) return;
    this.lastDraftPayload = payload;
    const beforeVisuals = this.captureTileSnapshots();
    const beforeScrollTop = this.tableScrollOffsetPx();
    const previousRows = this.state.table.map((row, index) => ({
      id: row.id,
      index,
      tiles: row.tiles.map((tile) => tile.id),
    }));
    const previousDraftIds = this.draftNewIds;
    const nextDraftIds = new Set<number>();
    // фишки, которых нет в подтверждённом столе, — «черновые»
    const confirmed = new Set<number>();
    for (const r of this.lastConfirmedTable) for (const id of r.tiles) confirmed.add(id);
    for (const r of msg.rows) for (const id of r.tiles) if (!confirmed.has(id)) nextDraftIds.add(id);
    const animatedIds = [...nextDraftIds].filter((id) => !previousDraftIds.has(id));
    this.draftNewIds = nextDraftIds;
    const oldRows = new Map(previousRows.map((row) => [row.id, row]));
    const changedRows = msg.rows.filter((row, index) => {
      const previous = oldRows.get(row.id);
      return !previous || previous.index !== index
        || previous.tiles.length !== row.tiles.length
        || previous.tiles.some((id, i) => id !== row.tiles[i]);
    });
    const changedContentRows = msg.rows.filter((row) => {
      const previous = oldRows.get(row.id);
      return !previous || previous.tiles.length !== row.tiles.length
        || previous.tiles.some((id, i) => id !== row.tiles[i]);
    });
    const targetRowId = msg.rows.find((row) => animatedIds.some((id) => row.tiles.includes(id)))?.id
      ?? changedContentRows[changedContentRows.length - 1]?.id
      ?? changedRows[0]?.id ?? -1;
    this.applyServerRows(msg.rows);
    this.refresh();
    const segment = {
      kind: 'draft',
      seat: msg.from,
      ids: animatedIds,
      rowId: targetRowId,
      before: beforeVisuals,
      scrollTop: beforeScrollTop,
    } as const;
    if (animatedIds.length > 0 || changedRows.length > 0) {
      if (this.flightActive) this.enqueueDraftSegment(segment);
      else void this.playDraftPreview(segment);
    }
  }

  private enqueueDraftSegment(segment: {
    seat: number; ids: number[]; rowId: number;
    before: Map<number, TileSnapshot>; scrollTop: number;
  }): void {
    const last = this.presentQueue[this.presentQueue.length - 1];
    if (last?.kind === 'draft' && last.seat === segment.seat) {
      last.ids = [...new Set([...last.ids, ...segment.ids])];
      last.rowId = segment.rowId;
    } else {
      this.presentQueue.push({ kind: 'draft', ...segment });
    }
    void this.pumpPresent();
  }

  // GAME_ERROR: причина в тосте; красная подсветка рядов по errors[row].
  // hard — локально ничего не откатываем: сервер уже откатился и шлёт
  // свежий game.state следом (game.gd:1861-1877, hub.js GAME_COMMIT).
  onGameError(msg: GameErrorMsg): void {
    this.serverErrorRows = new Map<number, string>();
    for (const e of msg.errors ?? []) {
      this.serverErrorRows.set(Number(e.row ?? -1), String(e.reason ?? ''));
    }
    this.toast(msg.reason || t('Ход отклонён'));
    this.refresh();
  }

  // Обрыв сокета в разгар партии: тост + цикл «вернуться в партию»
  // (game.gd:1580-1594, 1887-1899): ждём переподключение session, затем
  // game.rejoin.
  onSessionClosed(): void {
    if (!this.onlineMode || !this.running || this.state?.finished) return;
    this.toast(t('Соединение потеряно'));
    this.startRejoinLoop();
  }

  // Цикл возврата в партию после обрыва.
  private rejoinTimer: ReturnType<typeof setInterval> | null = null;
  private rejoinDeadline = 0;
  private startRejoinLoop(): void {
    if (this.rejoinTimer) return;
    this.rejoinDeadline = Date.now() + 120000;
    this.rejoinTimer = setInterval(() => void this.rejoinTick(), 2500);
  }

  private stopRejoinLoop(): void {
    if (this.rejoinTimer) {
      clearInterval(this.rejoinTimer);
      this.rejoinTimer = null;
    }
  }

  private async rejoinTick(): Promise<void> {
    if (!this.running || !this.onlineMode || (this.state && this.state.finished)) {
      this.stopRejoinLoop();
      return;
    }
    if (Date.now() > this.rejoinDeadline) {
      this.stopRejoinLoop();
      this.toast(t('Не удалось вернуться в партию'));
      return;
    }
    const api = this.host.gameApi();
    if (!api.isOpen || !api.user) return; // ждём session-переподключение
    try {
      const env = await api.rejoin();
      this.stopRejoinLoop();
      if (!this.running) return;
      this.applyOnlineView(env);
      this.toast(t('Вернулись в партию'));
    } catch {
      /* партия ещё не готова — попробуем в следующий тик */
    }
  }

  private applyServerRows(rows: { id: number; tiles: number[] }[]): void {
    const st = this.state!;
    st.table = rows
      .filter((r) => r.tiles.length > 0)
      .map((r) => {
        const row = new GsRow(r.id);
        row.tiles = r.tiles.map((id) => tileById(id));
        return row;
      });
    let maxId = 0;
    for (const r of st.table) maxId = Math.max(maxId, r.id);
    st.reserveRowIds(maxId);
  }

  private setTurnTimer(seconds: number | null, mine: boolean, currentSeat: number): void {
    if (this.onlineTimer) {
      clearInterval(this.onlineTimer);
      this.onlineTimer = null;
    }
    if (!this.timerLab) return;
    const env = this.lastWaitEnv;
    // Отсчёт живёт только в идущей сетевой партии: пауза, ожидание
    // игроков, grace и финал строку гасят (game.gd:1994-2014). Таймер
    // приходит не в каждом состоянии — без числа его тоже не рисуем,
    // иначе на экране «Ваш ход — NaN с».
    if (!this.onlineMode || !this.state || this.state.finished
      || (env && (env.paused || env.waiting || (env.grace ?? 0) > 0))
      || seconds === null || !Number.isFinite(seconds) || seconds <= 0) {
      this.timerText = '';
      this.timerSample = '';
      this.timerName = '';
      this.timerMine = false;
      const changed = this.syncTopBar();
      if (changed && this.state && this.running && this.rowsScroll) this.refresh();
      return;
    }
    // «Ваш ход — N с» / «Ход: X — N с» (game.gd:1994-2014)
    this.timerName = this.state.playerName(currentSeat);
    this.timerMine = mine;
    this.timerSample = this.formatTimerText(888);
    const topLayoutChanged = this.syncTopBar();
    let left = Math.max(0, seconds);
    const render = (): void => {
      const sec = Math.max(1, left); // «0 с» не показываем
      this.timerSecond = sec;
      this.timerText = this.formatTimerText(sec);
      const changed = this.resizeTimerLayout();
      const color = left <= 10 ? SKIN.flag : SKIN.gold;
      this.timerLab.color = color;
      this.timerOverflowLab.color = color;
      if (changed && this.state && this.running && this.rowsScroll) this.refresh();
    };
    render();
    if (topLayoutChanged && this.state && this.running && this.rowsScroll) this.refresh();
    this.onlineTimer = setInterval(() => {
      left -= 1;
      if (left <= 0 && this.onlineTimer) {
        clearInterval(this.onlineTimer);
        this.onlineTimer = null;
      }
      render();
    }, 1000);
  }

  private formatTimerText(seconds: number, name = this.timerName): string {
    return this.timerMine
      ? t('Ваш ход — %d с', seconds)
      : t('Ход: %s — %d с', name, seconds);
  }

  private resizeTimerLayout(): boolean {
    if (!this.timerLab || !this.topRow || !this.timerOverflowRow || !this.timerOverflowLab) return false;
    const font = fs(14);
    this.timerLab.fontSize = font;
    this.timerLab.textWrapping = false;
    const overflow = !!this.timerText && this.timerOverflowByFit;
    const fullWidth = Math.max(120, viewWidth() - 24);
    let overflowFont = font;
    let overflowName = this.timerName;
    if (overflow) {
      while (overflowFont > 11
        && measureTextWidth(this.formatTimerText(888, overflowName), overflowFont) > fullWidth - 12) {
        overflowFont -= 1;
      }
      while (overflowName.length > 1
        && measureTextWidth(this.formatTimerText(888, overflowName), overflowFont) > fullWidth - 12) {
        overflowName = overflowName.slice(0, -1);
      }
      if (overflowName !== this.timerName) overflowName = `${overflowName}…`;
    }
    const overflowHeight = overflow ? Math.ceil(overflowFont * 1.7) + 6 : 0;
    const changed = overflow !== this.timerInOverflow || overflowHeight !== this.timerOverflowHeight;
    this.timerInOverflow = overflow;
    this.timerOverflowHeight = overflowHeight;
    this.timerLab.text = overflow ? '' : this.timerText;
    this.timerLab.isVisible = !overflow;
    this.timerLab.height = px(46);
    this.topRow.height = px(46);
    this.timerOverflowRow.isVisible = overflow;
    this.timerOverflowRow.height = px(overflowHeight);
    this.timerOverflowLab.text = overflow ? this.formatTimerText(this.timerSecond, overflowName) : '';
    this.timerOverflowLab.fontSize = overflowFont;
    this.timerOverflowLab.width = px(fullWidth);
    this.timerOverflowLab.height = px(overflowHeight);
    this.timerOverflowLab.textWrapping = false;
    this.deckBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    const actions = this.topActions;
    if (actions) {
      actions.height = px(46);
      actions.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    }
    return changed;
  }

  // Панель ожидания: пауза/ожидание соперника/восстановление связи.
  // grace > 0 — соперник отвалился, идёт отсчёт (game.gd:1716-1735).
  private applyWaitState(env: GameEnvelope): void {
    this.lastWaitEnv = env;
    const grace = env.grace ?? 0;
    if (grace > 0 && !env.state.finished) {
      this.startGraceCountdown(grace);
      this.updateActionRow();
      return;
    }
    this.stopGraceCountdown();
    if (env.paused || env.waiting) this.showWaitPanel(t('Ожидание игроков…'));
    else this.hideWaitPanel();
    // пауза блокирует действия — пересчитать кнопки сразу, не дожидаясь
    // следующей пересборки
    this.updateActionRow();
  }

  private startGraceCountdown(graceSec: number): void {
    if (this.graceTick) {
      clearInterval(this.graceTick);
      this.graceTick = null;
    }
    let left = Math.max(0, Math.round(graceSec));
    const render = (): void => {
      this.showWaitPanel(t('Соперник не отвечает. Осталось ждать %d с', Math.max(0, left)));
    };
    render();
    this.graceTick = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        this.stopGraceCountdown();
        this.hideWaitPanel();
        return;
      }
      render();
    }, 1000);
  }

  private stopGraceCountdown(): void {
    if (this.graceTick) {
      clearInterval(this.graceTick);
      this.graceTick = null;
    }
  }
    // Панель ожидания НЕ модальная: это пояснение «почему нельзя ходить»,
  // а не блокировка интерфейса — меню/выход должны оставаться доступны.
  private showWaitPanel(text: string): void {
    const width = Math.min(viewWidth() - 24, 460);
    const font = fs(15);
    const contentW = Math.max(120, width - 24);
    const wrapped = wrapTextToWidth(text, contentW, font);
    const height = Math.max(44, estimateWrappedTextHeight(wrapped, contentW, font) + 8);
    if (this.waitHost && this.waitLab) {
      this.waitLab.text = wrapped;
      this.waitLab.height = px(height - 8);
      this.waitHost.height = px(height);
      return;
    }
    const host = new Container('wait');
    host.width = px(width);
    host.height = px(height);
    host.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    host.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    host.top = px(112);
    host.zIndex = 630;
    host.isPointerBlocker = false;
    host.isHitTestVisible = false;
    const fill = softPanel({ bg: '#1565C0E6', border: '#90CAF9', thickness: 1, corner: 10 });
    fill.root.width = '100%';
    fill.root.height = '100%';
    fill.root.isHitTestVisible = false;
    host.addControl(fill.root);
    const lab = mkLabel(wrapped, {
      fontSize: font, color: '#FFFFFF', width: contentW, height: height - 8, noWrap: false,
    });
    lab.isHitTestVisible = false;
    host.addControl(lab);
    this.boardRoot.addControl(host);
    this.waitHost = host;
    this.waitLab = lab;
  }

  private hideWaitPanel(): void {
    if (this.waitHost) {
      if (this.waitHost.parent) this.waitHost.parent.removeControl(this.waitHost);
      this.waitHost = null;
      this.waitLab = null;
    }
  }

  // Повтор своего черновика каждые 3 с, пока ход не завершён
  // (game.gd:2916-2949): переподключившийся соперник не останется с
  // пустым столом.
  // Повтор своего черновика каждые 3 с, пока ход не завершён
  // (game.gd:2929-2949): у соперника черновик протухает через 15 с, если
  // автор замолчал, поэтому неизменённый стол тоже нужно повторять —
  // иначе чужие фишки «пропадают» посреди хода.
  private startDraftResend(): void {
    if (this.draftResendTimer) return;
    this.draftResendTimer = window.setInterval(() => {
      if (!this.onlineMode || !this.state || !this.state.myTurn() || this.state.finished
        || this.state.turn_placed.length === 0) {
        this.stopDraftResend();
        return;
      }
      const rows = this.state.localTableRows();
      this.lastDraftPayload = JSON.stringify(rows);
      this.host.gameApi().sendDraft(rows);
    }, 3000);
  }

  private sendMyDraft(): void {
    if (!this.state) return;
    const rows = this.state.localTableRows();
    this.lastDraftPayload = JSON.stringify(rows);
    this.host.gameApi().sendDraft(rows);
    this.startDraftResend();
  }

  private stopDraftResend(): void {
    if (this.draftResendTimer) {
      clearInterval(this.draftResendTimer);
      this.draftResendTimer = 0;
    }
  }

  private clearServerErrorRows(): void {
    this.serverErrorRows = new Map<number, string>();
  }

  // Лёгкое покачивание фишек в руке. Амплитуда ~0.7°: рука «живая», но
  // попадать пальцем по фишке и перетаскивать её не мешает.
  private startHandBob(): void {
    const gen = ++this.handBobGen;
    const start = performance.now();
    const tick = (now: number): void => {
      if (gen !== this.handBobGen || !this.running) return;
      const t = (now - start) / 1000;
      for (let i = 0; i < this.handFigs.length; i += 1) {
        const fig = this.handFigs[i];
        if (!fig.root.parent) continue;
        fig.root.rotation = Math.sin(t * 1.45 + i * 0.55) * 0.018;
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  // Останов таймеров при уходе с экрана (без утечек interval).
  stopTimers(): void {
    this.handBobGen += 1;
    this.cancelActiveDrag();
    this.cancelTableScroll();
    this.cancelBotTableScroll();
    this.cancelChipsScroll();
    this.stopRejoinLoop();
    this.stopDraftResend();
    this.stopGraceCountdown();
    this.stopMatchTimer();
    this.clockPausedAt = 0;
    if (this.draftExpireTimer) {
      window.clearTimeout(this.draftExpireTimer);
      this.draftExpireTimer = 0;
    }
    if (this.flashTimer) {
      window.clearTimeout(this.flashTimer);
      this.flashTimer = 0;
    }
    // показа прерываем: смена экрана/уход не должны доигрывать очередь
    this.presentGen += 1;
    this.presentQueue = [];
    this.presentBusy = false;
    this.flightActive = false;
    this.refreshPending = false;
    this.titlePendingSeat = -1;
    this.pendingSteps = [];
    this.shownSeat = -1;
    this.clearDraftPresentation();
    this.hideWaitPanel();
    if (this.onlineTimer) {
      clearInterval(this.onlineTimer);
      this.onlineTimer = null;
    }
    if (this.toastTimer) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = 0;
    }
    if (this.drawBadgeTimer) {
      window.clearTimeout(this.drawBadgeTimer);
      this.drawBadgeTimer = 0;
    }
    this.sending = false;
    this.hintTileIds.clear();
  }

  // Сетевые ходы: ответ — новый GAME_STATE. Пока запрос в полёте,
  // взаимодействие заблокировано (game.gd _sending).
  private async doDrawOnline(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    this.updateActionRow();
    try {
      const env = await this.host.gameApi().draw();
      if (!this.running) return;
      this.applyOnlineView(env);
    } catch (e) {
      this.sending = false;
      this.updateActionRow();
      if (this.running) this.toast((e as Error).message);
    }
  }

  private async doSkipOnline(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    this.updateActionRow();
    try {
      const env = await this.host.gameApi().skip();
      if (!this.running) return;
      this.applyOnlineView(env);
    } catch (e) {
      this.sending = false;
      this.updateActionRow();
      if (this.running) this.toast((e as Error).message);
    }
  }

  private async doCommitOnline(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    this.updateActionRow();
    try {
      const rows = this.state ? this.state.setTableRows() : [];
      const env = await this.host.gameApi().commitSetTable(rows);
      if (!this.running) return;
      this.applyOnlineView(env);
    } catch (e) {
      this.sending = false;
      this.updateActionRow();
      if (this.running) this.toast((e as Error).message);
    }
  }

  private currentPlayerIsBot(): boolean {
    if (!this.state) return false;
    return this.state.players[this.state.current].is_bot;
  }

  // Пас-оверлей, если ход человека в hot-seat; иначе — ход бота.
  // first: партия только началась — «Игра начинается - первый ход:».
  // В onlineMode порядок ходов ведёт сервер: ни пасов, ни локальных ботов.
  private checkPassOrBot(first = false): void {
    this.clearPass();
    this.refresh();
    if (!this.state || this.state.finished) {
      if (this.state && this.state.finished) this.showWin();
      return;
    }
    if (this.onlineMode) return;
    const s = loadSettings();
    // Пас-оверлей нужен только в hot-seat (за одним устройством играют
    // несколько человек). В соло против ботов он каждый ход перекрывал бы
    // стол без причины.
    const humans = this.state.players.filter((p) => !p.is_bot).length;
    if (s.player_count > 1 && humans > 1 && !this.currentPlayerIsBot()) {
      this.showPass(first
        ? t('Игра начинается - первый ход:')
        : t('Передайте устройство игроку'), this.state.playerName(this.state.current), () => {
        this.clearPass();
        this.refresh();
      });
      return;
    }
    if (this.currentPlayerIsBot()) this.runBotTurn();
  }

  private showPass(title: string, name: string, onReady: () => void): void {
    const { overlay, close } = modalOverlay(this.popups, 'pass', { alpha: 0.88, zIndex: 800 });
    const passW = Math.max(160, Math.floor(viewWidth() * 0.86));
    const passScrollH = Math.max(120, viewHeight() - 24);
    const scroll = new ScrollViewer('passScroll');
    scroll.thickness = 0;
    scroll.barSize = 4;
    scroll.width = px(passW);
    scroll.height = px(passScrollH);
    scroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    scroll.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    const col = new StackPanel('passCol');
    col.isVertical = true;
    col.spacing = 16;
    col.width = px(passW);
    col.height = px(1);
    col.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    const passTitleH = estimateWrappedTextHeight(title, passW, fs(18));
    const wrappedName = wrapTextToWidth(name, passW, fs(30));
    const passNameH = estimateWrappedTextHeight(wrappedName, passW, fs(30));
    const passButtonH = 56;
    let passContentH = passTitleH + passNameH + 24 + passButtonH + 16 * 3;
    col.height = px(passContentH);
    let insideScroll = passContentH > passScrollH;
    // Высота по реальному переносу строк: на телефоне с крупным текстом
    // заголовок/имя занимают несколько строк, и фиксированная высота
    // резала их сверху и снизу.
    const titleLab = mkLabel(title, {
      fontSize: fs(18),
      color: '#ffffffCC',
      width: passW,
      height: passTitleH,
    });
    col.addControl(titleLab);
    const nameLab = mkLabel(wrappedName, {
      fontSize: fs(30),
      color: SKIN.gold,
      width: passW,
      height: passNameH,
    });
    col.addControl(nameLab);
    // Точная высота после реального переноса глифов (оценка выше нужна
    // только для первого кадра до layout-прохода).
    window.requestAnimationFrame(() => {
      const s = measureScale();
      const th = Math.ceil(titleLab.computeExpectedHeight() / s);
      if (th > 0) titleLab.height = px(Math.max(titleLab.heightInPixels / s, th));
      const nh = Math.ceil(nameLab.computeExpectedHeight() / s);
      if (nh > 0) nameLab.height = px(Math.max(nameLab.heightInPixels / s, nh));
      const actualContentH = titleLab.heightInPixels / s + nameLab.heightInPixels / s + 24 + passButtonH + 16 * 3;
      passContentH = actualContentH;
      col.height = px(passContentH);
      if (passContentH > passScrollH && !insideScroll) {
        overlay.removeControl(col);
        overlay.addControl(scroll);
        scroll.addControl(col);
        enableSmoothScroll(scroll);
        insideScroll = true;
      }
    });
    col.addControl(gapControl(24));
    const go = mkButton(t('Готов(-а)'), { height: 56, width: 220, fontSize: fs(20), theme: BUTTON_STYLE.green });
    go.onPointerUpObservable.clear();
    go.onPointerUpObservable.add(() => {
      close();
      onReady();
    });
    col.addControl(go);
    if (insideScroll) {
      overlay.addControl(scroll);
      scroll.addControl(col);
      enableSmoothScroll(scroll);
      col.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    } else {
      // Короткая плашка — прямой ребёнок полноэкранного слоя. Так Babylon
      // центрирует весь блок, а не только окно ScrollViewer около верхнего края.
      col.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      overlay.addControl(col);
    }
  }

  private clearOverlays(): void {
    // Удаляем все модальные слои (пас/победа/меню) — после хода.
    while (this.popups.children.length > 0) this.popups.removeControl(this.popups.children[0]);
  }

  private clearPass(): void {
    // При смене хода убираем только пас-оверлеи. Активное меню бургера
    // (если оно открыто) должно остаться на экране.
    for (const c of [...this.popups.children]) {
      if (c.name === 'pass') this.popups.removeControl(c);
    }
  }

  private clearTransientOverlays(): void {
    const doomed = this.popups.children.filter((c) => c.name === 'pass' || c.name === 'burger');
    for (const d of doomed) this.popups.removeControl(d);
  }

  showWin(): void {
    this.clearOverlays();
    this.recordResult();
    this.reportPlatformWins();
    platform.gameplayStop();
    this.running = false;
    this.stopTimers();
    // Звуковой итог ровно один раз: в hot-seat своего места нет, но победил
    // человек — это победа, а не одновременные «win» и «lose».
    try {
      const me = this.state && this.state.local_seat >= 0
        ? this.state.local_seat
        : this.localStatsHumanSeat;
      const won = !!this.state && this.state.winner >= 0 && (me < 0 || this.state.winner === me);
      play(won ? 'win' : 'lose');
    } catch {
      /* звук не критичен */
    }
    const { overlay } = modalOverlay(this.popups, 'win', { alpha: 0.9, zIndex: 850 });
    const winW = Math.max(160, Math.floor(viewWidth() * 0.86));
    const winScrollH = Math.max(120, viewHeight() - 24);
    const col = new StackPanel('wincol');
    col.isVertical = true;
    const winSpacing = Math.max(8, Math.min(20, Math.floor(viewHeight() / 28)));
    col.spacing = winSpacing;
    col.width = px(winW);
    col.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    const winnerName = this.state && this.state.winner >= 0 ? this.state.playerName(this.state.winner) : '—';
    const winnerText = wrapTextToWidth(t('Победил %s', winnerName), winW - 12, fs(28));
    const winnerH = estimateWrappedTextHeight(winnerText, winW - 12, fs(28));
    col.addControl(mkLabel(winnerText, {
      fontSize: fs(28),
      color: SKIN.gold,
      width: '100%',
      height: winnerH,
    }));
    col.addControl(gapControl(10));
    const actionW = Math.max(120, Math.min(220, winW - 20));
    let extraH = 0;
    let extraChildren = 0;
    if (this.dailyGame) {
      const starsRow = new StackPanel('dailyStars');
      starsRow.isVertical = false;
      starsRow.spacing = 6;
      starsRow.width = px(126);
      starsRow.height = px(40);
      starsRow.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      for (let i = 0; i < 3; i += 1) {
        const filled = i < this.dailyStars;
        const star = mkLabel(filled ? '★' : '☆', {
          fontSize: fs(30), color: filled ? SKIN.gold : '#FFFFFF2E',
          width: px(38), height: px(40), align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
        });
        star.isHitTestVisible = false;
        starsRow.addControl(star);
      }
      col.addControl(starsRow);
      extraH += 40 + winSpacing;
      extraChildren += 1;
    }
    if (this.rewardCoins > 0) {
      const shownCoins = this.rewardDoubled ? this.rewardCoins * 2 : this.rewardCoins;
      const rewardLab = mkLabel(t('+%d монет', shownCoins), {
        fontSize: fs(20), color: '#9BE7A5', width: '100%', height: 30,
      });
      col.addControl(rewardLab);
      extraH += 30 + winSpacing;
      extraChildren += 1;
    }
    for (const ach of this.rewardUnlocked.slice(0, 3)) {
      const line = mkLabel(`★ ${t(ach.title)}  +${ach.reward}`, {
        fontSize: fs(14), color: '#FFE08A', width: '100%', height: 24, noWrap: false,
      });
      col.addControl(line);
      extraH += 24 + winSpacing;
      extraChildren += 1;
    }
    if (this.rewardUnlocked.length > 3) {
      const line = mkLabel(t('Ещё достижений: %d', this.rewardUnlocked.length - 3), {
        fontSize: fs(14), color: '#FFE08A', width: '100%', height: 24,
      });
      col.addControl(line);
      extraH += 24 + winSpacing;
      extraChildren += 1;
    }
    if (platform.supportsRewarded && this.rewardCoins > 0 && !this.rewardDoubled) {
      const doubleBtn = mkButton(t('Удвоить монеты за рекламу'), {
        height: 46, width: actionW, fontSize: fs(15), theme: BUTTON_STYLE.online,
      });
      // Та же пометка, что и на подсказке: игрок видит, что за кнопкой реклама.
      doubleBtn.addControl(this.mkAdBadge());
      doubleBtn.onPointerUpObservable.clear();
      doubleBtn.onPointerUpObservable.add(() => {
        void platform.showRewarded().then((ok) => {
          if (!ok) {
            this.toast(t('Не удалось показать рекламу'));
            return;
          }
          this.rewardDoubled = true;
          addCoins(this.rewardCoins);
          this.showWin();
        });
      });
      col.addControl(doubleBtn);
      extraH += 46 + winSpacing;
      extraChildren += 1;
    }
    // «Посмотреть стол»: закрыть оверлей и оставить финальный расклад
    // с плавающей кнопкой «Результат» (game.gd:2226-2237, 2268-2292)
    const peek = mkButton(t('Посмотреть стол'), { height: 44, width: actionW, fontSize: fs(15), theme: BUTTON_STYLE.deck });
    peek.onPointerUpObservable.clear();
    peek.onPointerUpObservable.add(() => {
      this.clearOverlays();
      this.showResultChip();
    });
    col.addControl(peek);
    if (this.onlineMode) {
      // Реванш: голосуют все живые люди. Пока кто-то не готов, кнопка
      // показывает счёт, после всех голосов сервер пришлёт новую партию.
      const rematch = mkButton(this.rematchLabel(), {
        height: 54, width: actionW, fontSize: fs(18), theme: BUTTON_STYLE.green,
      });
      rematch.name = 'rematchBtn';
      rematch.onPointerUpObservable.clear();
      rematch.onPointerUpObservable.add(() => {
        if (!this.rematchSent && !this.rematchGone) void this.requestRematch();
      });
      this.rematchBtn = rematch;
      this.syncRematchButton();
      col.addControl(rematch);
      // сетевая партия: покинуть комнату (место освобождается) и в лобби
      const back = mkButton(t('В меню'), { height: 54, width: actionW, fontSize: fs(18), theme: BUTTON_STYLE.green });
      back.onPointerUpObservable.clear();
      back.onPointerUpObservable.add(() => this.leaveToMenu());
      col.addControl(back);
    } else {
      const again = mkButton(t('Заново'), { height: 54, width: actionW, fontSize: fs(18), theme: BUTTON_STYLE.green });
      again.onPointerUpObservable.clear();
      // Новая партия — логическая пауза: сначала interstitial площадки,
      // затем запуск (действие выполняется всегда, даже без рекламы).
      again.onPointerUpObservable.add(() => this.withGameAd(() => this.host.replay(
        this.dailyGame ? 'daily' : this.matchMode,
      )));
      col.addControl(again);
      const back = mkButton(t('В меню'), { height: 46, width: actionW, fontSize: fs(16), theme: BUTTON_STYLE.blueOnline });
      back.onPointerUpObservable.clear();
      back.onPointerUpObservable.add(() => this.withGameAd(() => this.host.toMenu()));
      col.addControl(back);
    }
    const actionHeight = this.onlineMode ? 54 + 54 : 54 + 46;
    const childCount = 5;
    const winContentH = winnerH + 10 + 44 + actionHeight + extraH
      + winSpacing * (childCount - 1 + extraChildren);
    col.height = px(winContentH);
    if (winContentH <= winScrollH) {
      col.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      overlay.addControl(col);
    } else {
      const scroll = new ScrollViewer('winScroll');
      scroll.thickness = 0;
      scroll.barSize = 4;
      scroll.width = px(winW);
      scroll.height = px(winScrollH);
      scroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      scroll.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      overlay.addControl(scroll);
      scroll.addControl(col);
      enableSmoothScroll(scroll);
      col.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    }
  }

  // ===== реванш в сети =====

  private rematchLabel(): string {
    if (this.rematchGone) return t('Соперник вышел');
    const votes = this.rematchVotes.length;
    if (this.rematchNeeded >= 2 && (this.rematchSent || votes > 0)) {
      return t('Ждём · %d/%d', votes, this.rematchNeeded);
    }
    return t('Реванш');
  }

  /** Текст и доступность кнопки реванша (переживает пересборку экрана). */
  private syncRematchButton(): void {
    const btn = this.rematchBtn;
    if (!btn || !this.onlineMode) return;
    btn.textBlock!.text = this.rematchLabel();
    const disabled = this.rematchGone || this.rematchSent;
    btn.isEnabled = !disabled;
    btn.isHitTestVisible = !disabled;
    btn.alpha = disabled ? 0.6 : 1;
  }

  private async requestRematch(): Promise<void> {
    if (!this.onlineMode || !this.state?.finished || this.rematchSent || this.rematchGone) return;
    this.rematchSent = true;
    this.syncRematchButton();
    try {
      const msg = await this.host.gameApi().rematch();
      this.applyRematchState(msg);
    } catch (e) {
      const reason = e instanceof Error ? e.message : t('Не удалось начать реванш');
      // Сервер отвечает этой фразой, когда соперник уже покинул комнату.
      if (reason.includes('Соперник вышел')) this.rematchGone = true;
      else this.rematchSent = false;
      this.toast(reason);
      this.syncRematchButton();
    }
  }

  /** Счёт голосов за реванш с сервера (вещание или ответ на свой голос). */
  applyRematchState(msg: RematchStateMsg): void {
    if (!this.onlineMode) return;
    const votes = Array.isArray(msg.votes)
      ? msg.votes.filter((s) => Number.isInteger(s) && s >= 0)
      : [];
    this.rematchVotes = votes;
    this.rematchNeeded = Math.max(0, Number(msg.needed) || 0);
    this.rematchSent = Number.isInteger(msg.you) && msg.you >= 0 && votes.includes(msg.you);
    if (this.rematchNeeded < 2) this.rematchGone = true;
    this.syncRematchButton();
  }

  /** Комната закрылась, пока игрок смотрел итог: реванш невозможен. */
  onRoomGone(): void {
    if (!this.onlineMode || this.leavingToMenu || !this.state?.finished) return;
    this.rematchGone = true;
    this.syncRematchButton();
    this.toast(t('Соперник вышел из комнаты'));
  }

  // Сервер остаётся источником истины: площадочный SDK (Яндекс или GamePush)
  // получает только значение wins из board.list после подтверждённой сетевой
  // победы. Локальные результаты и переданные клиентом очки не отправляем.
  private reportPlatformWins(): void {
    const platformId = platform.id;
    const supportsWins = platformId === 'yandex' || platformId === 'gamepush';
    if (this.platformScoreReported || !this.onlineMode || !supportsWins
      || !this.state || this.state.winner !== this.state.local_seat) return;
    this.platformScoreReported = true;
    void this.host.gameApi().boardList().then((board) => {
      if (board.me && Number.isFinite(board.me.wins)) {
        return platform.reportLeaderboardScore('wins', Math.max(0, board.me.wins));
      }
      return false;
    }).catch(() => false);
  }

  // Плавающая кнопка «Результат» после «Посмотреть стол».
  private showResultChip(): void {
    const chip = mkButton(t('Результат'), { height: 44, width: 150, fontSize: fs(15), theme: BUTTON_STYLE.blueOnline });
    chip.name = 'resultChip';
    chip.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    chip.verticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
    chip.left = px(-12);
    chip.top = px(-12);
    chip.zIndex = 840;
    chip.onPointerUpObservable.clear();
    chip.onPointerUpObservable.add(() => this.showWin());
    this.popups.addControl(chip);
  }

  refresh(): void {
    if (!this.state) return;
    // идёт полёт из очереди презентаций: пересборка убила бы виды и
    // полёт оборвался бы — откладываем (game.gd _refresh_pending)
    if (this.onlineMode && this.flightActive) {
      this.refreshPending = true;
      return;
    }
    const before = this.captureTileSnapshots();
    const ts = tileSize();
    const deckLabel = t('Колода: %d', this.state.tilesLeftInDeck());
    setDeckLabel(this.deckBtn, deckLabel);
    this.deckBtn.width = px(Math.max(108, Math.ceil(measureTextWidth(deckLabel, fs(15))) + 26));
    this.deckBtn.fontSize = fs(15);
    this.deckBtn.textBlock!.fontSize = fs(15);
    this.syncTopBar();
    this.rebuildChips();
    if (this.state.turn_placed.length > this.maxTurnTiles) {
      this.maxTurnTiles = this.state.turn_placed.length;
    }
    this.updateModePill();
    // Новый ход — сбрасываем счётчик наград за комбинации этого хода.
    if (this.state.turn_placed.length === 0) this.rowCoinAwards.clear();
    // Ход сменился — плавно подводим ряд чипов к активному игроку.
    if (this.state.current !== this.lastChipSeat) {
      this.lastChipSeat = this.state.current;
      this.scrollChipsToSeat(this.state.current);
    }
    // Бейджи переезжают от прежних фишек к новым: пересборка не должна
    // гасить «галочки» ни на кадр (иначе ряд мигает при каждой выкладке).
    this.inheritFigs = new Map<number, TileFigure>();
    for (const r of this.rowFigs) for (const f of r.figures) this.inheritFigs.set(f.face.id, f);
    for (const f of this.handFigs) this.inheritFigs.set(f.face.id, f);
    this.rebuildRows(ts);
    this.rebuildHand();
    this.inheritFigs = null;
    this.updateActionRow();
    // Пустой ряд, созданный кнопкой, живёт только в свой ход: иначе он
    // остался бы невидимым в состоянии стола после передачи хода.
    if (!this.state.myTurn() || this.currentPlayerIsBot()) {
      if (this.openRowId >= 0) {
        const row = this.state.rowById(this.openRowId);
        if (row && row.tiles.length === 0) this.state.removeRow(row);
        this.openRowId = -1;
      }
    } else if (this.openRowId >= 0 && !this.state.rowById(this.openRowId)) {
      this.openRowId = -1;
    }
    this.updateHandToolbar();
    // В сети чужой ход показывает очередь презентаций, а не общий дифф.
    // myTurn здесь уже может быть true, потому что сервер переключил ход на
    // нас после ответа бота; turn_placed отличает нашу локальную выкладку от
    // только что подтверждённого чужого хода.
    const localOnlineEdit = this.onlineMode && this.state.myTurn()
      && this.state.turn_placed.length > 0;
    if (!this.onlineMode || localOnlineEdit) this.animateTileTransitions(before);
  }

  private captureTileSnapshots(): Map<number, TileSnapshot> {
    const snapshots = new Map<number, TileSnapshot>();
    const slots = this.tileSlotKeys();
    const collect = (f: TileFigure, rowId?: number): void => {
      // Скрытые на время полёта фишки не годятся как «исходное» положение:
      // их rect уже стоит на конечном месте, и новый призрак стартовал бы
      // поверх уже стоящей карточки.
      if (f.root.alpha <= 0.05) return;
      const rect = rectOf(f.root);
      if (rect.w > 0 && rect.h > 0) {
        snapshots.set(f.face.id, {
          face: f.face,
          rect,
          slot: slots.get(f.face.id),
          rowId,
          faceDown: f.faceDown,
        });
      }
    };
    for (const row of this.rowFigs) {
      if (!row.hintZone) for (const f of row.figures) collect(f, row.rowId);
    }
    for (const f of this.handFigs) collect(f);
    return snapshots;
  }

  // Слот визуального layout. Сравнение до/после позволяет ещё ДО кадра
  // Babylon спрятать только действительно перемещаемые фишки, не моргая
  // неизменившимися рядами и рукой.
  private tileSlotKeys(): Map<number, string> {
    const slots = new Map<number, string>();
    const rows = this.rowFigs.filter((r) => !r.hintZone);
    for (const row of rows) {
      for (let i = 0; i < row.figures.length; i += 1) {
        slots.set(row.figures[i].face.id,
          `row:${row.rowId}:${i}:${row.lineOf[i] ?? 0}`);
      }
    }
    for (let i = 0; i < this.handFigs.length; i += 1) {
      slots.set(this.handFigs[i].face.id, `hand:${i}`);
    }
    return slots;
  }

  // Ряд считаем переставленным только если изменился относительный порядок
  // старых рядов. Добавление/удаление ряда само по себе не должно запускать
  // анимацию для всех рядов ниже него.
  private reorderedRowIds(before: Map<number, TileSnapshot>): Set<number> {
    const previousOrder = [...new Set(
      [...before.values()]
        .map((snapshot) => snapshot.rowId)
        .filter((rowId): rowId is number => rowId !== undefined),
    )];
    const currentOrder = this.rowFigs.filter((row) => !row.hintZone).map((row) => row.rowId);
    const oldRows = new Set(previousOrder);
    const newRows = new Set(currentOrder);
    const oldCommonOrder = previousOrder.filter((rowId) => newRows.has(rowId));
    const newCommonOrder = currentOrder.filter((rowId) => oldRows.has(rowId));
    const reordered = new Set<number>();
    for (let i = 0; i < oldCommonOrder.length; i += 1) {
      if (oldCommonOrder[i] !== newCommonOrder[i]) {
        reordered.add(oldCommonOrder[i]);
        if (newCommonOrder[i] !== undefined) reordered.add(newCommonOrder[i]);
      }
    }
    return reordered;
  }

  private currentTileFigures(): Map<number, TileFigure> {
    const figures = new Map<number, TileFigure>();
    for (const row of this.rowFigs) for (const f of row.figures) figures.set(f.face.id, f);
    for (const f of this.handFigs) figures.set(f.face.id, f);
    return figures;
  }

  private animateTileTransitions(before: Map<number, TileSnapshot>): void {
    if (before.size === 0 && this.flightOrigins.size === 0) {
      this.priorityFlightId = -1;
      return;
    }
    const requestId = ++this.layoutAnimationId;
    // Забираем «главную» фишку шага бота: она полетит первой и без задержки.
    const priorityId = this.priorityFlightId;
    this.priorityFlightId = -1;
    const figures = this.currentTileFigures();
    const origins = new Map(this.flightOrigins);
    this.flightOrigins.clear();
    const slots = this.tileSlotKeys();
    const reorderedRows = this.reorderedRowIds(before);
    const pending: { source: TileSnapshot; target: TileFigure; ghost: TileFigure; fade: boolean }[] = [];
    // Взятие из колоды: пока в центре висит крупная карточка, не гоняем
    // тенями всю руку из-за пересортировки — иначе вокруг неё одновременно
    // летает десяток фишек и «взятие» теряется. Остальные просто встают
    // на новые места сразу.
    const skipReorder = this.drawRevealCount > 0;

    // Сначала определяем только реально сдвинувшиеся слоты и прячем их
    // синхронно с refresh. Иначе Babylon успевал один кадр показать новые
    // координаты, после чего плитки дёргались обратно к точке старта.
    for (const [id, target] of figures) {
      const origin = origins.get(id);
      const previous = before.get(id);
      if (!origin && (!previous || (
        previous.slot === slots.get(id)
        && (previous.rowId === undefined || !reorderedRows.has(previous.rowId))
      ))) continue;
      if (skipReorder && !origin) continue;
      const source = origin ?? previous;
      if (!source) continue;
      target.hideBadgeForFlight();
      target.root.alpha = 0;
      const ghost = this.createFlightGhost(source, target);
      pending.push({ source, target, ghost, fade: !!origin });
    }
    if (pending.length === 0) return;

    let layoutFrames = 0;
    const finish = (): void => {
      for (const p of pending) {
        p.ghost.disposeBadge();
        if (p.ghost.root.parent) p.ghost.root.parent.removeControl(p.ghost.root);
        p.target.root.alpha = p.target.rgbaAlpha;
        p.target.revealBadge();
      }
    };
    const launch = (): void => {
      if (requestId !== this.layoutAnimationId || !this.running) {
        finish();
        return;
      }
      const ready = pending.every((p) => rectOf(p.target.root).w > 0 && rectOf(p.target.root).h > 0);
      if (!ready && layoutFrames < 3) {
        layoutFrames += 1;
        window.requestAnimationFrame(launch);
        return;
      }
      const flights: Array<{
        p: (typeof pending)[number];
        to: { x: number; y: number; w: number; h: number };
        duration: number;
      }> = [];
      for (const p of pending) {
        if (requestId !== this.layoutAnimationId || !this.running) {
          finish();
          return;
        }
        const to = rectOf(p.target.root);
        const dist = to.w > 0 && to.h > 0
          ? Math.hypot(to.x - p.source.rect.x, to.y - p.source.rect.y)
          : 0;
        if (to.w <= 0 || to.h <= 0 || dist < 2) {
          p.ghost.disposeBadge();
          if (p.ghost.root.parent) p.ghost.root.parent.removeControl(p.ghost.root);
          p.target.root.alpha = p.target.rgbaAlpha;
          p.target.revealBadge();
          continue;
        }
        flights.push({
          p,
          to,
          duration: Math.round(Math.max(240, Math.min(460, dist / 0.9))),
        });
      }
      if (flights.length === 0) return;
      // Главная фишка шага — первой: planFlights даёт нулевую задержку
      // только первому перелёту, остальные разводит дугами/задержками.
      if (priorityId >= 0) {
        const index = flights.findIndex(({ p }) => p.source.face.id === priorityId);
        if (index > 0) flights.unshift(flights.splice(index, 1)[0]);
      }
      const ts = tileSize();
      // Та же защита, что и у сетевой анимации: одновременные перелёты
      // разводим дугами/задержками, чтобы карточки не вставали друг в друга.
      const timings = planFlights(
        flights.map(({ p, to, duration }) => ({ from: p.source.rect, to, duration })),
        { duration: 300, gap: 0, maxBend: Math.max(ts.y * 1.6, 70), maxDelay: LOCAL_FLIGHT_MAX_DELAY_MS },
      );
      flights.forEach(({ p, to }, index) => {
        const timing = timings[index];
        const run = (): void => {
          if (requestId !== this.layoutAnimationId || !this.running) {
            p.ghost.disposeBadge();
            if (p.ghost.root.parent) p.ghost.root.parent.removeControl(p.ghost.root);
            p.target.root.alpha = p.target.rgbaAlpha;
            p.target.revealBadge();
            return;
          }
          this.playTileFlight(p.source, p.target, to, {
            duration: timing.duration,
            bend: timing.bend,
            fromScale: 1,
            fromAlpha: p.fade ? 0 : p.target.rgbaAlpha,
          }, p.ghost);
        };
        if (timing.delay > 0) window.setTimeout(run, timing.delay);
        else run();
      });
    };
    window.requestAnimationFrame(launch);
  }

  private playTileFlight(
    source: TileSnapshot,
    target: TileFigure,
    to: { x: number; y: number; w: number; h: number },
    opts: { duration?: number; fromScale?: number; fromAlpha?: number; bend?: number } = {},
    existingGhost?: TileFigure,
    onComplete?: () => void,
  ): void {
    target.hideBadgeForFlight();
    target.root.alpha = 0;
    const ghost = existingGhost ?? this.createFlightGhost(source, target);
    const root = ghost.root;

    const duration = opts.duration ?? 240;
    const fromScale = opts.fromScale ?? 1;
    const fromAlpha = opts.fromAlpha ?? 1;
    const bend = opts.bend ?? 0;
    const endAlpha = target.rgbaAlpha;
    root.scaleX = fromScale;
    root.scaleY = fromScale;
    root.alpha = fromAlpha;
    // Дуга: горизонтальные перелёты уводим вверх/вниз, вертикальные — вбок.
    // Встречные призраки расходятся и не закрывают друг друга.
    const fromX = source.rect.x;
    const fromY = source.rect.y;
    const dx = to.x - fromX;
    const dy = to.y - fromY;
    const horizontal = Math.abs(dx) >= Math.abs(dy);
    const nx = horizontal ? 0 : 1;
    const ny = horizontal ? 1 : 0;
    const start = performance.now();
    const step = (now: number): void => {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - progress) ** 3;
      // Синусоида: в начале/конце ровно в слотах, в середине — максимальный
      // боковой отступ. Так дуга быстро уводит карточку с чужой траектории.
      const wave = bend === 0 ? 0 : Math.sin(Math.PI * eased) * bend;
      root.left = px(Math.round(fromX + dx * eased + nx * wave));
      root.top = px(Math.round(fromY + dy * eased + ny * wave));
      const scale = fromScale + (1 - fromScale) * eased;
      root.scaleX = scale;
      root.scaleY = scale;
      // как Godot: проявление за 0.76 длительности полёта (SINE ease-out)
      const fade = Math.min(1, progress / 0.76);
      root.alpha = fromAlpha + (endAlpha - fromAlpha) * (1 - (1 - fade) ** 2);
      if (progress < 1) {
        window.requestAnimationFrame(step);
        return;
      }
      ghost.disposeBadge();
      if (root.parent) root.parent.removeControl(root);
      target.root.alpha = endAlpha;
      // Бейдж возвращаем сразу, без пустого кадра до следующего tick'а.
      target.revealBadge();
      onComplete?.();
    };
    window.requestAnimationFrame(step);
  }

  private createFlightGhost(source: TileSnapshot, target: TileFigure): TileFigure {
    // Копируем все метки, включая draft: иначе зелёная рамка пропадает
    // во время полёта. Бейдж живёт в отдельном слое над flightLayer.
    // Если источник — скрытая фишка (рука бота), призрак тоже летит
    // рубашкой вверх, чтобы игрок не увидел число на мгновение.
    const ghost = new TileFigure(
      source.face,
      source.faceDown === true,
      target.flightMarks(),
      tileSize(),
      this.badgeLayer,
      target.badgeShown(),
    );
    const root = ghost.root;
    root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    root.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    root.left = px(Math.round(source.rect.x));
    root.top = px(Math.round(source.rect.y));
    this.flightZ = this.flightZ >= 2000 ? 680 : this.flightZ + 1;
    root.zIndex = this.flightZ;
    root.isPointerBlocker = false;
    root.alpha = target.rgbaAlpha;
    this.flightLayer.addControl(root);
    return ghost;
  }

  relayout(): void {
    if (this.state && this.running) {
      this.syncTopBar();
      const tableW = Math.max(200, viewWidth() - SIDE_PAD * 2);
      const matH = this.tableHeightPx();
      this.tableBox.width = px(tableW);
      this.tableBox.height = px(matH);
      this.tableMat.source = tableMatTexture(tableTheme(), tableW, matH, TABLE_INSET);
      this.rowsScroll.width = px(Math.max(160, tableW - TABLE_INSET * 2));
      this.rowsScroll.height = px(Math.max(48, matH - TABLE_INSET * 2));
      this.handPanel.width = px(Math.max(180, viewWidth() - SIDE_PAD * 2));
      this.updateHandRack();
      if (this.handToolbar) this.handToolbar.width = px(Math.max(180, viewWidth() - SIDE_PAD * 2));
      const bw = this.bottomButtonWidth();
      this.undoBtn.width = px(bw);
      this.bottomBtn.width = px(bw);
      this.refresh();
    }
  }

  private rebuildChips(): void {
    this.chipsRow.clearControls();
    for (let i = 0; i < this.state!.playerCount(); i += 1) {
      // в сети имена из GAME_VIEW (настройки — только для офлайна);
      // счётчик руки — с оверрайдом (чужие руки тайлами неизвестны)
      const chipName = this.state!.playerName(i);
      const handN = this.state!.handSize(i);
      const isCur = i === this.highlightSeat();
      // своя незавершённая раскладка в свой ход — «ваш ход»
      const myTurnNow = this.state!.myTurn() && this.state!.turn_placed.length > 0;
      const isYou = i === this.state!.local_seat;
      const isBot = !!this.state!.players[i].is_bot;
      let chipText = `${isCur ? '▶ ' : ''}${chipName}`;
      if (isYou) chipText += t(' · вы');
      if (isBot) chipText += t(' · бот');
      if (isYou && myTurnNow) chipText += t(' · ваш ход');
      else if (isCur && !isYou) chipText += t(' · ходит');
      if (handN > 0) chipText += ` · ${handN}`;
      if (this.matchMode !== 'classic' && !this.onlineMode) {
        chipText += ` · ${this.state!.scores[i] ?? 0}`;
        if (this.matchMode === 'quick') {
          const mult = this.state!.comboMultiplier(i);
          if (mult > 1) chipText += ` · x${mult % 1 === 0 ? mult : mult.toFixed(1)}`;
        }
      }
      if (!this.state!.isConnectedPlayer(i) && !isBot) chipText += t(' · нет связи');
      const drew = i === this.drewSeat;
      const drawTagH = drew ? Math.max(22, Math.min(38, Math.ceil(fs(11) * 1.5))) : 0;
      const drawTagW = drew ? Math.max(40, Math.ceil(measureTextWidth('+1', fs(11), true)) + 28) : 0;
      const chipWidth = Math.max(140, Math.ceil(measureTextWidth(chipText, fs(11))) + 56 + (drew ? drawTagW + 8 : 0));

      const chip = new Container('chip');
      chip.width = px(chipWidth);
      // Высота с запасом под масштаб текста: при клипе по краям у текста
      // срезались верхние/нижние пиксели глифов.
      chip.height = px(40);
      chip.clipChildren = true;
      const fill = new Rectangle('chipFill');
      fill.cornerRadius = 8;
      fill.thickness = 1;
      fill.color = isCur ? '#FFD54F' : (drew ? '#FFB300' : '#ffffff30');
      fill.background = isCur ? '#FFD54F33' : (drew ? '#FFB30020' : '#ffffff12');
      fill.width = '100%';
      fill.height = '100%';
      fill.isHitTestVisible = false;
      chip.addControl(fill);
      // Аватар игрока/бота: у ботов — свой персонаж по уровню сложности.
      const avatarLevel = this.dailyGame ? DAILY_BOT_LEVEL : loadSettings().bot_level;
      const avatarId = isBot ? botAvatarId(i, avatarLevel) : 'guest';
      const av = new GuiImage('chipAvatar', avatarTexture(avatarId));
      av.width = px(30);
      av.height = px(30);
      av.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
      av.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      av.left = px(5);
      av.isHitTestVisible = false;
      av.isPointerBlocker = false;
      chip.addControl(av);
      const label = mkLabel(chipText, {
        fontSize: fs(11), color: isCur ? SKIN.gold : '#ffffffB0',
        width: chipWidth - 46 - (drew ? drawTagW + 8 : 0), height: 40, hAlign: 'left', noWrap: true,
      });
      label.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
      label.left = px(40);
      chip.addControl(label);
      if (drew) {
        // Янтарный бейдж «рубашка +1»: взятие видно у любого игрока и не
        // теряется в мелком хвосте текста.
        const tag = new Rectangle('chipDrawTag');
        tag.width = px(drawTagW);
        tag.height = px(drawTagH);
        tag.cornerRadius = 6;
        tag.background = '#FFB300';
        tag.thickness = 0;
        tag.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
        tag.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        tag.left = px(-5);
        tag.isHitTestVisible = false;
        tag.isPointerBlocker = false;
        chip.addControl(tag);
        const tileIcon = new GuiImage('chipDrawTile', menuIconTexture('cards', '#3A2A00', 32));
        tileIcon.width = px(13);
        tileIcon.height = px(13);
        tileIcon.stretch = GuiImage.STRETCH_FILL;
        tileIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
        tileIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        tileIcon.left = px(5);
        tileIcon.isHitTestVisible = false;
        tag.addControl(tileIcon);
        const plusLab = mkLabel('+1', {
          color: '#3A2A00', fontSize: fs(11), width: px(drawTagW - 20), height: drawTagH,
          align: 'center', hAlign: 'right', vAlign: 'center', noWrap: true,
        });
        plusLab.fontWeight = 'bold';
        plusLab.left = px(-4);
        plusLab.isHitTestVisible = false;
        tag.addControl(plusLab);
      }
      this.chipsRow.addControl(chip);
    }
  }

  // === рендер стола/руки ===
  // Ряды выкладываются компактными «дорожками» на сукне и переносятся
  // на следующую линию, когда не помещаются по ширине. Ряд больше не
  // растягивается на весь экран — блок обнимает свои фишки.
  private rebuildRows(ts: { x: number; y: number }): void {
    // Небольшой отступ от деревянной рамы: ряды (и поле нового ряда)
    // не должны упираться в левый край сукна.
    const PAD_X = 12;
    const maxW = Math.max(140, this.tableContentW() - PAD_X * 2);
    this.rowsInner.clearControls();
    this.rowFigs = [];
    const rows: RowFig[] = [];
    let tableIdx = 0;
    for (const row of this.state!.table) {
      const emptyOpen = row.tiles.length === 0 && row.id === this.openRowId;
      if (row.tiles.length === 0 && !emptyOpen) { tableIdx += 1; continue; }
      // серверная подсветка идёт по ИНДЕКСУ в table (engine: errors[].row)
      const fig = this.makeRowBlock(row.id, row.tiles, ts, maxW, this.serverErrorRows.has(tableIdx), emptyOpen);
      tableIdx += 1;
      rows.push(fig);
    }
    if (rows.length === 0) {
      // Подсказка не должна расти вместе с максимальным кеглем: на телефоне
      // стол низкий, и три строки упирались в его нижний край.
      const hintFont = fsCapped(14, 1);
      const hintW = maxW - 12;
      const hintText = t('Перетащите фишки из руки на стол');
      const hintH = Math.max(30, Math.ceil(estimateWrappedTextHeight(hintText, hintW, hintFont)));
      const hint = mkLabel(hintText, {
        fontSize: hintFont, color: '#FFFFFFB0', width: hintW, height: hintH,
        align: 'center', hAlign: 'center', vAlign: 'top', noWrap: false,
      });
      hint.isHitTestVisible = false;
      hint.top = px(10);
      this.rowsInner.addControl(hint);
      this.rowsInner.height = px(Math.max(70, 10 + hintH + 10));
      this.clampTableScroll();
      return;
    }
    const gapX = 10;
    const gapY = 10;
    const plusSize = Math.max(28, Math.round(fsCapped(14, 1) * 1.9));
    // Поток стола: карточки рядов и небольшие «+» между соседними рядами.
    // Плюс вставляет пустой ряд именно в это место, не заставляя искать кнопку.
    type TableFlowItem = { fig: RowFig; w: number; h: number } | {
      plus: Control; afterRowId: number; w: number; h: number;
    };
    const flow: TableFlowItem[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (i > 0) {
        const ctrl = this.makeRowPlus(rows[i - 1].rowId, plusSize);
        flow.push({ plus: ctrl, afterRowId: rows[i - 1].rowId, w: plusSize, h: plusSize });
      }
      flow.push({ fig: rows[i], w: rows[i].w, h: rows[i].h });
    }
    // Сначала раскладываем элементы по линиям, затем центрируем каждую линию
    // по сукну: короткая линия стоит по центру, а не прижимается влево.
    const lines: { items: TableFlowItem[]; w: number }[] = [];
    let cur: TableFlowItem[] = [];
    let curW = 0;
    for (const item of flow) {
      const add = cur.length > 0 ? gapX + item.w : item.w;
      if (cur.length > 0 && curW + add > maxW) {
        lines.push({ items: cur, w: curW });
        cur = [item];
        curW = item.w;
      } else {
        cur.push(item);
        curW += add;
      }
    }
    if (cur.length > 0) lines.push({ items: cur, w: curW });

    let y = 8;
    let bottom = 8;
    for (const line of lines) {
      let x = PAD_X + Math.max(0, Math.round((maxW - line.w) / 2));
      let lineH = 0;
      for (const item of line.items) lineH = Math.max(lineH, item.h);
      for (const item of line.items) {
        if ('fig' in item) {
          item.fig.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
          item.fig.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
          item.fig.root.left = px(x);
          item.fig.root.top = px(y);
          this.rowsInner.addControl(item.fig.root);
          this.rowFigs.push(item.fig);
        } else {
          // «+» стоит по центру линии — между рядами, а не под ними.
          item.plus.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
          item.plus.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
          item.plus.left = px(x);
          item.plus.top = px(y + Math.round((lineH - item.h) / 2));
          this.rowsInner.addControl(item.plus);
        }
        x += item.w + gapX;
      }
      bottom = y + lineH;
      y += lineH + gapY;
    }
    this.rowsInner.height = px(bottom + 10);
    this.clampTableScroll();
  }

  // Кнопка «+» между рядами: создаёт пустой ряд сразу после указанного.
  private makeRowPlus(afterRowId: number, size: number): Control {
    const btn = mkButton('+', {
      height: size,
      width: size,
      fontSize: Math.max(16, Math.round(size * 0.62)),
      corner: Math.round(size / 2),
      theme: { bg: '#2E7D32', hover: '#388E3C', press: '#1B5E20', border: '#ffffff44' },
    });
    btn.name = 'rowPlus';
    btn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    btn.onPointerUpObservable.clear();
    btn.onPointerUpObservable.add(() => this.onInsertRowAfter(afterRowId));
    return btn;
  }

  private onInsertRowAfter(rowId: number): void {
    if (!this.state || !this.running || this.state.finished || !this.state.myTurn()) return;
    const at = this.state.table.findIndex((row) => row.id === rowId);
    if (at < 0) return;
    const row = this.state.addRowAt(at + 1);
    this.openRowId = row.id;
    play('click');
    this.refresh();
  }

  // Не даём уехать за пределы содержимого: после пересборки высота меняется,
  // и старое значение полосы могло оставить стол пустым.
  private clampTableScroll(): void {
    const sc = this.rowsScroll as unknown as {
      _verticalBar?: { value: number };
      _clientHeight?: number;
    };
    const bar = sc._verticalBar;
    if (!bar) return;
    const content = this.rowsInner.heightInPixels;
    const view = sc._clientHeight;
    if (!Number.isFinite(content)) return;
    // Пока ScrollViewer не разложен, clientHeight неизвестен: ничего не трогаем,
    // иначе Babylon запишет в позицию окна NaN и стол опустеет.
    if (typeof view !== 'number' || !Number.isFinite(view)) return;
    if (content <= view + 1) {
      if (bar.value !== 0) bar.value = 0;
    } else {
      const next = Math.max(0, Math.min(1, Number.isFinite(bar.value) ? bar.value : 0));
      if (next !== bar.value) bar.value = next;
    }
    this.repairTableScrollWindow();
  }

  /**
   * Babylon GUI считает позицию окна как value * (client - content) и пишет
   * результат в window.top. Если в этот момент размеры ещё не посчитаны,
   * получается «NaNpx», и стол рисуется пустым (все ряды исчезают). Чиним
   * явно по известной высоте содержимого.
   */
  private repairTableScrollWindow(): void {
    const sc = this.rowsScroll as unknown as {
      _window?: {
        top: string;
        left: string;
        _currentMeasure?: { left: number; top: number };
      };
      _verticalBar?: { value: number };
      _clientHeight?: number;
    };
    const win = sc._window;
    const m = win?._currentMeasure;
    if (!win || !m) return;
    if (Number.isFinite(m.left) && Number.isFinite(m.top)) return;
    const view = sc._clientHeight;
    const content = this.rowsInner.heightInPixels;
    if (typeof view !== 'number' || !Number.isFinite(view) || !Number.isFinite(content)) return;
    const raw = sc._verticalBar?.value;
    const value = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw as number)) : 0;
    win.left = px(0);
    win.top = px(-Math.max(0, content - view) / measureScale() * value);
    m.left = 0;
    m.top = 0;
  }

  private makeRowBlock(
    rowId: number,
    tiles: TileFace[],
    ts: { x: number; y: number },
    maxW: number,
    serverInvalid = false,
    emptyOpen = false,
  ): RowFig {
    const pad = 8;
    const gap = flowGap(ts);
    const innerMax = Math.max(80, maxW - pad * 2);
    const hostC = new Container('rowBlock');
    hostC.clipChildren = false;
    const valid = !emptyOpen && tiles.length > 0 && validateRow(tiles).ok;
    const invalid = !emptyOpen && tiles.length >= 3 && !validateRow(tiles).ok;
    const invalidNow = invalid || (serverInvalid && !emptyOpen);
    const border = emptyOpen
      ? '#FFD54F'
      : invalidNow
        ? '#FF5252'
        : valid
          ? '#58C36A'
          : '#FFC107';
    const laneBg = invalidNow
      ? 'rgba(229,57,53,0.22)'
      : valid
        ? 'rgba(67,160,71,0.14)'
        : tableTheme().lane;
    // Дорожка на сукне: тёмная выемка с цветной рамкой статуса.
    const block = softPanel({
      bg: laneBg,
      border,
      thickness: invalidNow || valid ? 3 : 2,
      corner: 12,
    });
    block.root.width = '100%';
    block.root.height = '100%';
    hostC.addControl(block.root);

    const root = hostC;
    const host = new Container('rowHost');
    host.clipChildren = false;
    host.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    host.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    root.addControl(host);

    const fig: RowFig = {
      rowId,
      root,
      fill: block.fill,
      host,
      figures: [],
      items: [],
      lineOf: [],
      hintZone: false,
      w: 0,
      h: 0,
      caret: new Rectangle('dropCaret'),
      empty: emptyOpen,
      baseBorder: border,
      baseBg: laneBg,
      baseThickness: invalidNow || valid ? 3 : 2,
    };

    if (emptyOpen) {
      const laneW = Math.min(innerMax, ts.x * 3 + gap * 2 + pad * 2);
      const laneH = ts.y + pad * 2;
      root.width = px(laneW);
      root.height = px(laneH);
      host.width = px(laneW - pad * 2);
      host.height = px(ts.y);
      const lab = mkLabel(t('Положите сюда число'), {
        fontSize: fs(13), color: '#FFE08AA0', width: laneW - pad * 2, height: ts.y,
        align: 'center', hAlign: 'center', vAlign: 'center',
      });
      lab.isHitTestVisible = false;
      host.addControl(lab);
      fig.w = laneW;
      fig.h = laneH;
      fig.caret.width = px(4);
      fig.caret.height = px(ts.y);
      fig.caret.background = '#FFD54F';
      fig.caret.thickness = 0;
      fig.caret.cornerRadius = 2;
      fig.caret.isHitTestVisible = false;
      fig.caret.isVisible = false;
      host.addControl(fig.caret);
      return fig;
    }

    let marks: TileMarks[] = tiles.map((_tl, i) => this.markFor({ kind: 'row', rowId, index: i }));
    for (let i = 0; i < tiles.length; i += 1) {
      // Чужой черновик помечается как draft: полупрозрачность, жирная
      // зелёная рамка и галочка в углу (game.gd get_tile_marks:3062-3072).
      const m: TileMarks = { ...(marks[i] ?? {}) };
      if (this.draftNewIds.has(tiles[i].id)) m.draft = true;
      if (invalidNow) m.invalid = true;
      const f = new TileFigure(tiles[i], false, m, ts, this.badgeLayer, false, this.inheritFigs?.get(tiles[i].id) ?? null);
      this.wireDrag(f, { kind: 'row', rowId, index: i });
      fig.figures.push(f);
      fig.items.push({ root: f.root, width: ts.x, height: ts.y });
    }
    const naturalW = tiles.length * ts.x + Math.max(0, tiles.length - 1) * gap;
    const hostW = Math.min(naturalW, innerMax);
    host.width = px(hostW);
    const laid = layoutFlow(host, fig.items, hostW, gap);
    fig.lineOf = laid.lineOf;
    host.height = px(laid.totalHeight);
    // Ширина дорожки — по фактической ширине фишек (перенос учитывается).
    const laneW = Math.min(innerMax, laid.lines > 1 ? hostW : Math.max(hostW, ts.x * 3 + gap * 2)) + pad * 2;
    root.width = px(laneW);
    root.height = px(laid.totalHeight + pad * 2);

    fig.caret.width = px(4);
    fig.caret.height = px(ts.y);
    fig.caret.background = '#FFD54F';
    fig.caret.thickness = 0;
    fig.caret.cornerRadius = 2;
    fig.caret.isHitTestVisible = false;
    fig.caret.isVisible = false;
    fig.caret.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    fig.caret.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    host.addControl(fig.caret);

    fig.w = laneW;
    fig.h = laid.totalHeight + pad * 2;
    return fig;
  }

  private markFor(src: TileSrc): TileMarks {
    const marks: TileMarks = {};
    if (!this.state) return marks;
    if (src.kind !== 'row') return marks;
    const row = this.state.rowById(src.rowId);
    if (!row) return marks;
    const tile = row.tiles[src.index];
    if (!tile) return marks;
    // Ход бота не помечаем как «свою» выкладку: зелёные рамки и
    // полупрозрачность — только для хода человека. Но фишки, выложенные
    // ботом в ЭТОМ ходу, получают и янтарную рамку, и галочку: иначе после
    // хода второго бота фишки обоих выглядели одинаково. Янтарная рамка
    // остаётся у прошлого хода, галочка — только у текущего.
    if (this.state.turn_placed.includes(tile)) {
      if (this.currentPlayerIsBot()) {
        marks.last = true;
        marks.drawn = true;
      } else {
        marks.draft = true;
      }
    } else if (this.state.last_turn_tile_ids.includes(tile.id)) marks.last = true;
    return marks;
  }

  // === сортировка руки и новый ряд ===
  private setHandSort(mode: HandSort): void {
    saveSettings({ hand_sort: mode });
    this.rebuildHand();
    this.updateHandToolbar();
    play('click');
  }

  private updateHandToolbar(): void {
    if (!this.sortColorBtn || !this.sortValueBtn || !this.newRowBtn) return;
    const mode = loadSettings().hand_sort;
    const active: ButtonTheme = { bg: '#2E7D32', hover: '#388E3C', press: '#1B5E20', border: '#ffffff44' };
    const idle: ButtonTheme = { bg: '#26303FCC', hover: '#46566D', press: '#1E2733', border: '#ffffff22' };
    rethemeButton(this.sortColorBtn, mode === 'color' ? active : idle);
    rethemeButton(this.sortValueBtn, mode === 'value' ? active : idle);
    const myTurn = !!this.state && this.running && !this.state.finished && this.state.myTurn();
    this.newRowBtn.isEnabled = myTurn;
    rethemeButton(this.newRowBtn, myTurn
      ? { bg: '#2E7D32', hover: '#388E3C', press: '#1B5E20', border: '#ffffff33' }
      : { bg: '#3A414A', hover: '#3A414A', press: '#3A414A', border: '#ffffff18' });
  }

  // Новый ряд создаётся ТОЛЬКО этой кнопкой: перетаскивание на стол
  // подбирает ближайший подходящий ряд и никогда не плодит ряды само.
  private onNewRow(): void {
    if (!this.state || !this.running || this.state.finished || !this.state.myTurn()) return;
    if (this.openRowId >= 0) {
      const row = this.state.rowById(this.openRowId);
      if (row && row.tiles.length === 0) {
        this.flashOpenRow();
        return;
      }
      this.openRowId = -1;
    }
    const row = this.state.addRow();
    this.openRowId = row.id;
    play('click');
    this.refresh();
    window.setTimeout(() => {
      try {
        // Прокручиваем к новому ряду только если стол действительно выше окна:
        // при коротком столе значение 1 сдвигало бы содержимое из вида.
        if (this.rowsScroll.verticalBar.isVisible) {
          scrollViewerByPixels(this.rowsScroll, 'vertical', 100000);
        }
      } catch {
        /* скролл ещё не готов — не критично */
      }
    }, 50);
  }

  // Короткая подсветка уже созданного пустого ряда.
  private flashOpenRow(): void {
    const fig = this.rowFigs.find((f) => f.rowId === this.openRowId);
    if (!fig) return;
    const r = rectOf(fig.root);
    const cx = r.x + r.w / 2;
    this.highlightDropTarget({ rowId: fig.rowId, index: 0, caretX: cx, rect: r, valid: true });
    window.setTimeout(() => this.clearDropHighlight(), 650);
  }

  private rebuildHand(): void {    this.handHost.clearControls();
    this.handFigs = [];
    if (!this.state) return;
    // В соло против ботов рука человека остаётся на экране и во время хода
    // бота: иначе лоток каждый ход превращался в синие рубашки.
    const humanSolo = !this.onlineMode && this.localStatsEligible && this.localStatsHumanSeat >= 0;
    const handSeat = humanSolo
      ? this.localStatsHumanSeat
      : this.onlineMode ? this.state.local_seat : this.state.current;
    const hand = this.state.players[handSeat]?.hand ?? this.state.hand();
    sortHandForDisplay(hand);
    // В сети внизу всегда наша рука, в офлайне — рука текущего игрока;
    // галочка ставится на фишку того места, которое её брало (а не того,
    // чей сейчас ход): взятие сразу передаёт ход дальше.
    const drawnTileId = this.drawMarks.get(handSeat) ?? null;
    // Когда ходит бот (офлайн), его руку игроку не показываем: фишки
    // лежат рубашкой вверх, без чисел.
    const faceDown = !this.onlineMode && !humanSolo && this.state.players[handSeat]?.is_bot === true;
    const ts = this.handTileSize();
    const items: FlowItem[] = [];
    for (let i = 0; i < hand.length; i += 1) {
      const face = hand[i];
      const f = new TileFigure(face, faceDown, {
        hint: this.hintTileIds.has(face.id),
        drawn: drawnTileId === face.id,
      }, ts, this.badgeLayer, false, this.inheritFigs?.get(face.id) ?? null);
      this.wireDrag(f, { kind: 'hand', rowId: -1, index: i });
      this.handFigs.push(f);
      items.push({ root: f.root, width: ts.x, height: ts.y });
    }
    // Ширина руки зависит от текущего размера поля: при смене разрешения её
    // нужно пересчитать, иначе раскладка центруется по старой ширине и фишки
    // уезжают в сторону и обрезаются.
    this.handPanel.width = px(Math.max(180, viewWidth() - SIDE_PAD * 2));
    this.handHost.width = px(this.handAvailW());
    // Перенос строк: фишки раскладываются рядами по доступной ширине.
    const laid = layoutFlow(this.handHost, items, this.handAvailW(), flowGap(ts));
    this.handHost.height = px(Math.max(ts.y, laid.totalHeight));
    const handH = laid.totalHeight + 26;
    this.handPanel.height = px(handH);
    this.updateHandRack();
    // Стол забирает весь остаток под фактическую высоту руки: рука всегда
    // видна целиком, а стол скроллится.
    if (this.rowsScroll && this.tableBox) {
      const tableW = Math.max(200, viewWidth() - SIDE_PAD * 2);
      const matH = Math.max(
        OfflineGame.MIN_TABLE_H,
        Math.floor(viewHeight() - this.fixedVSpace() - handH),
      );
      this.tableBox.height = px(matH);
      this.tableMat.source = tableMatTexture(tableTheme(), tableW, matH, TABLE_INSET);
      this.rowsScroll.height = px(Math.max(48, matH - TABLE_INSET * 2));
    }
  }

  // Базовый фон кнопки: Babylon в disabled рисует disabledColor, но простой
  // возврат isEnabled=true может оставить чужой hover-фон — восстанавливаем.
  private btnBaseBg = new Map<Button, string>();

  private setBtnEnabled(b: Button, on: boolean): void {
    if (!this.btnBaseBg.has(b)) this.btnBaseBg.set(b, String(b.background ?? ''));
    if (b.isEnabled === on) return;
    b.isEnabled = on;
    b.disabledColor = '#FFFFFF1F';
    if (on) b.background = this.btnBaseBg.get(b) as string;
    if (b.textBlock) b.textBlock.alpha = on ? 1 : 0.45;
  }

  private updateActionRow(): void {
    if (!this.state) return;
    const env = this.lastWaitEnv;
    // Пауза/ожидание/grace: ходить нельзя — гасим все действия, как в
    // оригинале (_update_buttons: busy = бот или «не наш ход», locked).
    const paused = !!env && (env.paused || env.waiting || (env.grace ?? 0) > 0);
    const botNow = this.currentPlayerIsBot();
    const notMyTurn = this.onlineMode && !this.state.myTurn();
    const locked = this.state.finished || this.sending || botNow || notMyTurn || paused;
    const placed = this.state.turn_placed.length > 0;
    // «Отменить ход» — возврат к началу хода (Godot: restore_turn_snapshot);
    // доступен и тогда, когда фишки только перемещены/разложены, но ход
    // ещё не завершён (turn_dirty покрывает правки на столе).
    this.setBtnEnabled(this.undoBtn, !locked && (placed || this.state.turn_dirty));
    this.setBtnEnabled(this.saveBtn, !locked && placed);
    this.setBtnEnabled(this.restoreBtn, !locked && this.state.checkpoints.length > 0);
    // Подсказка: на площадках — всегда за рекламу (кнопка активна, горит
    // значок «Реклама»); на своём сайте — одна бесплатная на игрока за партию.
    const needAd = platform.supportsRewarded;
    const hintUsed = this.hintsUsed.has(this.state.current);
    this.setBtnEnabled(this.hintBtn, !locked && (needAd || !hintUsed));
    if (this.hintAdBadge) this.hintAdBadge.isVisible = !locked && adMarkedButton();
    this.setBtnEnabled(this.deckBtn, !locked && !placed && this.state.canDraw());
    if (this.state.finished) {
      setButtonLabel(this.bottomBtn, t('Игра окончена'));
      this.setBtnEnabled(this.bottomBtn, false);
      return;
    }
    // запрос в полёте: все действия гаснут до ответа сервера
    if (this.sending) {
      setButtonLabel(this.bottomBtn, t('…'));
      this.setBtnEnabled(this.bottomBtn, false);
      return;
    }
    if (botNow) {
      setButtonLabel(this.bottomBtn, t('Ход бота'));
      this.setBtnEnabled(this.bottomBtn, false);
      return;
    }
    if (placed) setButtonLabel(this.bottomBtn, t('Продолжить'));
    else if (this.matchMode === 'puzzle') setButtonLabel(this.bottomBtn, t('Заново'));
    else if (this.state.canSkip()) setButtonLabel(this.bottomBtn, t('Пропуск хода'));
    else setButtonLabel(this.bottomBtn, t('Взять'));
    this.setBtnEnabled(this.bottomBtn, !locked);
  }

  // === Действия ===
  private onSaveCheckpoint(): void {
    if (!this.state) return;
    if (this.state.saveCheckpoint()) {
      this.toast(t('Расклад сохранён'));
      this.refresh();
    }
  }

  private onUndo(): void {
    if (!this.state) return;
    // Godot: _on_undo_pressed → restore_turn_snapshot (весь ход целиком).
    if (this.state.restoreTurnSnapshot()) {
      // в сети перемещение уходит черновиком и остальным
      if (this.onlineMode) this.sendMyDraft();
      this.refresh();
    }
  }

  private onRestoreCheckpoint(): void {
    if (!this.state) return;
    if (this.state.restoreCheckpoint()) {
      if (this.onlineMode) this.sendMyDraft();
      this.refresh();
    }
  }

  private onHint(): void {
    if (!this.state || this.state.finished || this.currentPlayerIsBot()) return;
    if (platform.supportsRewarded) {
      // На площадках подсказка — только за просмотр rewarded-видео,
      // с самого первого использования. Строго по согласию игрока.
      this.askConfirm(
        t('Реклама'),
        t('Посмотреть рекламу и получить подсказку?'),
        t('Смотреть'),
        () => {
          // Реклама — логическая пауза: в режиме «на время» секунды не горят.
          this.pauseClock();
          void platform.showRewarded().then((ok) => {
            if (ok) this.giveHint(false);
            else this.toast(t('Не удалось показать рекламу'));
          }).finally(() => this.resumeClock());
        },
      );
      return;
    }
    // Свой сайт / standalone: одна бесплатная подсказка на игрока за
    // партию (как в оригинале Godot: _hints_used).
    if (this.hintsUsed.has(this.state.current)) {
      this.toast(t('Подсказка уже была использована'));
      return;
    }
    this.giveHint(true);
  }

  // countAsUsed — засчитать в лимит бесплатных (только standalone;
  // подсказки за рекламу не лимитируются).
  private giveHint(countAsUsed: boolean): void {
    if (!this.state || this.state.finished || this.currentPlayerIsBot()) return;
    const plan = this.planner.plan(this.state, LEVEL_IMPOSSIBLE);
    if (plan.action === 'draw') {
      this.toast(t('Подсказка: возьмите из колоды'));
      return;
    }
    if (plan.action === 'place' && plan.tiles.length > 0) {
      this.hintTileIds = new Set(plan.tiles);
      // Обновляем всю руку, а не только текущие объекты TileFigure: после
      // resize/возврата из рекламы Babylon может пересоздать их. rebuildHand
      // повторно наложит подсказку из hintTileIds.
      this.refresh();
      // Подсказки за рекламу не лимитируются; бесплатная (standalone) —
      // одноразовая.
      if (countAsUsed) this.hintsUsed.add(this.state.current);
      this.toast(hintTilesText(plan.tiles.length));
      // Подсветка держится до следующего действия игрока (ход, взятие,
      // смена хода) — не гаснет сама по таймеру.
    }
  }

  // Пометка «кнопка с рекламой»: локализованный текст (RU «Реклама», EN «Ad»),
  // а не западное «AD». Небольшой жёлтый бейдж в углу кнопки.
  private mkAdBadge(): Rectangle {
    const text = t('Реклама');
    const font = 9;
    const w = Math.ceil(measureTextWidth(text, font)) + 10;
    const badge = new Rectangle('hintAdBadge');
    badge.width = px(w);
    badge.height = px(14);
    badge.cornerRadius = 4;
    badge.background = '#FFC107';
    badge.color = '#00000000';
    badge.thickness = 0;
    badge.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    badge.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    badge.isPointerBlocker = false;
    badge.isHitTestVisible = false;
    const label = new TextBlock('hintAdText', text);
    label.color = '#1A1A1A';
    label.fontSize = font;
    label.fontFamily = 'Arial, sans-serif';
    label.isHitTestVisible = false;
    badge.addControl(label);
    return badge;
  }

  // Бургер: столбик скрытых действий под верхней панелью у правого края,
  // тап мимо закрывает. Показывается НИЖЕ бургера (не перекрывая его) и
  // с собственным фоном.
  private openBurger(): void {
    const wasOpen = this.popups.children.some((c) => c.name === 'burger');
    this.clearTransientOverlays();
    if (wasOpen) return;
    // Катчер носит то же имя, что и панель: clearTransientOverlays() ищет
    // по имени 'burger' и должен удалять И ПАНЕЛЬ, И катчер. Если катчер
    // останется, он перехватит все тапы по экрану — кнопки «умрут»
    // (работает только скролл фишек через document-capture).
    const catcher = new Container('burger');
    catcher.width = '100%';
    catcher.height = '100%';
    catcher.isPointerBlocker = true;
    catcher.zIndex = 690;
    catcher.onPointerUpObservable.add(() => this.clearTransientOverlays());
    this.popups.addControl(catcher);

    // Темы с рамкой: у кнопок появляется видимая граница, и закругление
    // углов (cornerRadius) отчётливо видно даже на тёмном фоне панели.
    const deckTheme: ButtonTheme = { bg: '#2F3B4C', hover: '#4A5C73', press: '#263040', border: '#ffffff26' };
    const menuTheme: ButtonTheme = { bg: '#1F4E79', hover: '#2A6CA8', press: '#163A5C', border: '#ffffff26' };
    const items: { label: string; onClick: () => void; theme: ButtonTheme; ad?: boolean }[] = [];
    if (this.hiddenTopActionNames.includes('topSave')) items.push({ label: t('Сохр.'), onClick: () => this.onSaveCheckpoint(), theme: deckTheme });
    if (this.hiddenTopActionNames.includes('topRestore')) items.push({ label: t('Вернуть'), onClick: () => this.onRestoreCheckpoint(), theme: deckTheme });
    if (this.hiddenTopActionNames.includes('topHint')) items.push({ label: t('Подск.'), onClick: () => this.onHint(), theme: deckTheme, ad: adMarkedButton() });
    if (this.hiddenTopActionNames.includes('topHelp')) items.push({ label: t('Правила'), onClick: () => this.showRulesOverlay(), theme: deckTheme });
    if (this.hiddenTopActionNames.includes('topSettings')) items.push({ label: t('Настр.'), onClick: () => this.showSettingsOverlay(), theme: deckTheme });
    if (this.hiddenTopActionNames.includes('topMenu')) items.push({
      label: t('Меню'),
      onClick: () => {
        if (this.onlineMode) {
          this.askConfirm(t('Выход в меню'), t('Выйти из партии в главное меню? Вы сможете вернуться.'), t('Выйти'), () => this.leaveToMenu());
          return;
        }
        this.askConfirm(t('Выход в меню'), t('Выйти в главное меню?'), t('Выйти'), () => {
          this.running = false;
          this.showAdThen(() => this.host.toMenu());
        });
      },
      theme: menuTheme,
    });
    if (items.length === 0) return;

    const boxW = 160;
    const btnH = 46;
    const gap = 6;
    const padV = 8;
    const boxH = padV * 2 + items.length * btnH + Math.max(0, items.length - 1) * gap;
    const box = softPanel({
      bg: SKIN.panelDark,
      border: '#ffffff40',
      thickness: 2,
      corner: 10,
      width: boxW,
      height: boxH,
    });
    // То же имя, что у катчера и внутренней панели: закрытие удаляет весь
    // блок целиком (иначе фоновая рамка оставалась бы на экране).
    box.root.name = 'burger';
    box.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    box.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    // Сдвиг вниз: верхняя панель занимает ~46px — меню раскрывается ПОД
    // бургером, а не поверх него.
    box.root.top = px(56);
    box.root.zIndex = 700;
    this.popups.addControl(box.root);

    const panel = new StackPanel('burger');
    panel.isVertical = true;
    panel.spacing = gap;
    panel.width = px(boxW - 16);
    panel.paddingLeft = px(8);
    panel.paddingRight = px(8);
    panel.paddingTop = px(padV);
    panel.paddingBottom = px(padV);
    box.root.addControl(panel);
    for (const it of items) {
      // Ширина = внутреннее поле панели (boxW минус padding 8+8): иначе
      // кнопки вылезают за пределы панели и кажутся обрезанными.
      const b = mkButton(it.label, { height: btnH, width: boxW - 32, fontSize: fs(15), corner: 14, theme: it.theme });
      if (it.ad) b.addControl(this.mkAdBadge());
      b.onPointerUpObservable.clear();
      b.onPointerUpObservable.add(() => {
        this.clearTransientOverlays();
        it.onClick();
      });
      panel.addControl(b);
    }
  }

  private showRulesOverlay(): void {
    openRulesOverlay(this.popups, () => {});
  }

  // Сетевая партия: временный выход ведёт в главное меню и сохраняет
  // место (game.gd _on_leave_to_menu: finished → room.drop, иначе room.leave).
  // Выход — логическая пауза: сначала interstitial площадки, затем меню.
  /** Код сетевой комнаты, из которой только что вышли после финиша. */
  finishedRoomCode(): string | null {
    return this.onlineMode && this.state?.finished && this.roomCode ? this.roomCode : null;
  }

  private leaveToMenu(): void {
    this.running = false;
    // Свой выход не должен показывать «соперник вышел» из ROOM_LEFT.
    this.leavingToMenu = true;
    this.stopTimers();
    const api = this.host.gameApi();
    const finish = (): void => this.showAdThen(() => this.host.toMenu());
    try {
      // Дожидаемся удаления комнаты на сервере ДО показа списка: иначе он
      // успеет обновиться со старыми данными и снова покажет эту комнату.
      const exit = this.state && this.state.finished ? api.dropRoom() : api.leaveRoom();
      void exit.catch(() => undefined).then(finish);
    } catch {
      /* комната может уже не существовать */
      finish();
    }
  }

  private showSettingsOverlay(): void {
    openSettingsOverlay(this.popups, this.ctx, () => {}, () => {
      // Масштаб текста, размер фишек и язык требуют пересборки контролов.
      // Пересборка сохраняет GameState; после неё сразу открываем настройки
      // заново, чтобы игрок мог менять несколько параметров подряд.
      this.host.rebuildScreen();
      this.showSettingsOverlay();
    });
  }

  private onDeckButton(): void {
    if (!this.state || this.state.finished || this.currentPlayerIsBot() || this.sending) return;
    if (this.state.turn_placed.length > 0) {
      this.toast(t('Нельзя брать из колоды после выкладки'));
      return;
    }
    const status = this.state.tableStatus();
    if (!status.ok) {
      this.toast(status.errors[0]?.reason ?? t('Стол в невалидном состоянии'));
      return;
    }
    this.askConfirm(
      t('Взять карту'),
      t('Взять число из колоды?\nХод сразу завершится.'),
      t('Взять'),
      () => this.doDraw(),
    );
  }

  private doDraw(): void {
    if (!this.state) return;
    // в сети ход делает сервер: бейдж «взял» расставит applyOnlineView
    if (this.onlineMode) {
      void this.doDrawOnline();
      return;
    }
    const drawingSeat = this.state.current;
    const res = this.state.drawFromDeck();
    if (res.ok) {
      play('draw');
      // Стартовую точку полёта и крупную карточку в центре ставит noteDraw:
      // у кнопки колоды анимацию легко не заметить.
      if (res.tile) this.noteDraw(drawingSeat, res.tile.id);
      this.hintTileIds.clear();
      this.refresh();
      // Ход передаём только после того, как взятие доиграет: титр хода
      // затемняет экран и иначе закрывает полёт фишки в руку.
      window.setTimeout(() => {
        if (this.running) this.checkPassOrBot();
      }, DRAW_ANIM_MS);
    } else {
      this.toast(res.reason);
    }
  }

  private onMainButton(): void {
    if (!this.state || this.state.finished || !this.running || this.sending) return;
    if (this.currentPlayerIsBot()) return;
    if (this.state.turn_placed.length > 0) this.doEndTurn();
    // В соло-раскладке добрать нечего: пока ничего не выложено, кнопка
    // перемешивает расклад заново, чтобы можно было попробовать ещё раз.
    else if (this.matchMode === 'puzzle') this.host.replay('puzzle');
    else if (this.state.tilesLeftInDeck() > 0) this.onDeckButton();
    else this.doSkip();
  }

  private doEndTurn(): void {
    if (!this.state) return;
    const check = this.state.checkTurn();
    if (!check.ok) {
      if (check.errors.length > 0) this.toast(check.errors[0].reason);
      else this.toast(check.reason);
      return;
    }
    // в сети: отправляем раскладку, сервер возвращает GAME_STATE
    if (this.onlineMode) {
      void this.doCommitOnline();
      return;
    }
    const placedN = this.state.turn_placed.length;
    const res = this.state.endTurn();
    this.hintTileIds.clear();
    if (res.win) {
      this.recordResult();
      this.showWin();
      return;
    }
    if (res.refilled) {
      this.toast(t('Пустая рука: +%d и новая рука', res.bonus ?? 0));
    }
    if (this.matchMode === 'timed' && (res.gained ?? 0) > 0) {
      this.addTimedBonus(2 + (placedN >= 5 ? 3 : 0));
    }
    this.checkPassOrBot();
  }

  // Итог локальной партии «один человек против ботов». Победа — если
  // выиграл единственный живой игрок, иначе поражение. Hot-seat сюда не
  // доходит (localStatsEligible = false), в сети статистику ведёт сервер.
  private recordResult(): void {
    if (this.onlineMode || this.localStatsResultDone || !this.state) return;
    const puzzle = this.matchMode === 'puzzle';
    if (!puzzle && !this.localStatsEligible) return;
    this.localStatsResultDone = true;
    const seconds = Math.max(1, Math.round((Date.now() - this.startedAt) / 1000));
    if (puzzle) {
      // Соло-раскладка не идёт в статистику партий против ботов, но даёт
      // монеты и достижение за решение.
      const won = this.state.winner === 0;
      platform.levelCompleted(won);
      const res = onGameEnd({
        won,
        players: 1,
        seconds,
        mode: 'puzzle',
        usedHint: this.hintsUsed.size > 0,
        usedJoker: this.usedJoker,
        maxTurnTiles: this.maxTurnTiles,
      });
      this.rewardCoins = res.coins;
      this.rewardUnlocked = res.unlocked;
      return;
    }
    const won = this.state.winner === this.localStatsHumanSeat;
    recordLocalGameResult(won);
    if (this.dailyGame) {
      this.dailyStars = dailyStarsFor({
        won,
        usedHint: this.hintsUsed.size > 0,
        maxTurnTiles: this.maxTurnTiles,
      });
      recordDailyStars(this.dailyStars, this.dailyDay || dayKey());
    }
    // Playgama 2.x: сообщение о завершении партии (level_completed/failed).
    platform.levelCompleted(won);
    // Ежедневная награда — один раз в день. Повторная партия в тот же день
    // идёт как обычная: без дневного бонуса и без повышенной ставки режима,
    // иначе испытание превращалось в ферму монет.
    const daily = this.dailyGame ? claimDailyReward(this.dailyDay || dayKey()) : 0;
    const repeatDaily = this.dailyGame && daily === 0;
    const mode: 'classic' | 'quick' | 'timed' | 'daily' = this.dailyGame
      ? (repeatDaily ? 'classic' : 'daily')
      : this.matchMode as 'classic' | 'quick' | 'timed' | 'daily';
    const info = {
      won,
      players: this.state.playerCount(),
      seconds,
      mode,
      usedHint: this.hintsUsed.size > 0,
      usedJoker: this.usedJoker,
      maxTurnTiles: this.maxTurnTiles,
    };
    const res = onGameEnd(info);
    this.rewardCoins = res.coins + daily;
    this.rewardUnlocked = res.unlocked;
  }

  // Реклама в логической паузе: после законченной партии, никогда во
  // время хода. Проверяем само состояние партии, а не счётчик — так показ
  // не зависит от того, сколько партий уже сыграно за сессию.
  private withGameAd(action: () => void): void {
    if (loadSettings().ads_removed || !this.state?.finished) {
      action();
      return;
    }
    withInterstitial(action);
  }

  // Выход из партии/меню: реклама, если партия закончена.
  private showAdThen(action: () => void): void {
    this.withGameAd(action);
  }

  private doSkip(): void {
    if (!this.state) return;
    if (this.onlineMode) {
      void this.doSkipOnline();
      return;
    }
    const res = this.state.skipTurn();
    if (!res.ok) {
      this.toast(res.reason);
      return;
    }
    this.hintTileIds.clear();
    this.checkPassOrBot();
  }

  // Показать всплывающее сообщение (в верхней части, крупно; убрать — тапом).
  toast(s: string): void {
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = 0;
    if (!this.toastHost || !this.toastLabel) return;
    s = t(s);
    if (!s) {
      this.toastHost.isVisible = false;
      return;
    }
    // высота под фактическое число строк (перенос длинных сообщений)
    const size = fs(18);
    const boxW = Math.max(120, Math.min(viewWidth() - 40, 480));
    const textW = Math.max(100, boxW - 24);
    s = wrapTextToWidth(s, textW, size);
    const lineH = estimateWrappedTextHeight(s, textW, size);
    const h = Math.max(52, lineH + 20);
    this.toastHost.width = px(boxW);
    this.toastHost.height = px(h);
    this.toastLabel.width = px(textW);
    this.toastLabel.height = px(h - 12);
    this.toastLabel.text = s;
    this.toastHost.isVisible = true;
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = 0;
      this.toastHost!.isVisible = false;
    }, 2600);
  }

  // Godot game.gd _build_confirm_dialog: панель #171F2B с зелёной рамкой,
  // титул золотом fs22, текст fs16 белый, [ОК зелёная][Отмена], клик мимо
  // панели закрывает. Один диалог на оба вопроса.
  private askConfirm(title: string, text: string, okText: string, action: () => void): void {
    // Окончена ли партия — не преграда: после экрана победы и «Посмотреть
    // стол» running уже false, но кнопка «Меню» обязана работать.
    if (!this.popups || (!this.running && !this.state?.finished)) return;
    this.closeConfirm();
    const m = modalOverlay(this.popups, 'confirm', { alpha: 0.6, zIndex: 930 });
    this.confirmUi = m;
    const dim = m.overlay.children[0];
    if (dim) dim.onPointerDownObservable.add(() => this.closeConfirm());
    this.confirmAction = action;
    const vw = viewWidth();
    const panelWidth = Math.min(Math.round(vw * 0.92), 420);
    const contentW = Math.max(120, panelWidth - 40);
    const titleSize = fs(22);
    const textSize = fs(16);
    // Высоты по РЕАЛЬНОМУ переносу строк: на телефоне с крупным текстом
    // строки занимают несколько линий, иначе текст режется сверху/снизу.
    const wrappedTitle = wrapTextToWidth(title, contentW, titleSize);
    const titleH = estimateWrappedTextHeight(wrappedTitle, contentW, titleSize);
    const lines = text.split('\n').map((line) => wrapTextToWidth(line, contentW, textSize));
    const lineHs = lines.map((line) => estimateWrappedTextHeight(line, contentW, textSize));
    const btnH = 52;
    const okW = Math.max(120, Math.min(contentW, measureTextWidth(okText, fs(16)) + 40));
    const cancelW = Math.max(120, Math.min(contentW, measureTextWidth(t('Отмена'), fs(16)) + 40));
    // Если две кнопки не помещаются в ширину — ставим их друг под другом,
    // иначе правая/левая уходит за край панели.
    const rowVertical = okW + cancelW + 12 > contentW;
    const rowH = rowVertical ? btnH * 2 + 12 : btnH;
    const kids = [titleH, ...lineHs, rowH];
    const ph = 32 + kids.reduce((a: number, b: number) => a + b, 0) + 12 * (kids.length - 1);
    const panel = softPanel({ bg: '#171F2B', bgAlpha: 0.98, border: '#43A047', thickness: 2, corner: 14 });
    panel.root.width = px(panelWidth);
    panel.root.height = px(ph);
    panel.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    const confirmScrollH = Math.max(120, viewHeight() - 24);
    panel.root.verticalAlignment = ph <= confirmScrollH
      ? Control.VERTICAL_ALIGNMENT_CENTER
      : Control.VERTICAL_ALIGNMENT_TOP;
    const col = new StackPanel('confirmBox');
    col.isVertical = true;
    col.width = '100%';
    col.spacing = 12;
    col.paddingLeft = pxa(20);
    col.paddingRight = pxa(20);
    col.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    panel.root.addControl(col);
    col.addControl(mkLabel(wrappedTitle, {
      fontSize: titleSize, color: SKIN.gold, width: contentW, height: titleH,
    }));
    lines.forEach((line, i) => {
      col.addControl(mkLabel(line, {
        fontSize: textSize, color: '#ffffffE6', width: contentW, height: lineHs[i],
      }));
    });
    const row = new StackPanel('confirmRow');
    row.isVertical = rowVertical;
    row.height = px(rowH);
    row.spacing = 12;
    row.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    const ok = mkButton(okText, {
      height: btnH, width: rowVertical ? contentW : okW, fontSize: fs(16),
      theme: BUTTON_STYLE.green,
    });
    ok.onPointerUpObservable.clear();
    ok.onPointerUpObservable.add(() => {
      const act = this.confirmAction;
      this.closeConfirm();
      if (act) act();
    });
    const cancel = mkButton(t('Отмена'), {
      height: btnH, width: rowVertical ? contentW : cancelW, fontSize: fs(16),
      theme: { bg: '#31363F', hover: '#3A404A', press: '#262B33' },
    });
    cancel.onPointerUpObservable.clear();
    cancel.onPointerUpObservable.add(() => this.closeConfirm());
    row.addControl(ok);
    row.addControl(cancel);
    col.addControl(row);

    if (ph <= confirmScrollH) {
      // Короткий диалог размещаем прямо в полноэкранном overlay. Если
      // положить его в ScrollViewer, Babylon выравнивает его у начала окна.
      m.overlay.addControl(panel.root);
    } else {
      const scroll = new ScrollViewer('confirmScroll');
      scroll.thickness = 0;
      scroll.barSize = 4;
      scroll.width = px(panelWidth);
      scroll.height = px(confirmScrollH);
      scroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      scroll.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      m.overlay.addControl(scroll);
      scroll.addControl(panel.root);
      enableSmoothScroll(scroll);
    }
  }

  private closeConfirm(): void {
    this.confirmAction = null;
    if (this.confirmUi) {
      const ui = this.confirmUi;
      this.confirmUi = null;
      ui.close();
    }
  }

  // === Drag & drop ===
  private canInteract(): boolean {
    return !!this.state && this.running && !this.state.finished && this.state.myTurn() && !this.currentPlayerIsBot()
      && !this.sending
      && this.popups.children.length === 0;
  }

  private wireDrag(f: TileFigure, src: TileSrc): void {
    f.root.onPointerDownObservable.add((coords) => {
      if (!this.canInteract()) return;
      // Babylon даёт точные GUI-координаты нажатия в первом аргументе
      // (Vector2WithInfo) — это и есть точка захвата.
      if (coords && Number.isFinite((coords as { x?: number }).x)) {
        nativePointer.x = (coords as { x: number }).x;
        nativePointer.y = (coords as { y: number }).y;
      }
      this.beginDrag(f, src);
    });
  }

  private beginDrag(f: TileFigure, src: TileSrc): void {
    if (this.dragData || !this.state) return;
    // Фактический старт drag отменяет все touch-жесты скролла: document
    // получает pointerdown раньше Babylon, и хит-тест мог ошибиться.
    abortTouchGestures();
    // Превью совпадает по размеру с самой фишкой (в руке на телефоне она
    // меньше, чем на столе).
    const ts = f.ts;
    const previewHost = new Container('dragPreview');
    previewHost.width = px(ts.x);
    previewHost.height = px(ts.y);
    // left/top у GUI-контрола — это смещение ОТ точки выравнивания.
    // Контейнер по умолчанию выравнивается по центру, из-за чего позиция
    // курсора добавлялась к центру canvas и превью улетало вправо-вниз.
    // Drag-слой живёт в экранных координатах, поэтому якорим его в (0, 0).
    previewHost.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    previewHost.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    previewHost.zIndex = 600;
    previewHost.isPointerBlocker = false;
    const ghost = new TileFigure(f.face, false, { drawn: false }, ts);
    previewHost.addControl(ghost.root);
    this.boardRoot.addControl(previewHost);
    ghost.root.alpha = 0.9;
    f.root.alpha = 0.35;
    const scene = this.host.getScene();
    let unified: import('@babylonjs/core').Observer<import('@babylonjs/core').PointerInfo> | null = null;
    const onUpInternal = (): void => {
      if (unified !== null) scene.onPointerObservable.remove(unified);
      unified = null;
      this.clearDropHighlight();
      this.dragEnd();
    };
    unified = scene.onPointerObservable.add((pi) => {
      if (!this.dragData) return;
      switch (pi.type) {
        case PointerEventTypes.POINTERMOVE:
          {
            const g = guiPointer(scene, pi);
            this.dragPointer = g;
            this.updateDragHover(g);
            this.scheduleDragAutoScroll();
          }
          break;
        case PointerEventTypes.POINTERUP:
          onUpInternal();
          break;
        default:
          break;
      }
    });
    this.dragData = { face: f.face, src, previewHost, targetRow: undefined, index: undefined, obs: unified! };
    // На touch-у некоторых браузеров Babylon не присылает непрерывный
    // POINTERMOVE удерживаемой фишки (особенно у края canvas). Дублируем
    // слежение нативным событием окна, привязанным к тому же указателю.
    this.dragPointerAbort?.abort();
    this.dragPointerAbort = new AbortController();
    const activePointerId = nativePointer.pointerId;
    window.addEventListener('pointermove', (event) => {
      if (!this.dragData || (activePointerId !== null && event.pointerId !== activePointerId)) return;
      const canvas = scene.getEngine().getRenderingCanvas();
      if (!canvas) return;
      const bounds = canvas.getBoundingClientRect();
      const point = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      this.dragPointer = point;
      this.updateDragHover(point);
      this.scheduleDragAutoScroll();
    }, { capture: true, signal: this.dragPointerAbort.signal });
    const rect0 = rectOf(this.boardRoot);
    const np = lastNativePointer();
    const g0 = (np.x !== 0 || np.y !== 0)
      ? np
      : canvasToGui(scene, scene.pointerX, scene.pointerY);
    previewHost.left = pxa(Math.max(rect0.x + 10, g0.x - ts.x / 2));
    previewHost.top = pxa(Math.max(rect0.y + 10, g0.y - ts.y / 2));
    this.dragPointer = g0;
    this.updateDragHover(g0);
    this.scheduleDragAutoScroll();
  }

  private updateDragHover(g: { x: number; y: number }): void {
    const dd = this.dragData;
    if (!dd) return;
    const pw = dd.previewHost.widthInPixels / measureScale() || tileSize().x;
    const ph = dd.previewHost.heightInPixels / measureScale() || tileSize().y;
    dd.previewHost.left = pxa(Math.round(g.x - pw / 2));
    dd.previewHost.top = pxa(Math.round(g.y - ph / 2));
    const handRect = rectOf(this.handPanel);
    if (g.y >= handRect.y) {
      dd.targetRow = -2;
      dd.index = -1;
      dd.swapJokerId = undefined;
      this.clearDropHighlight();
    } else {
      const target = this.findDropTarget(g.x, g.y);
      this.highlightDropTarget(target);
      dd.targetRow = target ? target.rowId : undefined;
      dd.index = target ? target.index : undefined;
      dd.swapJokerId = target && target.swapJokerId !== undefined ? target.swapJokerId : undefined;
    }
  }

  private dragEdgeIntent(): { direction: number; strength: number } | null {
    const p = this.dragPointer;
    const r = rectOf(this.rowsScroll);
    if (!p || r.w <= 0 || r.h <= 0 || p.x < r.x - 8 || p.x > r.x + r.w + 8) return null;
    const edge = Math.min(64, Math.max(16, r.h * 0.18));
    const topDistance = p.y - r.y;
    const bottomDistance = r.y + r.h - p.y;
    if (topDistance <= edge && topDistance <= bottomDistance) {
      return { direction: -1, strength: Math.max(0, Math.min(1, 1 - topDistance / edge)) };
    }
    if (bottomDistance <= edge) {
      return { direction: 1, strength: Math.max(0, Math.min(1, 1 - bottomDistance / edge)) };
    }
    return null;
  }

  private scheduleDragAutoScroll(): void {
    if (!this.dragData) return;
    if (this.dragAutoScrollRaf) return;
    this.dragAutoScrollLast = performance.now();
    const tick = (now: number): void => {
      this.dragAutoScrollRaf = 0;
      if (!this.dragData) return;
      const intent = this.dragEdgeIntent();
      if (!intent) {
        // Keep watching while the tile is held: the pointer can enter an edge
        // zone without another Babylon GUI event on touch devices.
        this.dragAutoScrollLast = now;
        this.dragAutoScrollRaf = window.requestAnimationFrame(tick);
        return;
      }
      const elapsed = Math.max(0, Math.min(40, now - this.dragAutoScrollLast));
      this.dragAutoScrollLast = now;
      const speed = 140 + 560 * intent.strength;
      const moved = scrollViewerByPixels(this.rowsScroll, 'vertical', intent.direction * speed * elapsed / 1000);
      // При неподвижном пальце фишка должна продолжать наводиться на ряд,
      // который под ней оказался после прокрутки.
      if (this.dragPointer) this.updateDragHover(this.dragPointer);
      // Не завершаем цикл на границе прокрутки: пользователь может отвести
      // стол от края, не отпуская фишку, и продолжить прокрутку.
      if (Math.abs(moved) < 0.01) {
        this.dragAutoScrollRaf = window.requestAnimationFrame(tick);
        return;
      }
      this.dragAutoScrollRaf = window.requestAnimationFrame(tick);
    };
    this.dragAutoScrollRaf = window.requestAnimationFrame(tick);
  }

  private stopDragAutoScroll(): void {
    if (this.dragAutoScrollRaf) window.cancelAnimationFrame(this.dragAutoScrollRaf);
    this.dragAutoScrollRaf = 0;
    this.dragPointer = null;
    this.dragPointerAbort?.abort();
    this.dragPointerAbort = null;
  }

  private cancelActiveDrag(): void {
    this.stopDragAutoScroll();
    const dd = this.dragData;
    if (!dd) return;
    this.dragData = null;
    this.host.getScene().onPointerObservable.remove(dd.obs);
    this.clearDropHighlight();
    if (dd.previewHost.parent) dd.previewHost.parent.removeControl(dd.previewHost);
    const source = [...this.handFigs, ...this.rowFigs.flatMap((row) => row.figures)]
      .find((fig) => fig.face.id === dd.face.id);
    if (source) source.root.alpha = source.rgbaAlpha;
  }

  // Может ли фишка встать в ряд на позицию index (по индексу в «остатке»
  // ряда, без самой перетаскиваемой фишки). Неполный или уже неверный ряд
  // можно продолжать собирать: игрок вправе выложить 8 к 5-7, а затем
  // добавить 6 и получить 5-6-7-8. Готовый (валидный) ряд ломать нельзя.
  private canInsertIntoRow(tiles: TileFace[], face: TileFace, index: number): boolean {
    if (tiles.length >= 13) return false;
    const rest = tiles.filter((tile) => tile.id !== face.id);
    const next = [...rest];
    const pos = Math.min(Math.max(index, 0), next.length);
    next.splice(pos, 0, face);
    // Набор не может быть длиннее 4, серия — 13.
    if (next.length > 13) return false;
    if (next.length < 3) return true;
    if (validateRow(next).ok) return true;
    const currentlyValid = tiles.length >= 3 && validateRow(tiles).ok;
    return !currentlyValid;
  }

  // Экранная X-координата места вставки (середина зазора между фишками).
  // Считаем по фишкам БЕЗ перетаскиваемой: именно в эту позицию она встанет
  // после изъятия из исходного ряда. Иначе для средней фишки каретка
  // показывала один зазор, а moveTile вставлял её в другой.
  private insertionX(fig: RowFig, restFigs: TileFigure[], index: number): number {
    if (restFigs.length === 0) {
      const h = rectOf(fig.host);
      return h.x + h.w / 2;
    }
    const gap = flowGap(tileSize());
    const first = rectOf(restFigs[0].root);
    const last = rectOf(restFigs[restFigs.length - 1].root);
    if (index <= 0) return first.x - gap / 2;
    if (index >= restFigs.length) return last.x + last.w + gap / 2;
    const a = rectOf(restFigs[index - 1].root);
    const b = rectOf(restFigs[index].root);
    return (a.x + a.w + b.x) / 2;
  }

  // Ближайший подходящий ряд под точкой отпускания. Перебираем все ряды
  // стола: фишка сама встаёт в ближайшее допустимое место, а новый ряд
  // создаётся только отдельной кнопкой.
  private findDropTarget(pxx: number, pyy: number): DropTarget | null {
    if (!this.state || !this.dragData) return null;
    const face = this.dragData.face;
    const area = rectOf(this.rowsScroll);
    if (area.w <= 0 || area.h <= 0) return null;
    if (pxx < area.x - 8 || pxx > area.x + area.w + 8
      || pyy < area.y - 8 || pyy > area.y + area.h + 8) return null;

    let best: DropTarget | null = null;
    let bestCost = Infinity;
    for (const fig of this.rowFigs) {
      const r = rectOf(fig.root);
      if (r.w <= 0 || r.h <= 0) continue;
      const row = this.state.rowById(fig.rowId);
      if (!row) continue;
      if (fig.empty) {
        const gapX = this.insertionX(fig, [], 0);
        const dy = Math.max(0, r.y - pyy, pyy - (r.y + r.h));
        // Внутри пустого ряда бросок всегда адресован ему: раньше соседний
        // ряд перехватывал почти всю площадь, и попасть в новый ряд можно
        // было только точно в его центр.
        const inside = pxx >= r.x - 8 && pxx <= r.x + r.w + 8
          && pyy >= r.y - 12 && pyy <= r.y + r.h + 12;
        // Пустой ряд — запасной вариант: существующий подходящий важнее.
        const cost = inside ? 6 : Math.abs(pxx - gapX) + dy * 2.5 + 160;
        if (cost < bestCost) {
          bestCost = cost;
          best = { rowId: fig.rowId, index: 0, caretX: gapX, rect: r, valid: true };
        }
        continue;
      }
      const restFigs = fig.figures.filter((f) => f.face.id !== face.id);
      const rest = row.tiles.filter((tile) => tile.id !== face.id);
      const oldIdx = row.tiles.findIndex((tile) => tile.id === face.id);
      const n = rest.length;
      for (let i = 0; i <= n; i += 1) {
        if (!this.canInsertIntoRow(row.tiles, face, i)) continue;
        const gapX = this.insertionX(fig, restFigs, i);
        const dy = Math.max(0, r.y - pyy, pyy - (r.y + r.h));
        // Готовый (валидный) результат приоритетнее промежуточного:
        // при равном расстоянии фишка пойдёт в ряд, который сразу станет верным.
        const next = [...rest];
        next.splice(Math.min(Math.max(i, 0), next.length), 0, face);
        const nextValid = next.length >= 3 && validateRow(next).ok;
        const cost = Math.abs(pxx - gapX) + dy * 2.5 + (nextValid ? 0 : 50);
        if (cost >= bestCost) continue;
        // Индекс для moveTile считается по исходному ряду (до изъятия).
        const origIndex = oldIdx >= 0 && oldIdx <= i ? i + 1 : i;
        bestCost = cost;
        best = { rowId: fig.rowId, index: origIndex, caretX: gapX, rect: r, valid: nextValid };
      }
      // Замена джокера: фишка из руки встаёт на место джокера, джокер уходит
      // в руку. Иначе «9, джокер, 11» + 10 приходилось собирать в два приёма.
      if (this.dragData.src.kind === 'hand' && !face.is_joker) {
        for (let j = 0; j < row.tiles.length; j += 1) {
          const joker = row.tiles[j];
          if (!joker.is_joker) continue;
          const jokerFig = fig.figures.find((f) => f.face.id === joker.id);
          if (!jokerFig) continue;
          const jr = rectOf(jokerFig.root);
          if (jr.w <= 0) continue;
          const gapX = jr.x + jr.w / 2;
          // Срабатывает только когда курсор реально над джокером: иначе
          // перехватывались бы соседние вставки.
          if (Math.abs(pxx - gapX) > jr.w * 0.7) continue;
          const replaced = [...row.tiles];
          replaced[j] = face;
          const replacedValid = replaced.length >= 3 && validateRow(replaced).ok;
          const rowValid = row.tiles.length >= 3 && validateRow(row.tiles).ok;
          if (!replacedValid && rowValid) continue;
          const dy = Math.max(0, r.y - pyy, pyy - (r.y + r.h));
          // Микро-приоритет замене: курсор прямо над джокером.
          const cost = Math.abs(pxx - gapX) + dy * 2.5 + (replacedValid ? 0 : 50) - 2;
          if (cost >= bestCost) continue;
          bestCost = cost;
          best = {
            rowId: fig.rowId, index: j, caretX: gapX, rect: r,
            valid: replacedValid, swapJokerId: joker.id,
          };
        }
      }
    }
    return best;
  }

  private highlightDropTarget(target: DropTarget | null): void {
    const bad = target !== null && !target.valid;
    const hot = bad ? '#FF5252' : '#FFD54F';
    const hotBg = bad ? 'rgba(229,57,53,0.18)' : 'rgba(255,213,79,0.16)';
    for (const fig of this.rowFigs) {
      const active = target !== null && fig.rowId === target.rowId;
      if (active) {
        fig.fill.color = hot;
        fig.fill.thickness = 3;
        fig.fill.background = hotBg;
        fig.caret.isVisible = false;
      } else {
        fig.fill.color = fig.baseBorder;
        fig.fill.thickness = fig.baseThickness;
        fig.fill.background = fig.baseBg;
        fig.caret.isVisible = false;
      }
    }
    if (!this.dropCaret) return;
    if (target === null) {
      this.dropCaret.isVisible = false;
      if (this.dropCaretGlow) this.dropCaretGlow.isVisible = false;
      if (this.dropArrow) this.dropArrow.isVisible = false;
      return;
    }
    const top = Math.round(target.rect.y) + 6;
    const height = Math.max(24, Math.round(target.rect.h) - 12);
    this.dropCaret.background = hot;
    this.dropCaret.left = px(Math.round(target.caretX) - 2);
    this.dropCaret.top = px(top);
    this.dropCaret.height = px(height);
    this.dropCaret.isVisible = true;
    if (this.dropCaretGlow) {
      this.dropCaretGlow.background = bad ? 'rgba(229,57,53,0.32)' : 'rgba(255,213,79,0.32)';
      this.dropCaretGlow.left = px(Math.round(target.caretX) - 7);
      this.dropCaretGlow.top = px(top);
      this.dropCaretGlow.height = px(height);
      this.dropCaretGlow.isVisible = true;
    }
    if (this.dropArrow) {
      this.dropArrow.color = hot;
      this.dropArrow.left = px(Math.round(target.caretX) - 11);
      this.dropArrow.top = px(Math.round(target.rect.y) - 18);
      this.dropArrow.isVisible = true;
    }
  }

  private clearDropHighlight(): void {
    this.highlightDropTarget(null);
  }

  // Точка отпускания над сукном (с небольшим запасом по краям).
  private pointOverTable(p: { x: number; y: number }): boolean {
    const r = rectOf(this.tableBox);
    return r.w > 0 && r.h > 0
      && p.x >= r.x - 6 && p.x <= r.x + r.w + 6
      && p.y >= r.y - 6 && p.y <= r.y + r.h + 6;
  }

  private dragEnd(): void {
    const dd = this.dragData;
    this.dragData = null;
    // Точку отпускания запоминаем до остановки автоскролла: по ней решаем,
    // создавать ли новый ряд.
    const dropPoint = this.dragPointer ? { x: this.dragPointer.x, y: this.dragPointer.y } : null;
    this.stopDragAutoScroll();
    if (!dd) return;
    const previewRect = rectOf(dd.previewHost);
    if (dd.previewHost.parent) dd.previewHost.parent.removeControl(dd.previewHost);
    if (!this.state) {
      this.refresh();
      return;
    }
    let targetRow = dd.targetRow;
    let index = dd.index === undefined ? -1 : dd.index;
    if (targetRow === undefined) {
      // Нет подходящего места — это не ошибка: бросок на сукно сразу создаёт
      // новый ряд и кладёт фишку в него. Кнопка «+ Ряд» остаётся, но не
      // обязательна.
      if (dropPoint && this.pointOverTable(dropPoint)) {
        targetRow = -1;
        index = 0;
      } else {
        this.refresh();
        return;
      }
    }
    const swapJokerId = dd.swapJokerId !== undefined ? dd.swapJokerId : -1;
    let jokerFlight: TileSnapshot | null = null;
    if (swapJokerId >= 0) {
      const fig = this.rowFigs.find((item) => item.rowId === targetRow);
      const jokerFig = fig?.figures.find((f) => f.face.id === swapJokerId);
      if (jokerFig) {
        const jr = rectOf(jokerFig.root);
        if (jr.w > 0 && jr.h > 0) {
          jokerFlight = { face: jokerFig.face, rect: jr, rowId: targetRow };
        }
      }
    }
    const ok = this.applyDrop(dd.face.id, dd.src, targetRow, index, swapJokerId);
    // Подсказка снимается только с тех фишек, что уже ушли из руки на стол:
    // остальные остаются подсвеченными, даже если игрок пока переставляет
    // другие фишки.
    if (ok && this.hintTileIds.size > 0) {
      const handIds = new Set(this.state!.hand().map((tile) => tile.id));
      for (const hintedId of [...this.hintTileIds]) {
        if (!handIds.has(hintedId)) this.hintTileIds.delete(hintedId);
      }
    }
    if (ok && jokerFlight) this.flightOrigins.set(swapJokerId, jokerFlight);
    if (ok && dd.face.is_joker) this.usedJoker = true;
    if (ok && targetRow === this.openRowId) this.openRowId = -1;
    if (ok && dd.src.kind === 'row' && this.state.rowById(dd.src.rowId)?.tiles.length === 0) {
      this.openRowId = -1;
    }
    if (ok) play('place');
    if (ok) this.awardComboCoins(targetRow, dd.face, dd.src.kind === 'hand');
    if (ok) {
      // Промежуточный неверный ряд разрешён (например, 5-7-8, пока не
      // добавлена 6): подсказываем, чего не хватает, вместо молчания.
      const row = this.state.rowById(targetRow);
      if (row && row.tiles.length >= 3) {
        const v = validateRow(row.tiles);
        if (!v.ok) this.toast(t('Ряд неверный: %s', v.reason));
      }
    }
    if (ok && previewRect.w > 0 && previewRect.h > 0) {
      this.flightOrigins.set(dd.face.id, { face: dd.face, rect: previewRect });
    }
    this.refresh();
    // в сети каждое перемещение — черновик остальным + повтор каждые 3 с
    if (this.onlineMode && ok && this.state && this.state.myTurn()) this.sendMyDraft();
  }

  // Монеты за сложные собранные комбинации: чем длиннее серия или набор,
  // тем заметнее награда. Считаем по финальной длине ряда и выдаём только
  // прибавку, чтобы рост ряда 5 → 7 → 10 оплачивался один раз.
  private awardComboCoins(rowId: number, face: TileFace, fromHand: boolean): void {
    if (!fromHand || !this.state || this.currentPlayerIsBot()) return;
    const row = this.state.rowById(rowId);
    if (!row || row.tiles.length < 3) return;
    if (!row.tiles.some((tile) => tile.id === face.id)) return;
    const check = validateRow(row.tiles);
    if (!check.ok) return;
    const n = row.tiles.length;
    let target = 0;
    if (check.kind === 'set' && n >= 4) target = 4;
    if (check.kind === 'run') {
      if (n >= 13) target = 15;
      else if (n >= 11) target = 10;
      else if (n >= 9) target = 7;
      else if (n >= 7) target = 4;
      else if (n >= 5) target = 2;
    }
    // Джокер в длинной комбинации — отдельный бонус.
    if (target > 0 && row.tiles.some((tile) => tile.is_joker)) target += 1;
    const already = this.rowCoinAwards.get(rowId) ?? 0;
    if (target <= already) return;
    const delta = target - already;
    this.rowCoinAwards.set(rowId, target);
    addCoins(delta);
    if (check.kind === 'run') {
      const s = loadSettings();
      if (n > s.stat_best_run) {
        saveSettings({ stat_best_run: n });
        if (n >= 8) unlockAchievement('run_8');
      }
    }
    const fig = this.rowFigs.find((item) => item.rowId === rowId);
    if (!fig) return;
    const rect = rectOf(fig.root);
    const bigCombo = n >= 9 || (check.kind === 'set' && n >= 4)
      || row.tiles.some((tile) => tile.is_joker);
    this.showCoinBurst(rect.x + rect.w / 2, rect.y + 6, delta, bigCombo);
  }

  private showCoinBurst(x: number, y: number, amount: number, big: boolean): void {
    const parts = big ? 10 : 6;
    for (let i = 0; i < parts; i += 1) {
      const label = mkLabel(`+${Math.max(1, Math.round(amount / parts))}`, {
        color: '#FFD54F', fontSize: fsCapped(14, 1), width: 64, height: 22,
        align: 'center', hAlign: 'left', vAlign: 'top', noWrap: true,
      });
      label.left = px(x - 32 + (Math.random() * 70 - 35));
      label.top = px(y);
      label.zIndex = 780;
      label.isHitTestVisible = false;
      label.isPointerBlocker = false;
      this.boardRoot.addControl(label);
      const start = performance.now() + i * 40;
      const drift = Math.random() * 50 - 25;
      const tick = (now: number): void => {
        const k = Math.min(1, Math.max(0, (now - start) / 750));
        label.top = px(y - 64 * k);
        label.left = px(x - 32 + drift * k);
        label.alpha = 1 - k;
        if (k < 1) window.requestAnimationFrame(tick);
        else this.boardRoot.removeControl(label);
      };
      window.requestAnimationFrame(tick);
    }
    const total = mkLabel(`+${amount} ●`, {
      color: '#FFE9B0', fontSize: fsCapped(big ? 22 : 18, 1), width: 160, height: 30,
      align: 'center', hAlign: 'left', vAlign: 'top', noWrap: true,
    });
    total.left = px(x - 80);
    total.top = px(y - 12);
    total.zIndex = 786;
    total.outlineColor = 'rgba(0,0,0,0.55)';
    total.outlineWidth = 3;
    total.isHitTestVisible = false;
    total.isPointerBlocker = false;
    this.boardRoot.addControl(total);
    const start = performance.now();
    total.scaleX = big ? 0.55 : 0.8;
    total.scaleY = total.scaleX;
    const tick = (now: number): void => {
      const k = Math.min(1, (now - start) / 950);
      total.top = px(y - 12 - 56 * k);
      total.alpha = 1 - k;
      if (big) {
        // Короткий «пружинный» подскок: надпись становится заметной даже
        // боковым зрением, а потом плавно улетает.
        const pop = k < 0.22 ? 0.55 + (k / 0.22) * 0.75 : Math.max(1, 1.3 - (k - 0.22) * 0.55);
        total.scaleX = pop;
        total.scaleY = pop;
      }
      if (k < 1) window.requestAnimationFrame(tick);
      else this.boardRoot.removeControl(total);
    };
    window.requestAnimationFrame(tick);

    if (!big) return;
    // Салют за сложную комбинацию: золотые лучи разлетаются от ряда и
    // гаснут, плюс расширяющееся кольцо. Всё живёт на boardRoot и само
    // удаляется, чтобы пересборка экрана не оставляла мусора.
    const rays = 20;
    for (let i = 0; i < rays; i += 1) {
      const angle = (i / rays) * Math.PI * 2 + Math.random() * 0.12;
      const len = Math.round(18 + Math.random() * 16);
      const ray = new Rectangle('saluteRay');
      ray.width = px(4);
      ray.height = px(len);
      ray.thickness = 0;
      ray.cornerRadius = 2;
      ray.background = i % 3 === 0 ? '#FFF3C4' : (i % 3 === 1 ? '#FFD54F' : '#FFB300');
      ray.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
      ray.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      ray.left = px(x - 2);
      ray.top = px(y - len / 2);
      ray.rotation = angle;
      ray.zIndex = 782;
      ray.isHitTestVisible = false;
      ray.isPointerBlocker = false;
      this.boardRoot.addControl(ray);
      const delay = Math.random() * 120;
      const rayStart = performance.now() + delay;
      const distMax = 90 + Math.random() * 60;
      const fly = (now: number): void => {
        const k = Math.min(1, Math.max(0, (now - rayStart) / 850));
        const dist = distMax * k;
        ray.left = px(x - 2 + Math.cos(angle) * dist);
        ray.top = px(y - len / 2 + Math.sin(angle) * dist);
        ray.alpha = 1 - k;
        if (k < 1) window.requestAnimationFrame(fly);
        else this.boardRoot.removeControl(ray);
      };
      window.requestAnimationFrame(fly);
    }
    // Яркая вспышка в центре салюта — короткий «хлопок».
    const flash = new Ellipse('saluteFlash');
    flash.thickness = 0;
    flash.background = '#FFF3C4';
    flash.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    flash.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    flash.zIndex = 783;
    flash.isHitTestVisible = false;
    flash.isPointerBlocker = false;
    let flashSize = 10;
    flash.width = px(flashSize);
    flash.height = px(flashSize);
    flash.left = px(x - flashSize / 2);
    flash.top = px(y - flashSize / 2);
    this.boardRoot.addControl(flash);
    const flashStart = performance.now();
    const flashTick = (now: number): void => {
      const k = Math.min(1, (now - flashStart) / 260);
      flashSize = 10 + 46 * k;
      flash.width = px(flashSize);
      flash.height = px(flashSize);
      flash.left = px(x - flashSize / 2);
      flash.top = px(y - flashSize / 2);
      flash.alpha = 0.85 * (1 - k);
      if (k < 1) window.requestAnimationFrame(flashTick);
      else this.boardRoot.removeControl(flash);
    };
    window.requestAnimationFrame(flashTick);
    const ring = new Ellipse('saluteRing');
    ring.thickness = 3;
    ring.color = '#FFD54F';
    ring.background = 'rgba(0,0,0,0)';
    ring.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    ring.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    ring.zIndex = 781;
    ring.isHitTestVisible = false;
    ring.isPointerBlocker = false;
    let ringSize = 18;
    ring.width = px(ringSize);
    ring.height = px(ringSize);
    ring.left = px(x - ringSize / 2);
    ring.top = px(y - ringSize / 2);
    this.boardRoot.addControl(ring);
    const ringStart = performance.now();
    const ringTick = (now: number): void => {
      const k = Math.min(1, (now - ringStart) / 620);
      ringSize = 18 + 118 * k;
      ring.width = px(ringSize);
      ring.height = px(ringSize);
      ring.left = px(x - ringSize / 2);
      ring.top = px(y - ringSize / 2);
      ring.alpha = 1 - k;
      if (k < 1) window.requestAnimationFrame(ringTick);
      else this.boardRoot.removeControl(ring);
    };
    window.requestAnimationFrame(ringTick);
  }

  private applyDrop(
    tileId: number,
    src: TileSrc,
    targetRow: number,
    index: number,
    swapJokerId = -1,
  ): boolean {
    if (!this.state) return false;
    if (swapJokerId >= 0 && src.kind === 'hand' && targetRow >= 0) {
      return this.state.replaceJoker(tileId, targetRow, swapJokerId);
    }
    if (targetRow === -2) {
      if (src.kind === 'row') return this.state.takeBackToHand(src.rowId, tileId);
      return false;
    }
    if (targetRow === -3) {
      // слот «новый ряд» между рядами: создаём ряд на позиции index
      const row = this.state.addRowAt(index);
      if (src.kind === 'row') return this.state.moveTile(src.rowId, tileId, row.id, 0);
      return this.state.placeFromHand(tileId, row.id, 0);
    }
    if (targetRow === -1) {
      // зона «новый ряд»: и из руки, и переносом из другого ряда
      const row = this.state.addRow();
      if (src.kind === 'row') return this.state.moveTile(src.rowId, tileId, row.id, 0);
      return this.state.placeFromHand(tileId, row.id, 0);
    }
    if (src.kind === 'row') {
      return this.state.moveTile(src.rowId, tileId, targetRow, Math.max(0, index));
    }
    if (this.state.rowById(targetRow) !== null) {
      return this.state.placeFromHand(tileId, targetRow, Math.max(0, index));
    }
    return false;
  }

  // === Ход бота с анимацией ===
  private runBotTurn(): void {
    if (!this.running || !this.state || this.state.finished) return;
    this.flashTurnTitle(this.turnTitleText());
    window.setTimeout(() => {
      if (!this.running || !this.state || this.state.finished) return;
      // Читаем настройку непосредственно перед ходом: переключение анимации
      // во время паузы «бот думает» должно примениться к этому ходу.
      const settings = loadSettings();
      const anim = settings.bot_anim;
      // В ежедневной партии сложность фиксирована: расклад и правила
      // одинаковые у всех, поэтому соперник не зависит от личных настроек.
      const level = this.dailyGame ? DAILY_BOT_LEVEL : settings.bot_level;
      const plan = this.planner.plan(this.state, level);
      this.playPlan(plan.ops, plan.action, plan.tiles, anim);
    }, BOT_THINK_MS);
  }

  private playPlan(ops: any[], action: string, tiles: number[], stepwise: boolean): void {
    if (!this.state) return;
    void tiles;
    if (action === 'draw') {
      const drawSeat = this.state.current;
      const drawn = this.state.drawFromDeck();
      // Стартовую точку и крупную карточку в центре ставит noteDraw.
      if (drawn.tile) this.noteDraw(drawSeat, drawn.tile.id);
      // drawFromDeck сам вызывает advance(), поэтому endTurn здесь дал бы
      // боту лишний ход и перескочил бы ещё одного игрока.
      setTimeout(() => {
        if (!this.running) return;
        this.refresh();
        this.checkPassOrBot();
      }, BOT_MIN_WAIT_MS);
      return;
    }
    if (action === 'skip') {
      this.state.skipTurn();
      setTimeout(() => {
        if (!this.running) return;
        this.refresh();
        this.checkPassOrBot();
      }, BOT_MIN_WAIT_MS);
      return;
    }
    if (action === 'place' && ops.length > 0) {
      // Godot: _bot_place_stepwise — операции применяются ПО ОДНОЙ (с
      // общей картой созданных рядов), с паузой между шагами. Если шаг
      // не прошёл — возврат к снимку хода и завершение хода фолбэком.
      const seq = [...ops];
      const apply = this.state.createOpsLooper();
      let lastPlacedTile = -1;
      const fail = (): void => {
        if (this.running && this.state) this.state.restoreTurnSnapshot();
        this.cancelBotTableScroll();
        setTimeout(() => this.botEndTurn(), BOT_MIN_WAIT_MS);
      };
      const step = (): void => {
        if (!this.running || !this.state) return;
        if (seq.length === 0) {
          // Финал выкладки: отменяем отложенный троттл и доезжаем до
          // последней изменённой фишки, только затем заканчиваем ход.
          this.cancelBotTableScroll();
          const rowId = this.rowIdOfTile(lastPlacedTile);
          void this.scrollTableToRow(rowId, this.presentGen).then(() => {
            if (this.running) setTimeout(() => this.botEndTurn(), BOT_MIN_WAIT_MS);
          });
          return;
        }
        const op = seq.shift()!;
        // Фишку этого шага анимируем первой: иначе после мгновенной
        // перестройки ряда она заметно висела на старом месте.
        this.priorityFlightId = Number(op.tile ?? -1);
        this.queueBotTileFlight(op);
        if (!apply(op)) {
          this.priorityFlightId = -1;
          fail();
          return;
        }
        lastPlacedTile = Number(op.tile ?? -1);
        // Звук выложенной фишки (анимация бота — как ход игрока).
        play('place');
        this.refresh();
        this.priorityFlightId = -1;
        // Первое изменение поля подхватываем сразу, дальше — по троттлу,
        // чтобы анимация выкладки не перезапускалась на каждом шаге.
        this.queueBotTableScroll(this.rowIdOfTile(lastPlacedTile), this.presentGen);
        if (stepwise && seq.length > 0) window.setTimeout(step, BOT_STEP_MS);
        else step();
      };
      step();
      return;
    }
    setTimeout(() => this.botEndTurn(), BOT_MIN_WAIT_MS);
  }

  private botEndTurn(): void {
    if (!this.state || !this.running || this.state.finished) return;
    const res = this.state.endTurn();
    if (res.win) {
      this.recordResult();
      this.showWin();
      return;
    }
    // endTurn может не пройти (невалидный стол) — бот не может застрять
    // на своём ходе: добираем из колоды либо пропускаем, затем пробуем
    // пройти дальше.
    if (!res.ok) {
      const drawSeat = this.state.current;
      if (this.state.deck.count() > 0) {
        const fb = this.state.drawFromDeck();
        if (fb.tile) this.noteDraw(drawSeat, fb.tile.id);
      } else this.state.skipTurn();
    }
    this.refresh();
    this.checkPassOrBot();
  }

  private queueBotTileFlight(op: { op?: unknown; tile?: unknown }): void {
    if (!this.state || String(op.op ?? '') !== 'place') return;
    const tileId = Number(op.tile ?? -1);
    const face = this.state.hand().find((tile) => tile.id === tileId);
    const chip = this.chipsRow.children[this.state.current] ?? null;
    const chipRect = rectOf(chip);
    if (!face || chipRect.w <= 0 || chipRect.h <= 0) return;
    const ts = tileSize();
    this.flightOrigins.set(tileId, {
      face,
      rect: {
        x: chipRect.x + chipRect.w / 2 - ts.x / 2,
        y: chipRect.y + chipRect.h / 2 - ts.y / 2,
        w: ts.x,
        h: ts.y,
      },
    });
  }
}

function tableTheme(): TableTheme {
  return themeById(loadSettings().table_theme);
}

// Аватар бота: персонаж зависит от места за столом и уровня сложности,
// чтобы соперники не были «безликими».
export function botAvatarId(seat: number, level: number): string {
  return botCharacterFor(seat, level).id;
}

// Порядок фишек в руке. По цвету — как в лотке; по числу — по возрастанию
// значения (джокеры всегда в конце).
function sortHandForDisplay(tiles: TileFace[]): void {
  const mode = loadSettings().hand_sort;
  tiles.sort((a, b) => {
    if (a.is_joker !== b.is_joker) return a.is_joker ? 1 : -1;
    if (mode === 'value') {
      if (a.value !== b.value) return a.value - b.value;
      return a.color - b.color;
    }
    if (a.color !== b.color) return a.color - b.color;
    return a.value - b.value;
  });
}

function pxa(n: number): string {
  return `${n}px`;
}

// Пересчёт координат указателя в координаты GUI-слоя. scene.pointerX/Y
// дают буферные пиксели (с учётом DPR), а ADT живёт в CSS-пикселях —
// без пересчёта превью уезжает вправо-вниз на экранах с DPR > 1.
function canvasToGui(scene: Scene, x: number, y: number): { x: number; y: number } {
  const eng = scene.getEngine();
  const cv = eng.getRenderingCanvas() as HTMLCanvasElement | null;
  const cw = cv ? Math.max(1, cv.clientWidth) : 1;
  const ch = cv ? Math.max(1, cv.clientHeight) : 1;
  return {
    x: x * (cw / Math.max(1, eng.getRenderWidth())),
    y: y * (ch / Math.max(1, eng.getRenderHeight())),
  };
}

function guiPointer(scene: Scene, pi: import('@babylonjs/core').PointerInfo): { x: number; y: number } {
  const ev = pi.event as { clientX?: number; clientY?: number } | undefined;
  if (ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
    const cv = scene.getEngine().getRenderingCanvas() as HTMLCanvasElement | null;
    if (cv) {
      const r = cv.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    }
  }
  return canvasToGui(scene, scene.pointerX, scene.pointerY);
}

// Babylon обновляет scene.pointerX/Y на pointermove, а не на pointerdown:
// в момент захвата фишки превью ставилось в точку ПРОШЛОГО движения мыши
// (справа-снизу). Держим свежие CSS-координаты из нативных событий в
// фазе захвата — до того, как обработчик Babylon начнёт drag.
const nativePointer: { x: number; y: number; pointerId: number | null } = { x: 0, y: 0, pointerId: null };
if (typeof window !== 'undefined') {
  const update = (e: PointerEvent): void => {
    try {
      const app = (window as unknown as { __app?: { canvas?: HTMLCanvasElement } }).__app;
      const cv = app?.canvas;
      if (!cv) return;
      const r = cv.getBoundingClientRect();
      nativePointer.x = e.clientX - r.left;
      nativePointer.y = e.clientY - r.top;
      if (e.type === 'pointerdown') nativePointer.pointerId = e.pointerId;
      else if ((e.type === 'pointerup' || e.type === 'pointercancel') && nativePointer.pointerId === e.pointerId) {
        nativePointer.pointerId = null;
      }
    } catch {
      // экран ещё не построен — ignore
    }
  };
  window.addEventListener('pointermove', update, true);
  window.addEventListener('pointerdown', update, true);
}
function lastNativePointer(): { x: number; y: number } {
  return nativePointer;
}

function setDeckLabel(btn: Button, s: string): void {
  const tb = btn.children.find((c) => c instanceof TextBlock) as TextBlock | undefined;
  if (tb) tb.text = s;
}

function rectOf(c: Control | null): { x: number; y: number; w: number; h: number } {
  try {
    const m = (c as unknown as { _currentMeasure?: { left: number; top: number; width: number; height: number } })._currentMeasure;
    if (m && Number.isFinite(m.left) && Number.isFinite(m.top)) {
      const s = measureScale();
      return { x: m.left / s, y: m.top / s, w: m.width / s, h: m.height / s };
    }
  } catch {
    // нет измерения
  }
  return { x: 0, y: 0, w: 0, h: 0 };
}
