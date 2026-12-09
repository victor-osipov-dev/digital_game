import {
  Button,
  Container,
  Control,
  Image as GuiImage,
  InputText,
  Rectangle,
  ScrollViewer,
  StackPanel,
} from '@babylonjs/gui';
import { t } from '../core/lang';
import { persistGet, persistSet } from '../core/persist';
import { fs, fsCapped, loadSettings, MAX_NAME_LEN } from '../core/settings';
import { AuthError, RoomWithServer } from '../net/api';
import {
  BoardListMsg,
  GameEnvelope,
  RoomLobbyEnvelope,
  RoomLobbyView,
  S2C,
} from '../net/protocol';
import { listServerRefs } from '../net/servers';
import type { App } from '../ui/app';
import {
  BUTTON_STYLE,
  ButtonTheme,
  checkboxRow,
  dropdownRow,
  DropdownCtx,
  enableSmoothScroll,
  estimateWrappedTextHeight,
  fitTextFontSize,
  focusInputOnTap,
  hrow,
  mkButton,
  mkLabel,
  modalOverlay,
  NEUTRAL,
  NEUTRAL_BUTTON,
  popupList,
  rethemeButton,
  setButtonLabel,
  setInputMaxLength,
  SKIN,
  softPanel,
  px,
  wrapTextToWidth,
} from './uiskin';
import { measureTextWidth } from './uiskin';
import { avatarTexture, menuBackdropTexture, menuIconTexture, spinnerTexture } from './skin_art';
import { measureScale, viewHeight, viewWidth } from './viewport';
import { platform } from '../platform';
import { showDomToast } from './dom_toast';

// Порт scripts/ui/online_lobby.gd: сетевое меню — единый экран с тремя
// страницами (вход / комнаты / лобби комнаты), как в оригинале.
// Осознанные отличия от оригинала:
//  - probe серверов (servers.gd) в TS-клиенте нет — подключаемся к
//    dev-серверу, если задан, иначе по порядку к встроенным; список
//    комнат приходит только с текущего сервера;
//  - баннер «вы всё ещё в комнате» (pending_room) не портирован:
//    протокол не сообщает о чужой комнате после reconnect;
//  - «Удалить аккаунт» — Android-only в оригинале, здесь нет.
const GOLD = NEUTRAL.accent;
const NOTE = 'rgba(255,255,255,0.7)';
const WARN = '#E08A80';
const WHITE90 = 'rgba(255,255,255,0.9)';
const WHITE85 = 'rgba(255,255,255,0.85)';
const GREY_THEME: ButtonTheme = {
  bg: NEUTRAL.card, hover: NEUTRAL.cardActive, press: NEUTRAL.overlay,
  border: 'rgba(255,255,255,0.08)',
};
// Активная вкладка — сплошная золотая плашка с тёмным текстом. Тонкие
// жёлтые рамки вокруг тёмных кнопок выглядели дёшево и спорили с формой.
const TAB_ACTIVE: ButtonTheme = {
  bg: '#FFD54F', hover: '#FFE082', press: '#E0B93F', border: '#FFD54F',
};
// Формы комнаты: графитовые карточки и поля, яркое золото — только акцент
// (иконка и фокус), подписи нейтральные, главная кнопка — основной зелёный.
const FORM_FIELD_THEME: ButtonTheme = {
  bg: NEUTRAL.field, hover: NEUTRAL.fieldFocus, press: NEUTRAL.overlay, border: NEUTRAL.borderStrong,
};
const FORM_CTA_THEME: ButtonTheme = {
  bg: '#2E7D32', hover: '#388E3C', press: '#1B5E20', border: 'rgba(255,255,255,0.10)',
};

const ROOMS_PAGE_SIZE = 5;
const ROUND_H = 48;
const SMALL_H = 40;
const FIELD_H = 44;
const ROOMS_MIN_H = 190;
const PLAYERS_MIN_H = 160;
const HEALTH_TICK_MS = 20000;
const ROOMS_TICK_MS = 10000;

// Строки таблицы лидеров должны расти вместе с масштабом текста: фиксированные
// 22 px обрезали подписи при fs() ×2. Размеры считаются один раз при открытии
// модалки и передаются в оба рендера (серверный топ и витрину площадки).
interface BoardRowStyle {
  font: number;
  rowH: number;
  rankW: number;
  scoreW: number;
  nameW: number;
  gap: number;
  spacing: number;
  width: number;
}

type BoardNoteFn = (
  lab: ReturnType<typeof mkLabel>,
  text: string,
  warn: boolean,
  setHeight: (h: number) => void,
) => void;

type BoardMeFn = (lab: ReturnType<typeof mkLabel>, text: string) => void;
// uid, в который мы сами вошли по авторизованному Yandex ID. По нему
// отличаем настоящий вход от гостевого lite-ID (у обоих логин «ya:»).
const YA_AUTH_UID_KEY = 'dg.ya_auth_uid';

type PageName = 'auth' | 'rooms' | 'lobby';

// _field-порт: тёмное поле высотой с кнопку. Ширина — «100%» по умолчанию
// (в столбике поле тянется на всю страницу); в горизонтальных рядах
// ширина задаётся после создания.
function mkField(placeholder: string, opts: { secret?: boolean; width?: number | string } = {}): InputText {
  const e = new InputText('fld');
  e.placeholderText = placeholder;
  e.height = px(FIELD_H);
  e.width = opts.width !== undefined
    ? (typeof opts.width === 'number' ? px(opts.width) : opts.width)
    : '100%';
  e.color = SKIN.text;
  e.background = NEUTRAL.field;
  e.thickness = 1;
  e.fontSize = fs(15);
  e.textHighlightColor = 'rgba(255,213,79,0.28)';
  e.focusedBackground = NEUTRAL.fieldFocus;
  // Маскировки пароля в @babylonjs/gui нет: как и в 3D-экране поля,
  // пароль вводится открытым текстом, ограничиваем только ширину.
  if (opts.secret) e.maxWidth = '480px';
  e.hoverCursor = 'text';
  focusInputOnTap(e);
  return e;
}

// _set_note-порт: строка-примечание, видима только с текстом.
function mkNote(): { root: StackPanel; lab: ReturnType<typeof mkLabel> } {
  const wrap = new StackPanel('noteWrap');
  wrap.isVertical = true;
  wrap.width = '100%';
  const lab = mkLabel('', { fontSize: fs(15), color: NOTE, width: '100%', height: 22 });
  lab.resizeToFit = true;
  lab.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  wrap.addControl(lab);
  return { root: wrap, lab };
}

function setNote(lab: ReturnType<typeof mkLabel>, text: string, warn: boolean): void {
  lab.text = text;
  lab.isVisible = text !== '';
  lab.color = warn ? WARN : NOTE;
}

// _apply_accent-порт: подложка акцентная, текст всегда белый.
function accentButton(label: string, theme: ButtonTheme, height: number, fontSize: number, width?: number): Button {
  // width передаём в mkButton: он подгоняет шрифт под фиксированную ширину,
  // иначе длинная подпись обрезается по бокам.
  const b = mkButton(label, { height, fontSize, theme, corner: 10, width });
  if (width === undefined) b.width = '100%';
  return b;
}

function greyButton(label: string, height: number, fontSize: number, width?: number): Button {
  return accentButton(label, GREY_THEME, height, fontSize, width);
}

function headerLabel(text: string, size: number): ReturnType<typeof mkLabel> {
  const lab = mkLabel(text, { fontSize: size, color: WHITE90, width: '100%', height: Math.round(size * 1.6) });
  lab.resizeToFit = true;
  lab.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  return lab;
}

function textTruncate(text: string, fontSize: number, avail: number): string {
  if (measureTextWidth(text, fontSize) <= avail) return text;
  let out = text;
  while (out.length > 1 && measureTextWidth(`${out}…`, fontSize) > avail) out = out.slice(0, -1);
  return `${out}…`;
}

// Места 1–3 — цвета медалей, своя строка — спокойным голубым (_rank_color-порт).
function rankColor(rank: number, mine: boolean): string {
  if (mine) return '#A7B8CC';
  if (rank === 1) return '#FFD54F';
  if (rank === 2) return '#BFC3C9';
  if (rank === 3) return '#B08A62';
  return 'rgba(255,255,255,0.55)';
}

export class OnlineLobby {
  private app: App;
  private popups!: Container;
  private ctx: DropdownCtx;
  private avail = 480;
  private backBtnW = 96;

  private statusLab!: ReturnType<typeof mkLabel>;
  private busyLab!: ReturnType<typeof mkLabel>;

  private pageAuth!: StackPanel;
  private pageRooms!: StackPanel;
  private pageLobby!: StackPanel;

  private nickEdit!: InputText;
  private authNoteLab!: ReturnType<typeof mkLabel>;
  private loginBtn!: Button;
  private yaInfoLab!: ReturnType<typeof mkLabel>;
  private yaLoginBtn!: Button;
  private yaGuestBtn!: Button;

  private playBtn!: Button;
  private boardBtn!: Button;
  private yaUpsellBtn!: Button;
  private yaUpsellLab!: ReturnType<typeof mkLabel>;
  private tabCreateBtn!: Button;
  private tabCodeBtn!: Button;
  private createBox!: StackPanel;
  private codeBox!: StackPanel;
  private seatsDropdown!: ReturnType<typeof dropdownRow>;
  private roomName!: InputText;
  private roomPass!: InputText;
  private require30: boolean;
  private createBtn!: Button;
  private joinCode!: InputText;
  private joinPass!: InputText;
  private joinBtn!: Button;
  private roomsNoteLab!: ReturnType<typeof mkLabel>;
  private roomsHeader!: StackPanel;
  private roomsTitleRow!: StackPanel;
  private roomsTitleLab!: ReturnType<typeof mkLabel>;
  private refreshBtn!: Button;
  private roomsBox!: StackPanel;
  private pageRow!: StackPanel;
  private pagePrev!: Button;
  private pageNext!: Button;
  private pageLabel!: ReturnType<typeof mkLabel>;

  private lobbyCodeLab!: ReturnType<typeof mkLabel>;
  private lobbySeats!: ReturnType<typeof mkLabel>;
  private lobbyCard!: Container;
  private lobbyPeopleCircle!: Rectangle;
  private lobbyCopyBtn!: Button;
  private lobbyCopyIcon!: GuiImage;
  private lobbyPlayers!: StackPanel;
  private lobbyNoteLab!: ReturnType<typeof mkLabel>;
  private startBtn!: Button;
  private leaveBtn!: Button;
  private lobbyStartIcon!: GuiImage;

  private pendingBox!: Container;
  private pendingLab!: ReturnType<typeof mkLabel>;
  private pendingRoomState: RoomLobbyView | null = null;
  private pendingReturnBtn!: Button;
  private pendingLeaveBtn!: Button;
  private pendingActions!: StackPanel;

  private rooms: RoomWithServer[] = [];
  private roomsPage = 0;
  private busyFlag = false;
  private roomsLoading = false;
  // Минимальное время показа кольца после нажатия: даже если запрос уже
  // летит и закончится мгновенно, анимация должна быть видна.
  private roomsSpinUntil = 0;
  private roomsTab: '' | 'create' | 'code' = '';
  private page: PageName = 'auth';
  private currentRoom: RoomLobbyView | null = null;
  private lobbyReady = false;
  private started = false;
  private connecting = false;
  // Общий незавершённый вход: второй вызов doConnect ждёт тот же сокет.
  private connectTask: Promise<void> | null = null;
  private boardOpen = false;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private roomsTimer: ReturnType<typeof setInterval> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private roomsSpinner: GuiImage | null = null;
  private spinObserver: { remove(): void } | null = null;

  constructor(app: App) {
    this.app = app;
    this.require30 = loadSettings().require_30;
    this.ctx = {
      openFor: (a, items, cur, cb, w) => popupList(this.popups, a, items, cur, cb, fs(15), w),
    };
  }

  // =============================================================== сборка

  build(root: Container): void {
    this.stopTimers();
    this.stopRoomsSpin();
    this.roomsSpinner = null;
    // Модалка лидерборда живёт в старом дереве и сейчас исчезнет.
    this.boardOpen = false;
    root.clearControls();

    const vw = viewWidth();
    const vh = viewHeight();
    // Контейнер-поля (padding 14) обрезает детей, а скролл берём на 6px шире
    // колонки (запас под полосу прокрутки). Поэтому колонка на 6px уже
    // доступной ширины: иначе скролл вылезает за поля и обрезается слева.
    this.avail = Math.max(240, Math.min(vw - 28 - 6, 536));

    const bg = new GuiImage('onlBg', menuBackdropTexture(vw, vh));
    bg.width = '100%';
    bg.height = '100%';
    bg.stretch = GuiImage.STRETCH_FILL;
    bg.isHitTestVisible = false;
    bg.isPointerBlocker = false;
    root.addControl(bg);

    // Всплывашки (OptionButton-списки) — верхний слой экрана, как в меню.
    this.popups = new Container('onlPopups');
    this.popups.width = '100%';
    this.popups.height = '100%';
    this.popups.isPointerBlocker = false;
    this.popups.isHitTestVisible = false;
    root.addControl(this.popups);

    const margin = new Container('onlMargin');
    margin.width = '100%';
    margin.height = '100%';
    margin.paddingLeft = px(14);
    margin.paddingRight = px(14);
    margin.paddingTop = px(12);
    margin.paddingBottom = px(12);
    root.addControl(margin);

    const scroll = new ScrollViewer('onlScroll');
    scroll.thickness = 0;
    scroll.barSize = 2;
    scroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    scroll.width = px(this.avail + 6);
    scroll.height = px(vh - 24);
    margin.addControl(scroll);
    enableSmoothScroll(scroll);

    const col = new StackPanel('onlCol');
    col.isVertical = true;
    col.spacing = 10;
    col.width = px(this.avail);
    scroll.addControl(col);

    // --- шапка: назад, двухцветный заголовок и строка сервера.
    const head = new Container('onlHead');
    head.width = '100%';
    head.height = px(82);
    col.addControl(head);
    this.backBtnW = 46;
    const backBtn = mkButton('←', {
      height: 46, width: this.backBtnW, fontSize: fs(20), corner: 12,
      theme: { bg: '#20242B', hover: '#2A2F38', press: '#14171C', border: 'rgba(255,255,255,0.2)' },
    });
    backBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    backBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    backBtn.onPointerUpObservable.add(() => this.app.onLeaveOnline());
    head.addControl(backBtn);

    const titleFont = this.fitFontSize();
    const titleRow = hrow(6);
    titleRow.width = px(Math.max(120, this.avail - this.backBtnW - 14));
    titleRow.height = px(46);
    titleRow.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    titleRow.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    titleRow.left = px(this.backBtnW + 10);
    head.addControl(titleRow);
    const titlePlay = mkLabel(t('Игра'), {
      fontSize: titleFont, color: '#FFFFFF', width: Math.ceil(measureTextWidth(t('Игра'), titleFont, true)) + 2,
      height: 46, align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    titlePlay.fontWeight = 'bold';
    titlePlay.isHitTestVisible = false;
    titleRow.addControl(titlePlay);
    const titleOnline = mkLabel(t('по сети'), {
      fontSize: titleFont, color: GOLD,
      width: Math.ceil(measureTextWidth(t('по сети'), titleFont, true)) + 2,
      height: 46, align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    titleOnline.fontWeight = 'bold';
    titleOnline.isHitTestVisible = false;
    titleRow.addControl(titleOnline);

    const statusRow = hrow(8);
    statusRow.width = px(Math.max(120, this.avail - this.backBtnW - 10));
    statusRow.height = px(24);
    statusRow.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    statusRow.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    statusRow.left = px(this.backBtnW + 10);
    statusRow.top = px(50);
    head.addControl(statusRow);

    const serverIcon = new GuiImage('onlServerIcon', menuIconTexture('server', '#A7AFBA', 40));
    serverIcon.width = px(18);
    serverIcon.height = px(18);
    serverIcon.stretch = GuiImage.STRETCH_FILL;
    serverIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    serverIcon.isHitTestVisible = false;
    statusRow.addControl(serverIcon);

    this.statusLab = mkLabel('', {
      fontSize: fs(14), color: NOTE, width: Math.max(80, this.avail - this.backBtnW - 10 - 18 - 8 - 16 - 8),
      height: 24, align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    this.statusLab.isHitTestVisible = false;
    statusRow.addControl(this.statusLab);

    const signal = new GuiImage('onlSignal', menuIconTexture('stats', '#8FBF9F', 40));
    signal.width = px(16);
    signal.height = px(16);
    signal.stretch = GuiImage.STRETCH_FILL;
    signal.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    signal.isHitTestVisible = false;
    statusRow.addControl(signal);

    // Лёгкий силуэт геймпада в шапке: только на широких экранах, чтобы не
    // задевать заголовок при крупном тексте.
    if (this.avail >= 430) {
      const pad = new GuiImage('onlGamepad', menuIconTexture('gamepad', '#B9C2CD', 64));
      pad.width = px(56);
      pad.height = px(56);
      pad.stretch = GuiImage.STRETCH_FILL;
      pad.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
      pad.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      pad.top = px(4);
      pad.left = px(-14);
      pad.alpha = 0.14;
      pad.isHitTestVisible = false;
      pad.isPointerBlocker = false;
      head.addControl(pad);
    }

    const bs = mkNote();
    this.busyLab = bs.lab;
    col.addControl(bs.root);

    // --- страницы
    this.pageAuth = this.buildAuth();
    this.pageRooms = this.buildRooms();
    this.pageLobby = this.buildLobby();
    col.addControl(this.pageAuth);
    col.addControl(this.pageRooms);
    col.addControl(this.pageLobby);

    this.setPage(this.page);
    // Пересборка экрана (например, после входа) создаёт новый список комнат:
    // сразу показываем кэш или пустую карточку, не оставляя блок пустым.
    if (this.page === 'rooms') this.renderRooms();
    this.applyPending(this.app.api.pendingRoom);
    // popups — ПОСЛЕДНИМ ребёнком root: иначе доска лидеров и списки
    // dropdown рисуются под страницами и не получают клики
    if (this.popups.parent) this.popups.parent.removeControl(this.popups);
    root.addControl(this.popups);
    this.updateStatus();
    this.updateButtons();
  }

  private fitFontSize(): number {
    // Заголовок ужимается под «Назад», а не обрезается. Обе половины
    // рисуются жирным, поэтому мерим их тем же начертанием и учитываем
    // промежуток между словами.
    const room = Math.max(120, this.avail - this.backBtnW - 16);
    let size = fs(22);
    while (size > 12) {
      const w = Math.ceil(measureTextWidth(t('Игра'), size, true)) + 2
        + 6
        + Math.ceil(measureTextWidth(t('по сети'), size, true)) + 2;
      if (w <= room) break;
      size -= 1;
    }
    return size;
  }

  // _update_buttons-порт: состояние ВСЕХ кнопок считается здесь, целиком.
  // «Назад», вкладки и пагинация — локальные действия без сети: гаснуть
  // им не с чего. Остальное — запросы и смена сессий. Вызывается и из App
  // (пересборка экрана при смене настроек).
  updateButtons(): void {
    const busy = this.busyFlag;
    // Для входа нужен не просто открытый сокет, а приветствие сервера:
    // connect() возвращает hello, так что этого достаточно.
    const linked = this.app.api.isOpen;
    const authed = Boolean(this.app.api.user);
    const dis = (b: Button, cond: boolean): void => { b.isEnabled = !cond; };
    dis(this.loginBtn, busy || !linked);
    dis(this.yaLoginBtn, busy || !linked);
    dis(this.yaGuestBtn, busy || !linked);
    dis(this.yaUpsellBtn, busy || !linked);
    // Кнопка входа по Yandex ID из комнат: только на Яндексе и пока текущий
    // серверный аккаунт не совпадает с тем, в который мы сами входили по
    // авторизованному Yandex ID. Гостевой lite-ID тоже носит логин «ya:»,
    // поэтому префикса недостаточно — помним uid своего яндексового входа.
    const myYaUid = persistGet(YA_AUTH_UID_KEY) ?? '';
    const login = String(this.app.api.user?.login ?? '');
    const matchesOwnYandexLogin = myYaUid !== '' && login === `ya:${myYaUid}`;
    this.yaUpsellBtn.isVisible = platform.id === 'yandex'
      && !!this.app.api.user && !matchesOwnYandexLogin;
    this.yaUpsellLab.isVisible = this.yaUpsellBtn.isVisible;
    // Кнопку обновления не гасим во время загрузки: нажатие должно
    // показывать кольцо, даже если запрос уже летит.
    dis(this.refreshBtn, !linked || (busy && !this.roomsLoading));
    dis(this.createBtn, busy || !authed);
    dis(this.playBtn, busy || !authed);
    dis(this.joinBtn, busy || !authed);
    dis(this.startBtn, busy || !authed || !this.lobbyReady);
    dis(this.leaveBtn, busy || !authed);
    this.updatePagination();
  }

  // Пагинация — локальный перелист: границы применяем поверх любых гашений.
  private updatePagination(): void {
    const pages = Math.max(1, Math.ceil(this.rooms.length / ROOMS_PAGE_SIZE));
    this.pagePrev.isEnabled = !this.busyFlag && this.roomsPage > 0;
    this.pageNext.isEnabled = !this.busyFlag && this.roomsPage < pages - 1;
  }

  // =============================================================== страница входа

  private buildAuth(): StackPanel {
    return platform.id === 'yandex' ? this.buildYandexAuth() : this.buildGuestAuth();
  }

  // Вход по имени: тёмная карточка на зелёном фоне, крупное поле и одна
  // зелёная кнопка. Без лишних блоков — по мотивам референса.
  private buildGuestAuth(): StackPanel {
    const page = new StackPanel('onlAuth');
    page.isVertical = true;
    page.spacing = 12;
    page.isVisible = false;

    const pad = 18;
    const innerW = Math.max(160, this.avail - pad * 2);
    const cardH = 236;
    const card = softPanel({
      bg: '#191C22E6',
      border: 'rgba(255,255,255,0.16)',
      thickness: 1,
      corner: 18,
      height: cardH,
    });
    card.root.width = '100%';
    page.addControl(card.root);

    const people = new GuiImage('onlAuthPeople', menuIconTexture('people', '#FFFFFF', 48));
    people.width = px(32);
    people.height = px(32);
    people.stretch = GuiImage.STRETCH_FILL;
    people.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    people.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    people.left = px(pad);
    people.top = px(16);
    people.isHitTestVisible = false;
    card.root.addControl(people);

    const headTitle = mkLabel(t('Вход'), {
      fontSize: fs(24), color: '#FFFFFF', width: Math.max(80, innerW - 44), height: 34,
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    headTitle.fontWeight = 'bold';
    headTitle.left = px(pad + 44);
    headTitle.top = px(15);
    headTitle.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    headTitle.isHitTestVisible = false;
    card.root.addControl(headTitle);

    const fieldTop = 62;
    this.nickEdit = mkField(t('Имя в игре'), { width: innerW });
    this.nickEdit.height = px(52);
    this.nickEdit.background = '#12151A';
    this.nickEdit.focusedBackground = '#191D24';
    this.nickEdit.fontSize = fs(16);
    this.nickEdit.thickness = 1;
    this.nickEdit.placeholderColor = '#8C95A1';
    this.nickEdit.margin = '40px';
    this.nickEdit.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.nickEdit.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.nickEdit.left = px(pad);
    this.nickEdit.top = px(fieldTop);
    setInputMaxLength(this.nickEdit, MAX_NAME_LEN);
    card.root.addControl(this.nickEdit);

    const person = new GuiImage('onlAuthPerson', menuIconTexture('person', '#A0A9B5', 40));
    person.width = px(20);
    person.height = px(20);
    person.stretch = GuiImage.STRETCH_FILL;
    person.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    person.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    person.left = px(pad + 13);
    person.top = px(fieldTop + 16);
    person.isHitTestVisible = false;
    person.isPointerBlocker = false;
    card.root.addControl(person);

    const clear = new Rectangle('onlAuthClear');
    clear.width = px(26);
    clear.height = px(26);
    clear.cornerRadius = 13;
    clear.thickness = 0;
    clear.background = '#FFFFFF14';
    clear.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    clear.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    clear.left = px(-(pad + 10));
    clear.top = px(fieldTop + 13);
    clear.isPointerBlocker = true;
    clear.hoverCursor = 'pointer';
    clear.onPointerUpObservable.add(() => {
      this.nickEdit.text = '';
    });
    card.root.addControl(clear);
    const clearX = mkLabel('×', {
      fontSize: fs(18), color: '#C6CDD6', width: px(26), height: px(26),
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    clearX.isHitTestVisible = false;
    clear.addControl(clearX);

    const loginLabel = t('Войти');
    const loginFont = fs(21);
    this.loginBtn = mkButton(loginLabel, {
      height: 58,
      width: innerW,
      fontSize: loginFont,
      corner: 14,
      theme: {
        bg: '#3C6E57', hover: '#487F65', press: '#305944', border: 'rgba(163,206,182,0.42)',
      },
      onClick: () => void this.doGuestLogin(),
    });
    this.loginBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    this.loginBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.loginBtn.top = px(126);
    this.loginBtn.textBlock!.fontWeight = 'bold';
    const loginTextW = measureTextWidth(loginLabel, loginFont);
    const enter = new GuiImage('onlAuthEnter', menuIconTexture('enter', '#FFFFFF', 48));
    enter.width = px(24);
    enter.height = px(24);
    enter.stretch = GuiImage.STRETCH_FILL;
    enter.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    enter.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    enter.left = px(-(loginTextW / 2 + 20));
    enter.isHitTestVisible = false;
    enter.isPointerBlocker = false;
    this.loginBtn.addControl(enter);
    card.root.addControl(this.loginBtn);

    this.authNoteLab = mkLabel('', {
      fontSize: fs(13), color: NOTE, width: innerW, height: 22,
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    this.authNoteLab.left = px(pad);
    this.authNoteLab.top = px(196);
    this.authNoteLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.authNoteLab.isVisible = false;
    this.authNoteLab.isHitTestVisible = false;
    card.root.addControl(this.authNoteLab);

    // На обычных площадках Яндекс-ветка выключена, но её поля должны
    // существовать: updateButtons() обращается к ним без проверки платформы.
    this.yaInfoLab = mkLabel('', { fontSize: 12, width: 10, height: 10 });
    this.yaInfoLab.isVisible = false;
    this.yaLoginBtn = accentButton(t('Войти через Яндекс'), BUTTON_STYLE.online, ROUND_H, fs(16));
    this.yaLoginBtn.isVisible = false;
    this.yaGuestBtn = greyButton(t('Продолжить гостем'), ROUND_H, fs(16));
    this.yaGuestBtn.isVisible = false;

    return page;
  }

  // Яндекс-версия сохраняет прежнюю логику: сначала вход через Яндекс ID,
  // затем при желании гостевая форма с именем.
  private buildYandexAuth(): StackPanel {
    const page = new StackPanel('onlAuth');
    page.isVertical = true;
    page.spacing = 12;
    page.isVisible = false;

    page.addControl(headerLabel(t('Онлайн через Яндекс ID'), fs(19)));

    const benefit = t('Вход через Яндекс привязывает сетевые результаты к профилю, использует имя из Яндекса и открывает таблицу Яндекс Игр. Гостевой режим тоже позволяет играть по сети, но гостевой прогресс может не восстановиться при смене устройства или профиля.');
    const benefitW = Math.max(160, this.avail - 24);
    const benefitText = wrapTextToWidth(benefit, benefitW, fs(14));
    this.yaInfoLab = mkLabel(benefitText, {
      fontSize: fs(14), color: WHITE85, width: '100%',
      height: estimateWrappedTextHeight(benefitText, benefitW, fs(14)) + 8,
      noWrap: false, align: 'center', vAlign: 'center',
    });
    page.addControl(this.yaInfoLab);

    this.yaLoginBtn = accentButton(t('Войти через Яндекс'), BUTTON_STYLE.online, ROUND_H, fs(16));
    this.yaLoginBtn.onPointerUpObservable.add(() => void this.signInWithYandex(true));
    page.addControl(this.yaLoginBtn);

    this.yaGuestBtn = greyButton(t('Продолжить гостем'), ROUND_H, fs(16));
    this.yaGuestBtn.onPointerUpObservable.add(() => this.showGuestForm());
    page.addControl(this.yaGuestBtn);

    this.nickEdit = mkField(t('Имя в игре'));
    this.nickEdit.isVisible = false;
    this.nickEdit.height = px(52);
    this.nickEdit.background = '#12151A';
    this.nickEdit.focusedBackground = '#191D24';
    this.nickEdit.placeholderColor = '#8C95A1';
    setInputMaxLength(this.nickEdit, MAX_NAME_LEN);
    page.addControl(this.nickEdit);

    this.loginBtn = mkButton(t('Войти'), {
      height: 56, fontSize: fs(20), corner: 14,
      theme: { bg: '#3C6E57', hover: '#487F65', press: '#305944', border: 'rgba(163,206,182,0.42)' },
      onClick: () => void this.doGuestLogin(),
    });
    this.loginBtn.width = '100%';
    this.loginBtn.isVisible = false;
    page.addControl(this.loginBtn);

    this.authNoteLab = mkNote().lab;
    this.authNoteLab.isVisible = false;
    page.addControl(this.authNoteLab);
    return page;
  }

  // =============================================================== страница комнат

  private buildRooms(): StackPanel {
    const page = new StackPanel('onlRooms');
    page.isVertical = true;
    page.spacing = 12;
    page.isVisible = false;

    // --- баннер «вы всё ещё в комнате» (net.gd pending_room)
    this.pendingBox = new Container('onlPending');
    this.pendingBox.width = '100%';
    this.pendingBox.height = px(80);
    this.pendingBox.clipChildren = false;
    this.pendingBox.isVisible = false;
    const pendingFill = new Rectangle('pendingFill');
    pendingFill.cornerRadius = 10;
    pendingFill.thickness = 2;
    pendingFill.color = NEUTRAL.accent;
    pendingFill.background = 'rgba(255,213,79,0.14)';
    pendingFill.width = '100%';
    pendingFill.height = '100%';
    pendingFill.isHitTestVisible = false;
    this.pendingBox.addControl(pendingFill);
    this.pendingLab = mkLabel('', { fontSize: fs(13), color: WHITE90, height: SMALL_H, noWrap: false, align: 'left', vAlign: 'top' });
    this.pendingLab.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.pendingLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.pendingLab.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.pendingBox.addControl(this.pendingLab);
    this.pendingActions = new StackPanel('pendingActions');
    this.pendingActions.isVertical = false;
    this.pendingActions.spacing = 8;
    this.pendingBox.addControl(this.pendingActions);
    this.pendingReturnBtn = greyButton(t('Вернуться'), SMALL_H, fs(13), 96);
    this.pendingReturnBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.pendingReturnBtn.onPointerUpObservable.add(() => { void this.returnToPending(); });
    this.pendingActions.addControl(this.pendingReturnBtn);
    this.pendingLeaveBtn = greyButton(t('Покинуть'), SMALL_H, fs(13), 88);
    this.pendingLeaveBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.pendingLeaveBtn.onPointerUpObservable.add(() => { void this.dropPending(); });
    this.pendingActions.addControl(this.pendingLeaveBtn);
    page.addControl(this.pendingBox);

    const playLabel = t('Играть по сети');
    const playFont = fsCapped(20, 1);
    this.playBtn = accentButton(playLabel, NEUTRAL_BUTTON.action, 58, playFont);
    this.playBtn.textBlock!.fontWeight = 'bold';
    this.playBtn.onPointerUpObservable.add(() => void this.doQuick());
    page.addControl(this.playBtn);
    // Только стрелка справа: геймпад дублировал смысл кнопки и спорил с
    // подписью. Текст остаётся по центру.
    const playChev = new GuiImage('onlPlayChev', menuIconTexture('right', '#FFFFFF', 48));
    playChev.width = px(18);
    playChev.height = px(18);
    playChev.stretch = GuiImage.STRETCH_FILL;
    playChev.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    playChev.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    playChev.left = px(-16);
    playChev.isHitTestVisible = false;
    playChev.isPointerBlocker = false;
    this.playBtn.addControl(playChev);

    // Таблица лидеров — не главное действие экрана: компактная тёмная
    // кнопка с иконкой кубка.
    const boardLabel = t('Таблица лидеров');
    this.boardBtn = greyButton(boardLabel, 46, fsCapped(15, 1));
    if (this.boardBtn.textBlock) this.boardBtn.textBlock.color = '#E7EBF1';
    this.boardBtn.onPointerUpObservable.add(() => void this.openBoard());
    page.addControl(this.boardBtn);
    const boardTextW = measureTextWidth(boardLabel, fsCapped(15, 1));
    const trophy = new GuiImage('onlBoardTrophy', menuIconTexture('trophy', '#FFD54F', 48));
    trophy.width = px(20);
    trophy.height = px(20);
    trophy.stretch = GuiImage.STRETCH_FILL;
    trophy.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    trophy.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    trophy.left = px(-(boardTextW / 2 + 18));
    trophy.isHitTestVisible = false;
    trophy.isPointerBlocker = false;
    this.boardBtn.addControl(trophy);

    // Гость на Яндексе позже может войти по Yandex ID: пояснение и кнопка
    // появляются, когда текущий аккаунт не яндексовый.
    this.yaUpsellLab = mkLabel(t('Войдите через Яндекс ID, чтобы сохранить прогресс'), {
      fontSize: fs(13), color: NOTE, width: '100%', height: 34, noWrap: false, align: 'center',
    });
    this.yaUpsellLab.isVisible = false;
    page.addControl(this.yaUpsellLab);
    this.yaUpsellBtn = accentButton(t('Войти через Яндекс'), BUTTON_STYLE.online, ROUND_H, fs(16));
    this.yaUpsellBtn.isVisible = false;
    this.yaUpsellBtn.onPointerUpObservable.add(() => void this.signInWithYandex(false));
    page.addControl(this.yaUpsellBtn);

    // --- вкладки: видна только одна форма, в начале — ни одной.
    // На телефоне — в колонку, чтобы подписи не ужимались; на планшете и
    // десктопе — в ряд.
    const stackTabs = viewWidth() < 430;
    const tabs = new StackPanel('onlTabs');
    tabs.isVertical = stackTabs;
    tabs.spacing = 8;
    tabs.width = '100%';
    tabs.height = px(stackTabs ? 46 * 2 + 8 : 46);
    tabs.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    page.addControl(tabs);
    this.tabCreateBtn = this.tabButton(t('Создать комнату'), 'create', tabs, !stackTabs);
    this.tabCodeBtn = this.tabButton(t('Войти по коду'), 'code', tabs, !stackTabs);

    // --- формы создания и входа: две карточки, видна только выбранная.
    const formLabelFont = fs(12);
    const formFieldFont = fs(15);
    const formLabelH = Math.max(18, Math.ceil(formLabelFont * 1.5));
    const formFieldH = Math.max(FIELD_H, Math.ceil(formFieldFont * 1.7) + 14);
    const formInnerW = Math.max(160, this.avail - 32);
    const formPad = 14;
    const formGap = 10;

    const labelBlock = (text: string): { ctl: ReturnType<typeof mkLabel>; h: number } => {
      const wrapped = wrapTextToWidth(text, formInnerW, formLabelFont);
      const h = Math.max(
        formLabelH,
        Math.ceil(estimateWrappedTextHeight(wrapped, formInnerW, formLabelFont)),
      );
      const ctl = mkLabel(wrapped, {
        fontSize: formLabelFont, color: '#AEB6C2', width: formInnerW, height: h,
        align: 'left', hAlign: 'left', vAlign: 'top', noWrap: false,
      });
      ctl.isHitTestVisible = false;
      return { ctl, h };
    };

    // Поле в графитовой рамке: сам InputText без собственного фона,
    // чтобы подсветка фокуса была общей с карточкой.
    const fieldShell = (
      placeholder: string,
      secret = false,
    ): { root: Container; input: InputText; h: number } => {
      const shell = softPanel({
        bg: '#151920', border: 'rgba(255,255,255,0.10)', thickness: 1, corner: 11,
      });
      shell.root.width = '100%';
      shell.root.height = px(formFieldH);
      const input = mkField(placeholder, { secret });
      input.width = '100%';
      input.height = px(formFieldH);
      input.fontSize = formFieldFont;
      input.color = '#EDEFF3';
      input.placeholderColor = '#8C95A1';
      input.background = '';
      input.focusedBackground = '';
      input.thickness = 0;
      shell.root.addControl(input);
      input.onFocusObservable.add(() => {
        shell.fill.color = '#FFD54F';
        shell.fill.background = '#1A1F27';
      });
      input.onBlurObservable.add(() => {
        shell.fill.color = 'rgba(255,255,255,0.10)';
        shell.fill.background = '#151920';
      });
      return { root: shell.root, input, h: formFieldH };
    };

    const fieldGroup = (
      label: string,
      field: { root: Container; h: number },
    ): { root: StackPanel; h: number } => {
      const lb = labelBlock(label);
      const g = new StackPanel('formFieldGroup');
      g.isVertical = true;
      g.spacing = 5;
      g.width = '100%';
      g.height = px(lb.h + 5 + field.h);
      g.addControl(lb.ctl);
      g.addControl(field.root);
      return { root: g, h: lb.h + 5 + field.h };
    };

    const makeCard = (): { card: ReturnType<typeof softPanel>; body: StackPanel } => {
      const card = softPanel({
        bg: '#1F232BF2', border: 'rgba(255,255,255,0.08)', thickness: 1, corner: 16,
      });
      card.root.width = '100%';
      const body = new StackPanel('formCardBody');
      body.isVertical = true;
      body.spacing = formGap;
      body.width = '100%';
      body.paddingLeft = px(16);
      body.paddingRight = px(16);
      body.paddingTop = px(formPad);
      body.paddingBottom = px(formPad);
      card.root.addControl(body);
      return { card, body };
    };

    const finishCard = (card: ReturnType<typeof softPanel>, body: StackPanel): void => {
      const kids = body.children;
      const sum = kids.reduce((acc, c) => acc + (Number.parseFloat(String(c.height)) || 0), 0)
        + body.spacing * Math.max(0, kids.length - 1)
        + formPad * 2;
      body.height = px(sum);
      card.root.height = px(sum);
    };

    const formHeader = (
      icon: 'people' | 'enter',
      title: string,
    ): Container => {
      const row = hrow(12);
      row.width = '100%';
      row.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
      const iconBox = new Rectangle('formHeadIcon');
      iconBox.width = px(40);
      iconBox.height = px(40);
      iconBox.cornerRadius = 12;
      iconBox.thickness = 0;
      iconBox.background = 'rgba(255,213,79,0.14)';
      iconBox.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      const img = new GuiImage('formHeadImg', menuIconTexture(icon, '#FFD54F', 64));
      img.width = px(22);
      img.height = px(22);
      img.stretch = GuiImage.STRETCH_FILL;
      img.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      img.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      img.isHitTestVisible = false;
      iconBox.addControl(img);
      row.addControl(iconBox);

      const textW = Math.max(80, formInnerW - 56);
      const titleFont = fitTextFontSize(title, textW, fs(19), 14, true);
      const titleH = Math.ceil(titleFont * 1.3);
      const titleLab = mkLabel(title, {
        fontSize: titleFont, color: '#F2F4F8', width: textW, height: titleH,
        align: 'left', hAlign: 'left', vAlign: 'top', noWrap: true,
      });
      titleLab.fontWeight = 'bold';
      titleLab.isHitTestVisible = false;
      row.addControl(titleLab);
      row.height = px(Math.max(40, titleH));
      return row;
    };

    const formCta = (
      label: string,
      onClick: () => void,
    ): { btn: Button; h: number } => {
      const ctaFont = fitTextFontSize(label, formInnerW - 48, fs(16), 12, true);
      const h = Math.max(50, Math.ceil(ctaFont * 1.6) + 16);
      const btn = accentButton(label, FORM_CTA_THEME, h, ctaFont);
      btn.width = '100%';
      btn.textBlock!.fontWeight = 'bold';
      btn.onPointerUpObservable.add(onClick);
      return { btn, h };
    };

    // --- создать (за вкладкой)
    this.createBox = new StackPanel('onlCreate');
    this.createBox.isVertical = true;
    this.createBox.spacing = 0;
    this.createBox.isVisible = false;
    page.addControl(this.createBox);
    {
      const { card, body } = makeCard();
      this.createBox.addControl(card.root);
      body.addControl(formHeader(
        'people',
        t('Создать комнату'),
      ));
      const nameField = fieldShell(t('Например: Друзья'));
      this.roomName = nameField.input;
      setInputMaxLength(this.roomName, 32);
      body.addControl(fieldGroup(t('Название комнаты'), nameField).root);

      const passField = fieldShell(t('Введите пароль'), true);
      this.roomPass = passField.input;
      body.addControl(fieldGroup(t('Пароль (необязательно)'), passField).root);

      const seatsItems: string[] = [];
      for (let n = 2; n <= 5; n += 1) seatsItems.push(t('мест: %d', n));
      const seatsLb = labelBlock(t('Максимум игроков'));
      const seatsGroup = new StackPanel('formSeatsGroup');
      seatsGroup.isVertical = true;
      seatsGroup.spacing = 5;
      seatsGroup.width = '100%';
      seatsGroup.height = px(seatsLb.h + 5 + formFieldH);
      seatsGroup.addControl(seatsLb.ctl);
      this.seatsDropdown = dropdownRow('', this.ctx, {
        height: formFieldH, fontSize: formFieldFont, btnWidth: formInnerW,
      });
      this.seatsDropdown.setOptions(seatsItems, 1, () => undefined);
      const seatsLbl = this.seatsDropdown.root.children[0] as Control;
      seatsLbl.isVisible = false;
      this.seatsDropdown.root.width = '100%';
      this.seatsDropdown.root.height = px(formFieldH);
      this.seatsDropdown.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      const seatsBtn = this.seatsDropdown.root.children[1] as Button;
      rethemeButton(seatsBtn, FORM_FIELD_THEME);
      seatsBtn.width = px(formInnerW);
      seatsBtn.height = px(formFieldH);
      seatsGroup.addControl(this.seatsDropdown.root);
      body.addControl(seatsGroup);

      const chk = checkboxRow(t('Первый ход: от 30'), this.require30, {
        height: Math.max(38, Math.ceil(fs(15) * 1.6)),
        fontSize: formFieldFont,
        color: NEUTRAL.accent,
        onChange: (v) => { this.require30 = v; },
      });
      chk.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
      body.addControl(chk.root);

      const cta = formCta(t('Создать комнату'), () => void this.doCreate());
      this.createBtn = cta.btn;
      body.addControl(cta.btn);
      finishCard(card, body);
    }

    // --- по коду (за вкладкой)
    this.codeBox = new StackPanel('onlCode');
    this.codeBox.isVertical = true;
    this.codeBox.spacing = 0;
    this.codeBox.isVisible = false;
    page.addControl(this.codeBox);
    {
      const { card, body } = makeCard();
      this.codeBox.addControl(card.root);
      body.addControl(formHeader(
        'enter',
        t('Войти по коду'),
      ));
      const codeField = fieldShell(t('Например: 3JXVG'));
      this.joinCode = codeField.input;
      body.addControl(fieldGroup(t('Код комнаты'), codeField).root);

      const passField = fieldShell(t('Пароль, если есть'), true);
      this.joinPass = passField.input;
      body.addControl(fieldGroup(t('Пароль (необязательно)'), passField).root);

      const cta = formCta(t('Войти в комнату'), () =>
        void this.doJoin(this.joinCode.text.trim().toUpperCase(), this.joinPass.text));
      this.joinBtn = cta.btn;
      body.addControl(cta.btn);
      finishCard(card, body);
    }

    // --- список: счётчик комнат и обновление в одной строке с заголовком.
    // Отдельная строка «Комнат найдено: 0» дублировала пустое состояние,
    // а кнопка «Обновить» занимала ещё одну строку.
    this.roomsHeader = new StackPanel('roomsHeader');
    this.roomsHeader.isVertical = true;
    this.roomsHeader.width = '100%';
    this.roomsHeader.spacing = 4;
    page.addControl(this.roomsHeader);

    this.roomsTitleRow = hrow(8);
    this.roomsTitleRow.width = '100%';
    this.roomsTitleRow.height = px(44);
    this.roomsHeader.addControl(this.roomsTitleRow);

    this.roomsTitleLab = mkLabel(t('Все комнаты'), {
      fontSize: fs(19), color: WHITE90, width: Math.max(120, this.avail - 52),
      height: 44, align: 'left', hAlign: 'left', vAlign: 'center',
    });
    this.roomsTitleLab.fontWeight = 'bold';
    this.roomsTitleRow.addControl(this.roomsTitleLab);

    this.refreshBtn = greyButton('↻', 44, fs(20), 44);
    this.refreshBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    this.refreshBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.refreshBtn.onPointerUpObservable.add(() => {
      // Нажатие всегда показывает загрузку, даже если обновление уже идёт
      // под капотом: вторую загрузку не запускаем, ждём текущую.
      this.roomsSpinUntil = performance.now() + 700;
      this.setRoomsSpin(true);
      if (!this.roomsLoading && !this.busyFlag) {
        void this.refreshRooms(false);
      } else {
        // Спиннер не должен крутиться вечно, если запрос так и не начался.
        window.setTimeout(() => {
          if (!this.roomsLoading) this.endRoomsSpin();
        }, 700);
      }
    });
    this.roomsSpinner = new GuiImage('roomsSpinner', spinnerTexture('#9AA3AF', 48));
    this.roomsSpinner.width = px(22);
    this.roomsSpinner.height = px(22);
    this.roomsSpinner.stretch = GuiImage.STRETCH_FILL;
    this.roomsSpinner.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    this.roomsSpinner.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.roomsSpinner.isVisible = false;
    this.roomsSpinner.isHitTestVisible = false;
    this.roomsSpinner.isPointerBlocker = false;
    this.refreshBtn.addControl(this.roomsSpinner);
    this.roomsTitleRow.addControl(this.refreshBtn);

    // Примечание нужно только для ошибок загрузки; успешный счётчик живёт
    // в заголовке.
    this.roomsNoteLab = mkLabel('', {
      fontSize: fs(15), color: NOTE, width: '100%', height: SMALL_H,
      noWrap: false, align: 'left', vAlign: 'top',
    });
    this.roomsNoteLab.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.roomsNoteLab.isVisible = false;
    this.roomsHeader.addControl(this.roomsNoteLab);
    this.layoutRoomsHeader();

    this.roomsBox = new StackPanel('onlRoomsBox');
    this.roomsBox.isVertical = true;
    this.roomsBox.spacing = 4;
    this.roomsBox.width = '100%';
    this.roomsBox.height = px(ROOMS_MIN_H);
    page.addControl(this.roomsBox);

    // --- пагинация: видна, только если страниц больше одной
    this.pageRow = hrow(8);
    this.pageRow.width = '100%';
    this.pageRow.height = px(SMALL_H);
    this.pageRow.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    this.pageRow.isVisible = false;
    page.addControl(this.pageRow);
    this.pagePrev = greyButton(t('‹'), SMALL_H, fs(16), 44);
    this.pagePrev.onPointerUpObservable.add(() => this.pageStep(-1));
    this.pageRow.addControl(this.pagePrev);
    this.pageLabel = mkLabel('', { fontSize: fs(15), color: 'rgba(255,255,255,0.7)', width: 120, height: SMALL_H });
    this.pageRow.addControl(this.pageLabel);
    this.pageNext = greyButton(t('›'), SMALL_H, fs(16), 44);
    this.pageNext.onPointerUpObservable.add(() => this.pageStep(1));
    this.pageRow.addControl(this.pageNext);

    return page;
  }

  // Карточка комнаты растёт под реальный текст: при крупном кегле строка
  // мест переносится, а кнопка копирования уезжает вниз, а не обрезается.
  private layoutLobbyCard(): void {
    if (!this.lobbyCard || !this.lobbyCodeLab || !this.lobbySeats
      || !this.lobbyCopyBtn || !this.lobbyCopyIcon || !this.lobbyPeopleCircle) return;
    const pad = 14;
    const textLeft = pad + 66 + 14;
    const textW = Math.max(120, this.avail - textLeft - pad);

    const codeSample = this.lobbyCodeLab.text || t('Комната %s', 'XXXXX');
    const codeFont = fitTextFontSize(codeSample, textW, fs(24), 15, true);
    const codeH = Math.ceil(codeFont * 1.3);
    this.lobbyCodeLab.fontSize = codeFont;
    this.lobbyCodeLab.width = px(textW);
    this.lobbyCodeLab.height = px(codeH);
    this.lobbyCodeLab.left = px(textLeft);
    this.lobbyCodeLab.top = px(pad);

    const seatsSample = this.lobbySeats.text
      || t('%s · Свободно %d из %d · Первый ход: %s', 'Россия 2', 3, 4, t('от 30'));
    const seatsFont = fs(13);
    const seatsWrapped = wrapTextToWidth(seatsSample, textW, seatsFont);
    const seatsH = Math.max(Math.ceil(seatsFont * 1.4), estimateWrappedTextHeight(seatsWrapped, textW, seatsFont));
    this.lobbySeats.fontSize = seatsFont;
    this.lobbySeats.width = px(textW);
    this.lobbySeats.height = px(seatsH + 2);
    this.lobbySeats.left = px(textLeft);
    this.lobbySeats.top = px(pad + codeH + 2);

    const copyText = this.lobbyCopyBtn.textBlock?.text ?? t('Скопировать код');
    const copyBase = fs(14);
    const copyW = Math.max(96, Math.min(textW, Math.ceil(measureTextWidth(copyText, copyBase)) + 54));
    const copyFont = fitTextFontSize(copyText, copyW - 54, copyBase, 11);
    const copyH = Math.max(38, Math.ceil(copyFont * 1.35) + 12);
    this.lobbyCopyBtn.fontSize = copyFont;
    this.lobbyCopyBtn.width = px(copyW);
    this.lobbyCopyBtn.height = px(copyH);
    this.lobbyCopyBtn.left = px(textLeft);
    this.lobbyCopyBtn.top = px(pad + codeH + 2 + seatsH + 10);
    this.lobbyCopyIcon.left = px(-(Math.ceil(measureTextWidth(copyText, copyFont)) / 2 + 14));

    const cardH = Math.max(154, pad + codeH + 2 + seatsH + 10 + copyH + pad);
    this.lobbyCard.height = px(cardH);
    this.lobbyPeopleCircle.top = px(Math.max(16, Math.round((cardH - 66) / 2)));
  }

  private tabButton(label: string, tab: 'create' | 'code', row: StackPanel, sideBySide: boolean): Button {
    const active = (): boolean => this.roomsTab === tab;
    // В ряд — половина ширины; в колонке — вся ширина.
    const w = sideBySide ? Math.max(90, Math.floor((this.avail - 8) / 2)) : this.avail;
    const font = fs(16);
    const b = greyButton(label, 46, font, w);
    b.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    b.onPointerEnterObservable.add(() => { b.background = active() ? TAB_ACTIVE.hover : GREY_THEME.hover; });
    b.onPointerOutObservable.add(() => { b.background = active() ? TAB_ACTIVE.bg : GREY_THEME.bg; });
    b.onPointerUpObservable.add(() => {
      this.roomsTab = active() ? '' : tab;
      this.syncRoomsTab();
    });
    row.addControl(b);
    return b;
  }

  private syncRoomsTab(): void {
    this.createBox.isVisible = this.roomsTab === 'create';
    this.codeBox.isVisible = this.roomsTab === 'code';
    const paint = (btn: Button, on: boolean): void => {
      rethemeButton(btn, on ? TAB_ACTIVE : GREY_THEME);
      if (btn.textBlock) {
        btn.textBlock.color = on ? '#2A2415' : '#DCE1E8';
        btn.textBlock.fontWeight = on ? 'bold' : 'normal';
      }
    };
    paint(this.tabCreateBtn, this.roomsTab === 'create');
    paint(this.tabCodeBtn, this.roomsTab === 'code');
  }

  // =============================================================== страница лобби комнаты

  private buildLobby(): StackPanel {
    const page = new StackPanel('onlLobby');
    page.isVertical = true;
    page.spacing = 12;
    page.isVisible = false;

    const pad = 14;
    const card = softPanel({
      bg: '#1B1F26EE',
      border: 'rgba(255,213,79,0.45)',
      thickness: 2,
      corner: 20,
      height: 154,
    });
    card.root.width = '100%';
    this.lobbyCard = card.root;
    page.addControl(card.root);

    const peopleCircle = new Rectangle('onlLobbyPeopleBg');
    peopleCircle.width = px(66);
    peopleCircle.height = px(66);
    peopleCircle.cornerRadius = 33;
    peopleCircle.thickness = 1;
    peopleCircle.color = 'rgba(255,213,79,0.4)';
    peopleCircle.background = '#20242B';
    peopleCircle.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    peopleCircle.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    peopleCircle.left = px(pad);
    peopleCircle.top = px(26);
    peopleCircle.isHitTestVisible = false;
    this.lobbyPeopleCircle = peopleCircle;
    card.root.addControl(peopleCircle);
    const peopleIcon = new GuiImage('onlLobbyPeople', menuIconTexture('people', '#FFD54F', 64));
    peopleIcon.width = px(38);
    peopleIcon.height = px(38);
    peopleIcon.stretch = GuiImage.STRETCH_FILL;
    peopleIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    peopleIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    peopleIcon.isHitTestVisible = false;
    peopleCircle.addControl(peopleIcon);

    const textLeft = pad + 66 + 14;
    const textW = Math.max(120, this.avail - textLeft - pad);
    this.lobbyCodeLab = mkLabel('', {
      fontSize: fs(24), color: '#FFFFFF', width: textW, height: 32,
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    this.lobbyCodeLab.fontWeight = 'bold';
    this.lobbyCodeLab.left = px(textLeft);
    this.lobbyCodeLab.top = px(18);
    this.lobbyCodeLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.lobbyCodeLab.isHitTestVisible = false;
    card.root.addControl(this.lobbyCodeLab);

    this.lobbySeats = mkLabel('', {
      fontSize: fs(13), color: '#A6AFBA', width: textW, height: 38,
      align: 'left', hAlign: 'left', vAlign: 'top', noWrap: false,
    });
    this.lobbySeats.left = px(textLeft);
    this.lobbySeats.top = px(52);
    this.lobbySeats.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.lobbySeats.isHitTestVisible = false;
    card.root.addControl(this.lobbySeats);

    const copyText = t('Скопировать код');
    const copyFont = fs(14);
    const copyW = Math.min(textW, Math.ceil(measureTextWidth(copyText, copyFont)) + 54);
    const copyBtn = mkButton(copyText, {
      height: 38,
      width: copyW,
      fontSize: copyFont,
      corner: 12,
      theme: {
        bg: '#20242B', hover: '#2A2F38', press: '#14171C', border: 'rgba(255,213,79,0.5)',
      },
      onClick: () => void this.doCopyCode(),
    });
    copyBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    copyBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    copyBtn.left = px(textLeft);
    copyBtn.top = px(96);
    this.lobbyCopyBtn = copyBtn;
    const copyIcon = new GuiImage('onlLobbyCopy', menuIconTexture('copy', '#FFD54F', 40));
    copyIcon.width = px(17);
    copyIcon.height = px(17);
    copyIcon.stretch = GuiImage.STRETCH_FILL;
    copyIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    copyIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    copyIcon.left = px(-(Math.ceil(measureTextWidth(copyText, copyFont)) / 2 + 14));
    copyIcon.isHitTestVisible = false;
    copyIcon.isPointerBlocker = false;
    this.lobbyCopyIcon = copyIcon;
    copyBtn.addControl(copyIcon);
    card.root.addControl(copyBtn);
    this.layoutLobbyCard();

    // ===== «Места в комнате» =====
    const secRow = new Container('onlLobbySeatsTitle');
    secRow.width = '100%';
    secRow.height = px(30);
    page.addControl(secRow);
    const pin = new GuiImage('onlLobbyPin', menuIconTexture('pin', '#FFD54F', 40));
    pin.width = px(16);
    pin.height = px(16);
    pin.stretch = GuiImage.STRETCH_FILL;
    pin.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    pin.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    pin.left = px(2);
    pin.isHitTestVisible = false;
    secRow.addControl(pin);
    const seatsTitle = t('Места в комнате');
    // Заголовок рисуется жирным: мерим тем же начертанием, иначе при
    // крупном тексте последняя буква обрезалась.
    const seatsFont = fitTextFontSize(seatsTitle, Math.max(120, this.avail - 50), fs(16), 12, true);
    const seatsTextW = Math.ceil(measureTextWidth(seatsTitle, seatsFont, true)) + 2;
    const seatsLab = mkLabel(seatsTitle, {
      fontSize: seatsFont, color: '#FFFFFF', width: seatsTextW, height: 30,
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    seatsLab.fontWeight = 'bold';
    seatsLab.left = px(24);
    seatsLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    seatsLab.isHitTestVisible = false;
    secRow.addControl(seatsLab);
    const secLine = new Rectangle('onlLobbySeatsLine');
    secLine.width = px(Math.max(16, this.avail - (24 + seatsTextW + 12)));
    secLine.height = px(1);
    secLine.thickness = 0;
    secLine.background = '#FFFFFF33';
    secLine.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    secLine.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    secLine.left = px(24 + seatsTextW + 10);
    secLine.isHitTestVisible = false;
    secRow.addControl(secLine);

    this.lobbyPlayers = new StackPanel('onlPlayers');
    this.lobbyPlayers.isVertical = true;
    this.lobbyPlayers.spacing = 6;
    this.lobbyPlayers.width = '100%';
    this.lobbyPlayers.height = px(PLAYERS_MIN_H);
    page.addControl(this.lobbyPlayers);

    // ===== пояснение =====
    const infoText = t('Для начала нужны двое живых игроков — остальные места займут боты.');
    const infoFont = fs(13);
    const infoW = Math.max(120, this.avail - 56 - 14);
    const infoTextWrapped = wrapTextToWidth(infoText, infoW, infoFont);
    const infoTextH = estimateWrappedTextHeight(infoTextWrapped, infoW, infoFont);
    const infoH = Math.max(66, infoTextH + 22);
    const info = softPanel({
      bg: '#20242BCC', border: '#FFFFFF14', thickness: 1, corner: 14, height: infoH,
    });
    info.root.width = '100%';
    page.addControl(info.root);
    const infoCircle = new Rectangle('onlLobbyInfoBg');
    infoCircle.width = px(28);
    infoCircle.height = px(28);
    infoCircle.cornerRadius = 14;
    infoCircle.thickness = 1;
    infoCircle.color = '#FFD54F';
    infoCircle.background = '#262B33';
    infoCircle.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    infoCircle.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    infoCircle.left = px(14);
    infoCircle.isHitTestVisible = false;
    info.root.addControl(infoCircle);
    const infoI = mkLabel('i', {
      fontSize: fs(15), color: '#FFD54F', width: px(28), height: px(28),
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    infoI.fontWeight = 'bold';
    infoI.isHitTestVisible = false;
    infoCircle.addControl(infoI);
    const infoLab = mkLabel(infoTextWrapped, {
      fontSize: infoFont, color: '#AEB6C1', width: infoW,
      height: Math.max(20, infoTextH),
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: false,
    });
    infoLab.left = px(52);
    infoLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    infoLab.isHitTestVisible = false;
    info.root.addControl(infoLab);

    const ln = mkNote();
    this.lobbyNoteLab = ln.lab;
    page.addControl(ln.root);

    const startLabel = t('Ждём игроков');
    this.startBtn = mkButton(startLabel, {
      height: 56,
      fontSize: fs(19),
      corner: 14,
      theme: {
        bg: '#3C6E57', hover: '#487F65', press: '#305944', border: 'rgba(163,206,182,0.42)',
      },
      onClick: () => void this.doStart(),
    });
    this.startBtn.width = '100%';
    this.startBtn.textBlock!.fontWeight = 'bold';
    this.startBtn.disabledColor = '#33594A';
    const startTextW = measureTextWidth(startLabel, fs(19));
    this.lobbyStartIcon = new GuiImage('onlLobbyStartPeople', menuIconTexture('people', '#FFFFFF', 48));
    this.lobbyStartIcon.width = px(24);
    this.lobbyStartIcon.height = px(24);
    this.lobbyStartIcon.stretch = GuiImage.STRETCH_FILL;
    this.lobbyStartIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    this.lobbyStartIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    this.lobbyStartIcon.left = px(-(startTextW / 2 + 22));
    this.lobbyStartIcon.isHitTestVisible = false;
    this.lobbyStartIcon.isPointerBlocker = false;
    this.startBtn.addControl(this.lobbyStartIcon);
    page.addControl(this.startBtn);

    this.leaveBtn = mkButton(t('Выйти'), {
      height: 50,
      fontSize: fs(16),
      corner: 14,
      theme: GREY_THEME,
      onClick: () => void this.doLeaveRoom(),
    });
    this.leaveBtn.width = '100%';
    const exitIcon = new GuiImage('onlLobbyExit', menuIconTexture('exit', '#C9CFD8', 48));
    exitIcon.width = px(21);
    exitIcon.height = px(21);
    exitIcon.stretch = GuiImage.STRETCH_FILL;
    exitIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    exitIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    exitIcon.left = px(-(measureTextWidth(t('Выйти'), fs(16)) / 2 + 18));
    exitIcon.isHitTestVisible = false;
    exitIcon.isPointerBlocker = false;
    this.leaveBtn.addControl(exitIcon);
    page.addControl(this.leaveBtn);
    return page;
  }

  // =============================================================== страницы и статусы

  private setPage(page: PageName): void {
    this.page = page;
    this.pageAuth.isVisible = page === 'auth';
    this.pageRooms.isVisible = page === 'rooms';
    this.pageLobby.isVisible = page === 'lobby';
    this.updateStatus();
  }

  // _update_status-порт: сервер и активный игрок, или причина молчания.
  private updateStatus(): void {
    const api = this.app.api;
    const server = t(api.ref?.name ?? '?');
    // «Сервер:» занимает пол-строки и переносил имя игрока на вторую строку
    // даже на обычном телефоне. Достаточно «Россия 2 · Victor».
    let text = t('Сервер: %s', server);
    let warn = false;
    if (!api.isOpen) {
      // авто-переподключение ещё идёт — не пугаем «нет связи»
      const retrying = api.session.reconnecting;
      text = retrying ? t('Переподключаемся к серверу…') : t('Нет связи с сервером');
      warn = !retrying;
    } else if (api.user) {
      text = `${server}${t(' · %s', api.user.nick)}`;
    }
    setNote(this.statusLab, text, warn);
    // Строка статуса стоит вплотную к иконке сигнала: ширина по тексту,
    // иначе значок уезжал к правому краю широкой колонки. При крупном
    // тексте ужимаем кегль, чтобы «Сервер: Россия 2» не обрезался.
    const statusMaxW = Math.max(80, this.avail - this.backBtnW - 10 - 18 - 8 - 16 - 8);
    const statusFont = fitTextFontSize(text, statusMaxW, fs(14), 11);
    this.statusLab.fontSize = statusFont;
    this.statusLab.width = px(Math.min(statusMaxW, Math.ceil(measureTextWidth(text, statusFont)) + 4));
  }

  private setBusy(text: string): void {
    this.busyFlag = text !== '';
    setNote(this.busyLab, text, false);
    this.updateButtons();
  }

  // =============================================================== вход

  private async doGuestLogin(): Promise<void> {
    const nick = this.nickEdit.text.trim();
    if (nick === '') {
      setNote(this.authNoteLab, t('Введите ник'), true);
      return;
    }
    setNote(this.authNoteLab, t('Входим…'), false);
    try {
      await this.app.api.guestLogin(nick);
      setNote(this.authNoteLab, t('Вход выполнен'), false);
      await this.gotoRooms();
    } catch (e) {
      setNote(this.authNoteLab, t((e as Error).message) || t('Не удалось войти'), true);
    }
  }

  // «Продолжить гостем» на Яндексе: показываем обычную форму входа с именем
  // (логин/пароль генерируются на лету), а не логиним по lite-ID молча.
  private showGuestForm(): void {
    this.nickEdit.isVisible = true;
    this.loginBtn.isVisible = true;
    this.yaGuestBtn.isVisible = false;
    this.fillAuthDefaults();
    this.updateButtons();
  }

  // Вход по Yandex ID. fromAuthPage — вызывается со страницы входа (там
  // показываем итог строкой); иначе (апгрейд из комнат) итог идёт тостом.
  private async signInWithYandex(fromAuthPage: boolean): Promise<void> {
    if (this.busyFlag || platform.id !== 'yandex') return;
    this.setBusy(t('Получаем профиль Яндекс…'));
    let profile = await platform.getPlayer();
    if (!this.alive()) {
      this.setBusy('');
      return;
    }
    if (!profile?.uid) {
      this.setBusy('');
      this.reportYandexResult(fromAuthPage, t('Не удалось получить гостевой профиль Яндекса'), true);
      if (fromAuthPage) this.showGuestForm();
      return;
    }

    if (!profile.authorized) {
      this.setBusy(t('Открываем вход через Яндекс…'));
      const opened = await platform.openAuthDialog();
      if (!this.alive()) {
        this.setBusy('');
        return;
      }
      if (!opened) {
        this.setBusy('');
        this.reportYandexResult(fromAuthPage, t('Вход через Яндекс отменён. Можно продолжить гостем.'), false);
        return;
      }
      profile = await platform.getPlayer();
      if (!this.alive()) {
        this.setBusy('');
        return;
      }
      if (!profile?.uid || !profile.authorized) {
        this.setBusy('');
        this.reportYandexResult(fromAuthPage, t('Вход в Яндекс не выполнен. Можно продолжить гостем.'), false);
        return;
      }
    }

    this.setBusy(t('Входим через Яндекс…'));
    try {
      await this.app.api.yandexLogin(profile.uid, profile.name || t('Гость'));
      persistSet(YA_AUTH_UID_KEY, profile.uid);
      this.setBusy('');
      this.updateStatus();
      if (fromAuthPage || this.page === 'auth') {
        await this.gotoRooms();
      } else {
        this.updateButtons();
        await this.loadRooms(true);
        showDomToast(t('Вход через Яндекс выполнен'));
      }
    } catch (e) {
      this.setBusy('');
      this.reportYandexResult(fromAuthPage, t((e as Error).message) || t('Не удалось войти'), true);
    }
  }

  private reportYandexResult(fromAuthPage: boolean, text: string, warn: boolean): void {
    if (fromAuthPage || this.page === 'auth') setNote(this.authNoteLab, text, warn);
    else showDomToast(text);
  }

  // Экран ещё жив и не ушёл на другую страницу, пока шёл асинхронный шаг.
  private alive(): boolean {
    return this.pageAuth?.parent != null || this.pageRooms?.parent != null;
  }

  // =============================================================== подключение

  // Скрытый вход для вернувшегося игрока: логин/пароль сохранены в
  // браузере — форма входа не показывается.
  private async tryAutoLogin(): Promise<void> {
    if (this.app.api.user || !this.app.api.hasSavedCredentials) return;
    try {
      await this.app.api.guestLogin(this.app.api.nick || '');
    } catch {
      // аккаунт не восстановился — показываем форму с именем
    }
  }

  // _enter-порт: связь уже есть — сразу по состоянию, иначе подключаемся.
  async enter(): Promise<void> {
    this.startTimers();
    this.updateStatus();
    if (this.app.api.isOpen) {
      await this.routeAfterConnection();
      return;
    }
    await this.doConnect();
  }

  private fillAuthDefaults(): void {
    if (this.nickEdit.text === '') this.nickEdit.text = this.app.api.nick;
  }

  private authPageActive(): boolean {
    return this.page === 'auth' && this.pageAuth?.parent != null;
  }

  private async routeAfterConnection(): Promise<void> {
    await this.tryAutoLogin();
    if (this.app.api.user) {
      if (this.currentRoom) this.applyRoom(this.currentRoom);
      else await this.gotoRooms();
      return;
    }
    this.setPage('auth');
    this.fillAuthDefaults();
    setNote(this.authNoteLab, '', false);
    if (platform.id === 'yandex') void this.tryAuthorizedYandexLogin();
    this.updateButtons();
  }

  // Если Яндекс ID уже авторизован в контейнере, не показываем лишний
  // диалог. Гостевой lite-ID используется только после явного выбора игрока.
  private async tryAuthorizedYandexLogin(): Promise<void> {
    if (this.app.api.user || this.busyFlag) return;
    this.setBusy(t('Получаем профиль Яндекс…'));
    const profile = await platform.getPlayer();
    if (!this.authPageActive() || !profile?.uid || !profile.authorized || this.app.api.user) {
      this.setBusy('');
      return;
    }
    this.setBusy(t('Входим через Яндекс…'));
    try {
      await this.app.api.yandexLogin(profile.uid, profile.name || t('Гость'));
      persistSet(YA_AUTH_UID_KEY, profile.uid);
      this.setBusy('');
      await this.gotoRooms();
    } catch (e) {
      this.setBusy('');
      setNote(this.authNoteLab, t((e as Error).message) || t('Не удалось войти'), true);
    }
  }

  // _do_connect-порт: сессия общая для кластера, вход на любом сервере
  // открывает комнаты; партия живёт только на своём сервере, поэтому
  // сервер выбирается один раз и не меняется посреди игры.
  doConnect(): Promise<void> {
    if (this.connectTask) return this.connectTask;
    const task = this.doConnectInner().finally(() => {
      if (this.connectTask === task) this.connectTask = null;
    });
    this.connectTask = task;
    return task;
  }

  private async doConnectInner(): Promise<void> {
    // Главное меню может уже поднимать сохранённую сессию. Дождёмся этого
    // рукопожатия, чтобы не открыть второй сокет и не вытеснить себя из
    // комнаты во время resume.
    await this.app.waitForMenuConnection();
    if (this.app.api.isOpen) {
      this.updateStatus();
      await this.routeAfterConnection();
      return;
    }
    this.connecting = true;
    let lastErr = '';
    // сначала гоночный опрос: входим на быстрейший живой сервер
    try {
      this.setBusy(t('Подключаемся к серверу…'));
      await this.app.api.connectFastest();
    } catch (e) {
      // никто не ответил гонкой — обычный последовательный перебор
      for (const ref of listServerRefs()) {
        this.setBusy(t('Подключаемся к %s…', t(ref.name)));
        try {
          await this.app.api.connect(ref.id);
          lastErr = '';
          break;
        } catch (e2) {
          if (e2 instanceof AuthError) {
            // Сокет жив, сессии нет — дальше работает форма входа.
            lastErr = '';
            break;
          }
          lastErr = (e2 as Error).message;
        }
      }
      if (lastErr === '' && !this.app.api.isOpen) {
        // ни гонка, ни перебор не дали сокета
        lastErr = (e as Error).message || t('Нет связи с сервером');
      }
    }
    this.connecting = false;
    this.setBusy('');
    this.updateStatus();
    if (lastErr !== '' || !this.app.api.isOpen) {
      setNote(this.busyLab, lastErr === '' ? t('Нет связи с сервером') : t(lastErr), true);
      return;
    }
    await this.routeAfterConnection();
  }

  // =============================================================== комнаты

  private async gotoRooms(): Promise<void> {
    this.setPage('rooms');
    // Список мог остаться от прошлого входа (в том числе от только что
    // завершённой партии) — всегда переспрашиваем сервер. quiet, если кэш
    // уже есть: не дёргаем игрока лишним «Собираем список комнат…».
    await this.loadRooms(this.rooms.length > 0);
  }

  // _load_rooms-порт: список комнат сервер отдаёт только вошедшим.
  private async loadRooms(quiet: boolean): Promise<void> {
    const api = this.app.api;
    if (!api.user) {
      this.setPage('auth');
      this.fillAuthDefaults();
      this.updateButtons();
      return;
    }
    if (!api.isOpen) {
      await this.doConnect();
      if (!api.isOpen) return;
    }
    this.roomsLoading = true;
    this.setRoomsSpin(!quiet);
    this.updateButtons();
    try {
      const res = await api.roomsAll();
      // Комнаты, из которых вышли после финиша, больше не показываем.
      this.rooms = res.rooms.filter((room) => !this.app.isFinishedRoom(room.code));
      this.roomsPage = 0;
      // Ошибки загрузки сбрасываем; число комнат показываем в заголовке.
      this.setRoomsNote('', false);
      this.updateRoomsTitle();
    } catch (e) {
      this.rooms = [];
      this.updateRoomsTitle();
      this.setRoomsNote(t((e as Error).message) || t('Не удалось получить список'), true);
    }
    this.roomsLoading = false;
    this.endRoomsSpin();
    if (this.page === 'rooms') this.renderRooms();
    this.updateButtons();
  }

  /** Вращающееся кольцо вместо значка обновления; страница не сдвигается. */
  private setRoomsSpin(on: boolean): void {
    if (this.roomsSpinner) this.roomsSpinner.isVisible = on;
    if (this.refreshBtn?.textBlock) this.refreshBtn.textBlock.isVisible = !on;
    if (on) this.startRoomsSpin();
    else this.stopRoomsSpin();
  }

  // Погасить кольцо, но не раньше минимального времени показа после
  // нажатия. Если за это время нажали ещё раз, отсчёт продлевается.
  private endRoomsSpin(): void {
    const left = this.roomsSpinUntil - performance.now();
    if (left > 0) {
      window.setTimeout(() => {
        if (this.roomsLoading) return;
        if (performance.now() < this.roomsSpinUntil) {
          this.endRoomsSpin();
          return;
        }
        this.setRoomsSpin(false);
      }, left + 10);
      return;
    }
    if (!this.roomsLoading) this.setRoomsSpin(false);
  }

  private startRoomsSpin(): void {
    if (this.spinObserver) return;
    this.spinObserver = this.app.getScene().onBeforeRenderObservable.add(() => {
      if (this.roomsSpinner) {
        this.roomsSpinner.rotation = ((performance.now() % 900) / 900) * Math.PI * 2;
      }
    });
  }

  private stopRoomsSpin(): void {
    if (this.spinObserver) {
      this.spinObserver.remove();
      this.spinObserver = null;
    }
  }

  private setRoomsNote(text: string, warn: boolean): void {
    setNote(this.roomsNoteLab, t(text), warn);
    this.layoutRoomsHeader();
  }

  private updateRoomsTitle(): void {
    if (!this.roomsTitleLab) return;
    const count = this.rooms.length;
    this.roomsTitleLab.text = count > 0
      ? `${t('Все комнаты')} · ${count}`
      : t('Все комнаты');
    this.layoutRoomsHeader();
  }

  private layoutRoomsHeader(): void {
    if (!this.roomsNoteLab || !this.refreshBtn || !this.roomsHeader
      || !this.roomsTitleRow || !this.roomsTitleLab) return;
    const titleW = Math.max(100, this.avail - 52);
    // «Все комнаты · 12» при крупном тексте длиннее заголовка без счётчика:
    // ужимаем кегль, чтобы счётчик не обрезался справа.
    const titleFont = fitTextFontSize(
      this.roomsTitleLab.text || t('Все комнаты'),
      titleW,
      fs(19),
      13,
      true,
    );
    this.roomsTitleLab.fontSize = titleFont;
    this.roomsTitleLab.width = px(titleW);
    this.roomsTitleLab.height = px(44);
    this.roomsTitleRow.height = px(44);
    this.refreshBtn.width = px(44);
    this.refreshBtn.height = px(44);
    this.refreshBtn.fontSize = fs(20);
    this.refreshBtn.textBlock!.fontSize = fs(20);
    this.refreshBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    this.refreshBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;

    const noteFont = fs(14);
    // Пустое примечание скрываем: иначе вертикальный StackPanel всё равно
    // резервирует промежуток под этим ребёнком, а высоту шапки считаем без него.
    const hasNote = this.roomsNoteLab.text.trim() !== '';
    this.roomsNoteLab.isVisible = hasNote;
    const noteH = hasNote
      ? estimateWrappedTextHeight(this.roomsNoteLab.text, this.avail, noteFont) + 4
      : 0;
    this.roomsNoteLab.fontSize = noteFont;
    this.roomsNoteLab.width = px(this.avail);
    this.roomsNoteLab.height = px(noteH);
    this.roomsNoteLab.resizeToFit = false;
    this.roomsHeader.height = px(44 + (hasNote ? 4 : 0) + noteH);
  }

  private async refreshRooms(quiet: boolean): Promise<void> {
    // Обновление уже летит: второе вдогонку перетёрло бы ответы.
    if (this.roomsLoading || this.busyFlag) return;
    await this.loadRooms(quiet);
  }

  private renderRooms(): void {
    this.roomsBox.clearControls();
    const total = this.rooms.length;
    this.updateRoomsTitle();
    const pages = Math.max(1, Math.ceil(total / ROOMS_PAGE_SIZE));
    this.roomsPage = Math.max(0, Math.min(this.roomsPage, pages - 1));
    let renderedHeight = 0;
    if (total === 0) {
      const card = this.emptyRoomsCard();
      this.roomsBox.addControl(card);
      renderedHeight = Number.parseFloat(String(card.height)) || ROOMS_MIN_H;
    } else {
      const start = this.roomsPage * ROOMS_PAGE_SIZE;
      const end = Math.min(start + ROOMS_PAGE_SIZE, total);
      for (let i = start; i < end; i += 1) {
        const row = this.roomRow(this.rooms[i]);
        this.roomsBox.addControl(row);
        renderedHeight += Number.parseFloat(String(row.height)) || 56;
        if (i > start) renderedHeight += this.roomsBox.spacing;
      }
    }
    // Карточки при крупном тексте могут быть выше стандартного окна списка;
    // пусть растёт содержимое внешнего скролла, а не обрезается сама карточка.
    this.roomsBox.height = px(Math.max(ROOMS_MIN_H, renderedHeight));
    this.pageRow.isVisible = pages > 1;
    this.pageLabel.text = t('Стр. %d из %d', this.roomsPage + 1, pages);
    const disable = this.busyFlag;
    this.pagePrev.isEnabled = !disable;
    this.pageNext.isEnabled = !disable;
    this.updatePagination();
  }

  // Пустой список — не тупик, а действие: карточка с пояснением и кнопкой
  // создания комнаты. Высоты считаем от кегля, чтобы крупный текст не резался.
  private emptyRoomsCard(): Container {
    const card = softPanel({ bg: '#FFFFFF08', border: '#ffffff14', thickness: 1, corner: 12 });
    card.root.width = '100%';
    card.fill.isHitTestVisible = false;

    const iconFont = fs(28);
    const titleFont = fs(17);
    const subFont = fs(13);
    const innerW = Math.max(120, this.avail - 28);
    const subText = t('Создайте свою — другие игроки увидят её в списке');
    const subH = Math.max(18, estimateWrappedTextHeight(subText, innerW, subFont));
    const titleH = Math.max(24, Math.ceil(titleFont * 1.3));
    const iconH = Math.max(34, Math.ceil(iconFont * 1.4));
    const buttonH = 44;
    const cardH = 14 + iconH + 6 + titleH + 4 + subH + 12 + buttonH + 14;
    card.root.height = px(cardH);

    const iconSize = Math.max(34, Math.round(iconFont * 1.05));
    const icon = new GuiImage('onlEmptyPeople', menuIconTexture('people', NEUTRAL.accent, 64));
    icon.width = px(iconSize);
    icon.height = px(iconSize);
    icon.stretch = GuiImage.STRETCH_FILL;
    icon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    icon.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    icon.top = px(14 + Math.round((iconH - iconSize) / 2));
    icon.isHitTestVisible = false;
    icon.isPointerBlocker = false;
    card.root.addControl(icon);

    const title = mkLabel(t('Пока нет комнат'), {
      fontSize: titleFont, color: WHITE90, width: innerW, height: titleH,
      align: 'center', hAlign: 'center', vAlign: 'top',
    });
    title.top = px(14 + iconH + 6);
    title.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    title.isHitTestVisible = false;
    card.root.addControl(title);

    const sub = mkLabel(subText, {
      fontSize: subFont, color: NOTE, width: innerW, height: subH,
      align: 'center', hAlign: 'center', vAlign: 'top', noWrap: false,
    });
    sub.top = px(14 + iconH + 6 + titleH + 4);
    sub.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    sub.isHitTestVisible = false;
    card.root.addControl(sub);

    const cta = mkButton(t('Создать комнату'), {
      height: buttonH, width: Math.min(220, innerW), fontSize: fs(15),
      theme: NEUTRAL_BUTTON.action, corner: 10,
    });
    cta.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    cta.verticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
    cta.top = px(-14);
    cta.onPointerUpObservable.add(() => this.openRoomsTab('create'));
    card.root.addControl(cta);
    return card.root;
  }

  private openRoomsTab(tab: 'create' | 'code'): void {
    this.roomsTab = tab;
    this.syncRoomsTab();
  }

  private pageStep(dir: number): void {
    const pages = Math.max(1, Math.ceil(this.rooms.length / ROOMS_PAGE_SIZE));
    this.roomsPage = Math.max(0, Math.min(this.roomsPage + dir, pages - 1));
    this.renderRooms();
  }

  // _make_room_row-порт: карточка «название · заполнение · флаги» + Войти.
  private roomRow(room: RoomWithServer): StackPanel {
    const row = new StackPanel('roomRow');
    row.isVertical = false;
    row.width = '100%';
    row.height = px(56);

    const card = softPanel({
      bg: 'rgba(255,255,255,0.05)',
      border: 'rgba(255,255,255,0.12)',
      thickness: 1,
      corner: 10,
    });
    card.root.width = '100%';
    card.root.height = '100%';
    row.addControl(card.root);

    let text = t('%s · %d/%d', room.name || '?', room.filled, room.seats);
    // Идущая партия тоже в списке: в неё можно войти вместо бота.
    if (room.state === 'playing') text += t(' · идёт');
    if (room.bots > 0) text += t(' · боты %d', room.bots);
    if (room.hasPassword) text += t(' · пароль');

    const font = fs(16);
    const buttonFont = fs(16);
    const pad = 12;
    const gap = 10;
    const joinW = Math.max(84, Math.ceil(measureTextWidth(t('Войти'), buttonFont)) + 28);
    const buttonH = Math.max(38, Math.ceil(buttonFont * 1.55));
    // Ширина содержимого карточки: сверху/снизу скруглённая карточка на всю
    // ширину колонки, внутри — поля pad по краям.
    const innerW = Math.max(80, this.avail - 24);
    const contentW = Math.max(60, innerW - 2 * pad);
    // Текст слева, кнопка справа. Если тексту не остаётся места (узкий
    // экран) или он не влезает в одну строку — кнопка уходит вниз, а не
    // наезжает на текст.
    const sideLabelW = Math.max(60, contentW - joinW - gap);
    const sideWrapped = wrapTextToWidth(text, sideLabelW, font);
    const sideLabelH = estimateWrappedTextHeight(sideWrapped, sideLabelW, font);
    const stacked = sideLabelW < 110 || sideLabelH > buttonH + 6;
    const labelW = stacked ? contentW : sideLabelW;
    const wrappedText = stacked ? wrapTextToWidth(text, contentW, font) : sideWrapped;
    const labelH = stacked ? estimateWrappedTextHeight(wrappedText, contentW, font) : sideLabelH;
    const rowH = stacked
      ? pad + labelH + 6 + buttonH + pad
      : Math.max(buttonH + 2 * pad, labelH + 2 * pad);
    row.height = px(rowH);
    const lab = mkLabel(wrappedText, {
      fontSize: font,
      color: WHITE90,
      width: labelW,
      height: stacked ? labelH : rowH - 2 * pad,
      noWrap: false,
      align: 'left',
      vAlign: 'center',
    });
    // Текст и контрол — строго по левому краю с отступом pad (раньше был
    // задан только hAlign, а текст внутри центрировался — отсюда «отступ»).
    lab.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    lab.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    lab.verticalAlignment = stacked ? Control.VERTICAL_ALIGNMENT_TOP : Control.VERTICAL_ALIGNMENT_CENTER;
    lab.left = px(pad);
    lab.top = px(stacked ? pad : 0);
    card.root.addControl(lab);

    const join = accentButton(t('Войти'), BUTTON_STYLE.deck, buttonH, buttonFont, joinW);
    join.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    join.verticalAlignment = stacked ? Control.VERTICAL_ALIGNMENT_BOTTOM : Control.VERTICAL_ALIGNMENT_CENTER;
    join.left = px(-pad);
    if (stacked) join.top = px(-pad);
    join.onPointerUpObservable.add(() =>
      void this.doJoin(room.code, room.hasPassword ? this.joinPass.text : ''));
    card.root.addControl(join);
    return row;
  }

  // =============================================================== действия комнат

  // _do_join-порт: лобби комнаты или — если вошли последним/вместо бота —
  // уже сама партия (в ответе придёт game.state).
  private async doJoin(code: string, password: string): Promise<void> {
    const api = this.app.api;
    if (code === '') return;
    // Повторный вход по кнопке списка — новое явное действие возврата;
    // старый started latch не должен проглотить GAME_STATE.
    this.started = false;
    if (!api.user) {
      this.setPage('auth');
      this.fillAuthDefaults();
      this.updateButtons();
      return;
    }
    if (!api.isOpen) {
      await this.doConnect();
      if (!api.isOpen) return;
    }
    this.setBusy(t('Заходим в %s…', code));
    try {
      // комната могла быть на другом сервере: сначала переключаем связь
      const target = this.rooms.find((r) => r.code.toUpperCase() === code.toUpperCase());
      if (target && api.ref && target.serverId !== api.ref.id) {
        await api.connect(target.serverId);
      }
      const env = await api.joinRoom(code, password);
      this.setBusy('');
      if (env.t === 'room.state') {
        this.applyRoom(env.room);
        return;
      }
      this.enterGame(env);
    } catch (e) {
      // комнаты нет на текущем сервере — обходим остальные живые
      // (online_lobby.gd:967-990)
      const others = listServerRefs().filter((r) => r.id !== api.ref?.id);
      for (const ref of others) {
        try {
          await api.connect(ref.id);
          const env = await api.joinRoom(code, password);
          this.setBusy('');
          if (env.t === 'room.state') {
            this.applyRoom(env.room);
            return;
          }
          this.enterGame(env);
          return;
        } catch {
          /* следующий сервер */
        }
      }
      this.setBusy('');
      const reason = (e as Error).message;
      if (reason === 'Комната не найдена'
        && this.app.api.pendingRoom?.code.toUpperCase() === code.toUpperCase()) {
        // Сервер больше не держит место: не оставляем в меню обещание
        // вернуться в уже удалённую комнату (online_lobby.gd:985-989).
        this.app.api.parkRoom(null);
      }
      this.setRoomsNote(t(reason) || t('Не удалось войти в комнату'), true);
    }
  }

  private async doCreate(): Promise<void> {
    const api = this.app.api;
    if (!api.user) {
      this.setPage('auth');
      this.fillAuthDefaults();
      this.updateButtons();
      return;
    }
    if (!api.isOpen) {
      await this.doConnect();
      if (!api.isOpen) return;
    }
    // комнату создаём на случайном живом сервере (online_lobby.gd:1044)
    const live = api.liveServerRefs();
    const pick = live[Math.floor(Math.random() * live.length)];
    if (pick && api.ref && pick.id !== api.ref.id) {
      try {
        await api.connect(pick.id);
      } catch {
        /* останемся на текущем */
      }
    }
    const seats = 2 + this.seatsDropdown.getSelected();
    this.setBusy(t('Создаём комнату…'));
    try {
      const env = await api.createRoom({
        seats,
        require30: this.require30,
        name: this.roomName.text,
        password: this.roomPass.text,
      });
      this.setBusy('');
      this.applyRoom(env.room);
    } catch (e) {
      this.setBusy('');
      this.setRoomsNote(t((e as Error).message) || t('Не удалось создать комнату'), true);
    }
  }

  // _do_quick-порт: заходим в самую полную публичную комнату с людьми;
  // нет такой — создаём свою на 4 места и ждём в ней.
  private async doQuick(): Promise<void> {
    const api = this.app.api;
    if (!api.user) {
      this.setPage('auth');
      this.fillAuthDefaults();
      this.updateButtons();
      return;
    }
    await this.loadRooms(false);
    const target = this.pickQuickRoom();
    if (target) {
      await this.doJoin(target.code, '');
      return;
    }
    if (!api.isOpen) {
      await this.doConnect();
      if (!api.isOpen) return;
    }
    this.setBusy(t('Создаём комнату…'));
    try {
      const env = await api.createRoom({
        seats: 4,
        require30: this.require30,
        name: t('Быстрая игра'),
        password: '',
      });
      this.setBusy('');
      this.applyRoom(env.room);
    } catch (e) {
      this.setBusy('');
      this.setRoomsNote(t((e as Error).message) || t('Не удалось создать комнату'), true);
    }
  }

  // _pick_quick_room-порт: публичная, где уже есть люди; из нескольких —
  // самая полная, там живее всего.
  private pickQuickRoom(): RoomWithServer | null {
    let best: RoomWithServer | null = null;
    let bestFilled = 0;
    for (const r of this.rooms) {
      if (r.hasPassword || r.filled < 1) continue;
      if (r.filled > bestFilled) {
        bestFilled = r.filled;
        best = r;
      }
    }
    return best;
  }

  // =============================================================== лобби комнаты

  // _show_lobby-порт.
  applyRoom(room: RoomLobbyView): void {
    this.started = false;
    this.currentRoom = room;
    this.setPage('lobby');
    this.lobbyCodeLab.text = t('Комната %s', room.code);
    setNote(this.lobbyNoteLab, '', false);

    this.lobbyPlayers.clearControls();
    // Сервер присылает ВСЕ места, включая пустые: считаем занятые сами,
    // иначе «Начать» была бы всегда доступна.
    let taken = 0;
    const seatH = 46;
    const seatGap = 6;
    for (const p of room.players) {
      if (!p.empty) taken += 1;
      const isMe = p.seat === room.you;
      const showCrown = isMe && room.isHost;
      const row = softPanel({
        bg: isMe ? '#262C35' : '#1B1F26CC',
        border: isMe ? 'rgba(255,213,79,0.5)' : '#FFFFFF14',
        thickness: isMe ? 2 : 1,
        corner: 12,
        height: seatH,
      });
      row.root.width = '100%';
      this.lobbyPlayers.addControl(row.root);

      if (p.empty) {
        const circle = new Rectangle('lobbyEmptyAvatar');
        circle.width = px(34);
        circle.height = px(34);
        circle.cornerRadius = 17;
        circle.thickness = 0;
        circle.background = '#262B33';
        circle.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
        circle.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        circle.left = px(8);
        circle.isHitTestVisible = false;
        row.root.addControl(circle);
        const silhouette = new GuiImage('lobbyEmptyPerson', menuIconTexture('person', '#7E8793', 40));
        silhouette.width = px(18);
        silhouette.height = px(18);
        silhouette.stretch = GuiImage.STRETCH_FILL;
        silhouette.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
        silhouette.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        silhouette.isHitTestVisible = false;
        circle.addControl(silhouette);
      } else {
        const av = new GuiImage('lobbyAvatar', avatarTexture('guest', isMe ? '#9CC2AB' : '#8AB49B'));
        av.width = px(34);
        av.height = px(34);
        av.stretch = GuiImage.STRETCH_FILL;
        av.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
        av.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        av.left = px(8);
        av.isHitTestVisible = false;
        row.root.addControl(av);
      }

      let nick = p.nick;
      if (p.empty) nick = t('— свободно —');
      else if (!p.connected) nick += t(' (нет связи)');
      if (isMe) nick = t('» ') + nick;
      const text = t('Место %d:  %s', p.seat + 1, nick);
      const labelLeft = 8 + 34 + 12;
      const labelRight = showCrown ? 38 : 12;
      const labelW = Math.max(60, this.avail - labelLeft - labelRight);
      const labelFont = fitTextFontSize(text, labelW, fs(15), 11);
      const color = p.empty
        ? '#8A939F'
        : !p.connected
          ? '#FFB4A8'
          : isMe
            ? '#A9D3B8'
            : '#EDEFF3';
      const line = mkLabel(text, {
        fontSize: labelFont,
        color,
        width: labelW,
        height: seatH,
        align: 'left',
        hAlign: 'left',
        vAlign: 'center',
        noWrap: true,
      });
      line.left = px(labelLeft);
      line.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      line.isHitTestVisible = false;
      row.root.addControl(line);

      if (showCrown) {
        const crown = new GuiImage('lobbyCrown', menuIconTexture('crown', '#FFD54F', 48));
        crown.width = px(23);
        crown.height = px(23);
        crown.stretch = GuiImage.STRETCH_FILL;
        crown.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
        crown.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        crown.left = px(-10);
        crown.isHitTestVisible = false;
        row.root.addControl(crown);
      }
    }
    this.lobbyPlayers.height = px(room.players.length * seatH + Math.max(0, room.players.length - 1) * seatGap);
    this.lobbyReady = taken >= 2;
    this.lobbySeats.text = t('%s · Свободно %d из %d · Первый ход: %s',
      t(this.app.api.ref?.name ?? '?'), Math.max(0, room.seats - taken), room.seats,
      room.require30 ? t('от 30') : t('любой'));
    this.layoutLobbyCard();

    const isHost = room.isHost;
    this.startBtn.isVisible = isHost;
    if (isHost) {
      setButtonLabel(this.startBtn, this.lobbyReady
        ? t('Начать партию')
        : t('Ждём игроков (%d из %d)', taken, room.seats));
      const startLabel = this.startBtn.textBlock?.text ?? '';
      const startFont = (this.startBtn.fontSizeInPixels || fs(19)) / measureScale();
      this.lobbyStartIcon.left = px(-(measureTextWidth(startLabel, startFont) / 2 + 22));
    }
    setNote(this.lobbyNoteLab, taken >= room.seats
      ? t('Все на месте. %s', isHost ? t('Начинайте.') : t('Ждём, начнёт хост.'))
      : '', false);
    this.updateButtons();
  }

  private async doCopyCode(): Promise<void> {
    const code = this.currentRoom?.code;
    if (!code) return;
    const ok = await platform.writeClipboard(code);
    showDomToast(t(ok ? 'Код скопирован' : 'Не удалось скопировать'));
  }

  private enterGame(env: GameEnvelope): void {
    // Смена экрана уже заказана broadcast'ом — повторный вызов
    // осиротил бы первый экземпляр.
    if (this.started) return;
    this.started = true;
    this.app.enterGame(env);
  }

  private async doStart(): Promise<void> {
    if (!this.currentRoom?.isHost) return;
    this.setBusy(t('Начинаем…'));
    try {
      const env = await this.app.api.startRoom();
      this.setBusy('');
      if (env.t === 'game.state') {
        this.enterGame(env);
        return;
      }
      setNote(this.lobbyNoteLab, t('Не удалось начать партию'), true);
    } catch (e) {
      this.setBusy('');
      setNote(this.lobbyNoteLab, t((e as Error).message) || t('Не удалось начать партию'), true);
    }
  }

  private async doLeaveRoom(): Promise<void> {
    this.setBusy(t('Покидаем комнату…'));
    try {
      await this.app.api.leaveRoom();
    } catch { /* комната могла закрыться сама */ }
    this.setBusy('');
    this.currentRoom = null;
    this.setPage('rooms');
    await this.loadRooms(false);
  }

  // =============================================================== таблица лидеров

  private async openBoard(): Promise<void> {
    if (this.boardOpen) return;
    this.boardOpen = true;
    const { overlay, close } = modalOverlay(this.popups, 'board', { alpha: 0.6, zIndex: 950 });
    const isGamePush = platform.id === 'gamepush';
    const showPlatformBoard = platform.id === 'yandex' || isGamePush;
    const vh = viewHeight();
    const MAX_ENTRIES = 10;
    const panelW = Math.max(160, Math.min(480, viewWidth() - 32));
    // Убираем горизонтальный скролл геометрией: контентная ширина фиксирована
    // с вычетом полей панели, а строки таблицы используют только её остаток.
    const contentW = Math.max(128, panelW - 32);
    // Размеры считаем от реального размера шрифта. При fs() ×2 старые
    // константы (22/26/30 px) обрезали и цифры, и имена сверху/снизу.
    const rowFont = fs(15);
    const rowH = Math.max(26, Math.ceil(rowFont * 1.6));
    // На узком экране экономим пиксели: меньше отступы и лимиты колонок.
    const rowGap = contentW < 300 ? 6 : 10;
    const rankW = Math.min(
      Math.max(34, Math.ceil(measureTextWidth('99.', rowFont)) + 8),
      Math.floor(contentW * 0.24),
    );
    const scoreW = Math.min(
      Math.max(42, Math.ceil(measureTextWidth('999', rowFont)) + 8),
      Math.floor(contentW * 0.28),
    );
    const nameW = Math.max(28, contentW - rankW - scoreW - rowGap * 2);
    const rowSpacing = Math.max(4, Math.ceil(rowFont * 0.3));
    const MAX_LIST_H = MAX_ENTRIES * rowH + (MAX_ENTRIES - 1) * rowSpacing + 4;
    const rowStyle: BoardRowStyle = {
      font: rowFont, rowH, rankW, scoreW, nameW, gap: rowGap, spacing: rowSpacing, width: contentW,
    };
    const modalScrollH = Math.max(120, vh - 24);
    const GAP = Math.max(8, Math.ceil(fs(12) * 0.5));
    const PAD_Y = 12;
    const titleFont = fs(20);
    const titleText = showPlatformBoard
      ? t(isGamePush ? 'Лидеры GamePush' : 'Лидеры Яндекс Игр')
      : t('Таблица лидеров');
    // Заголовок переносится на две строки на узком экране — считаем высоту
    // по реальному переносу, иначе верхняя/нижняя строчка обрезается.
    const TITLE_H = Math.max(
      Math.ceil(titleFont * 1.5),
      Math.ceil(estimateWrappedTextHeight(titleText, contentW, titleFont) + 8),
    );
    const rankFont = fs(15);
    const RANK_H = Math.ceil(rankFont * 1.5);
    const noteFont = fs(13);
    const NOTE_LINE_H = Math.ceil(noteFont * 1.5);
    const toggleFont = fs(13);
    const TOGGLE_H = Math.max(36, Math.ceil(toggleFont * 1.9));
    const closeFont = fs(16);
    const CLOSE_H = Math.max(44, Math.ceil(closeFont * 2));
    const sectionFont = fs(15);
    const sectionText = t(showPlatformBoard ? 'Все платформы' : 'Общий рейтинг всех платформ');
    const SECTION_H = Math.max(
      Math.ceil(sectionFont * 1.5),
      Math.ceil(estimateWrappedTextHeight(sectionText, contentW, sectionFont) + 8),
    );
    const meFont = fs(14);
    const ME_LINE_H = Math.ceil(meFont * 1.5);
    let yaNoteH = NOTE_LINE_H;
    let serverNoteH = NOTE_LINE_H;
    let meH = ME_LINE_H;
    // Примечания и строка «Ваше место» многострочные при крупном тексте —
    // их высота считается по реальному переносу, поэтому ничего не режется.
    const setBoardNote: BoardNoteFn = (
      lab,
      text,
      warn,
      setHeight,
    ): void => {
      setNote(lab, text, warn);
      const h = text
        ? Math.max(NOTE_LINE_H + 4, estimateWrappedTextHeight(text, contentW, noteFont) + 6)
        : 0;
      lab.fontSize = noteFont;
      lab.width = px(contentW);
      lab.height = px(h);
      setHeight(h);
    };
    const setMeText: BoardMeFn = (lab, text): void => {
      lab.text = text;
      meH = Math.max(ME_LINE_H, estimateWrappedTextHeight(text, contentW, meFont) + 6);
      lab.fontSize = meFont;
      lab.width = px(contentW);
      lab.height = px(meH);
    };

    const panel = softPanel({
      bg: SKIN.panelDark,
      bgAlpha: 0.98,
      corner: 10,
      width: panelW,
      height: 320,
    });
    panel.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    panel.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    let modalScroll: ScrollViewer | null = null;
    const setPanelHeight = (height: number): void => {
      panel.root.height = px(height);
      const needsScroll = height > modalScrollH;
      if (needsScroll && !modalScroll) {
        overlay.removeControl(panel.root);
        modalScroll = new ScrollViewer('boardModalScroll');
        modalScroll.thickness = 0;
        modalScroll.barSize = 4;
        // Вертикальная полоса не должна сжимать дочернюю панель и создавать
        // горизонтальное переполнение. Горизонтальный скролл здесь не нужен.
        modalScroll.width = px(panelW + 6);
        modalScroll.height = px(modalScrollH);
        modalScroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
        modalScroll.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        modalScroll.horizontalBar.isVisible = false;
        overlay.addControl(modalScroll);
        modalScroll.addControl(panel.root);
        enableSmoothScroll(modalScroll);
      } else if (!needsScroll && modalScroll) {
        modalScroll.removeControl(panel.root);
        overlay.removeControl(modalScroll);
        modalScroll = null;
        panel.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        overlay.addControl(panel.root);
      } else if (!modalScroll) {
        panel.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      }
      if (modalScroll) panel.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    };
    overlay.addControl(panel.root);

    const box = new StackPanel('boardBox');
    box.isVertical = true;
    box.spacing = GAP;
    box.width = px(contentW);
    box.height = '100%';
    box.paddingLeft = '0px';
    box.paddingRight = '0px';
    box.paddingTop = px(PAD_Y);
    box.paddingBottom = px(PAD_Y);
    box.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    panel.root.addControl(box);

    box.addControl(mkLabel(titleText, {
      fontSize: titleFont, color: GOLD, width: contentW, height: TITLE_H,
    }));
    let yaGrid: StackPanel | null = null;
    let yaRankLab: ReturnType<typeof mkLabel> | null = null;
    let yaNoteLab: ReturnType<typeof mkLabel> | null = null;
    let serverToggle: Button | null = null;
    let serverExpanded = false;
    if (showPlatformBoard) {
      yaGrid = new StackPanel('yaBoardGrid');
      yaGrid.isVertical = true;
      yaGrid.spacing = rowSpacing;
      yaGrid.width = '100%';
      yaGrid.height = px(0);
      yaGrid.isVisible = false;
      box.addControl(yaGrid);
      yaRankLab = mkLabel('', { fontSize: rankFont, color: '#A7B8CC', width: '100%', height: RANK_H });
      yaRankLab.isVisible = false;
      box.addControl(yaRankLab);
      yaNoteLab = mkLabel('', {
        fontSize: noteFont, color: WHITE85, width: '100%', height: noteFont, noWrap: false,
      });
      box.addControl(yaNoteLab);
      serverToggle = greyButton(t('Показать общий топ'), TOGGLE_H, toggleFont, contentW);
      serverToggle.onPointerUpObservable.add(() => {
        serverExpanded = !serverExpanded;
        serverSection.isVisible = serverExpanded;
        setButtonLabel(serverToggle!, t(serverExpanded
          ? 'Скрыть общий топ'
          : 'Показать общий топ'));
        setPanelHeight(calculatePanelHeight());
      });
      box.addControl(serverToggle);
    }

    const serverSection = new StackPanel('serverBoardSection');
    serverSection.isVertical = true;
    serverSection.spacing = Math.max(6, Math.ceil(fs(12) * 0.5));
    serverSection.width = '100%';
    serverSection.isVisible = !showPlatformBoard;
    serverSection.addControl(mkLabel(sectionText, {
      fontSize: sectionFont, color: WHITE90, width: contentW, height: SECTION_H,
    }));
    const grid = new StackPanel('boardGrid');
    grid.isVertical = true;
    grid.spacing = rowSpacing;
    grid.width = '100%';
    grid.height = px(0);
    grid.isVisible = false;
    serverSection.addControl(grid);

    const meLab = mkLabel('', { fontSize: meFont, color: '#A7B8CC', width: '100%', height: ME_LINE_H, noWrap: false });
    serverSection.addControl(meLab);
    const serverNoteLab = mkLabel('', {
      fontSize: noteFont, color: NOTE, width: '100%', height: NOTE_LINE_H, noWrap: false,
    });
    serverSection.addControl(serverNoteLab);
    box.addControl(serverSection);

    let open = true;
    const doClose = (): void => {
      if (!open) return;
      open = false;
      this.boardOpen = false;
      close();
    };
    const cl = accentButton(t('Закрыть'), NEUTRAL_BUTTON.action, CLOSE_H, closeFont, contentW);
    cl.onPointerUpObservable.add(doClose);
    box.addControl(cl);
    const dim = overlay.children[0] as Rectangle;
    dim.onPointerUpObservable.add(doClose);

    let serverListH = 0;
    const getServerSectionHeight = (): number => {
      const heights = [SECTION_H];
      if (grid.isVisible) heights.push(serverListH);
      heights.push(meH);
      if (serverNoteLab.isVisible) heights.push(serverNoteH);
      return heights.reduce((sum, height) => sum + height, 0)
        + serverSection.spacing * Math.max(0, heights.length - 1);
    };
    const calculatePanelHeight = (): number => {
      let children = [TITLE_H];
      if (showPlatformBoard) {
        if (yaGrid?.isVisible) children.push(yaGrid.heightInPixels / measureScale() || 0);
        if (yaRankLab?.isVisible) children.push(yaRankLab.heightInPixels / measureScale() || RANK_H);
        if (yaNoteLab?.isVisible) children.push(yaNoteH);
        children.push(TOGGLE_H);
      }
      if (!showPlatformBoard || serverExpanded) children.push(getServerSectionHeight());
      children.push(CLOSE_H);
      return PAD_Y * 2 + children.reduce((sum, height) => sum + height, 0)
        + GAP * Math.max(0, children.length - 1);
    };
    const setServerNoteHeight = (h: number): void => { serverNoteH = h; };
    const setYaNoteHeight = (h: number): void => { yaNoteH = h; };
    setBoardNote(serverNoteLab, t('Загружаем таблицу…'), false, setServerNoteHeight);
    serverSection.height = px(getServerSectionHeight());
    setPanelHeight(calculatePanelHeight());
    setMeText(meLab, '');
    grid.clearControls();
    const yaLoad = showPlatformBoard
      ? platform.getLeaderboardEntries('wins')
      : Promise.resolve(null);
    const [serverResult, yaResult] = await Promise.allSettled([
      this.app.api.boardList(),
      yaLoad,
    ]);
    if (!open) return;

    if (serverResult.status === 'fulfilled') {
      const res: BoardListMsg = serverResult.value;
      this.renderBoard(res, grid, meLab, serverNoteLab, rowStyle, setBoardNote, setMeText, setServerNoteHeight);
      const n = Math.min(MAX_ENTRIES, (res.entries ?? []).length);
      if (n === 0) {
        grid.isVisible = false;
        grid.height = px(0);
        serverListH = 0;
      } else {
        grid.isVisible = true;
        serverListH = Math.min(MAX_LIST_H, n * rowH + (n - 1) * rowSpacing + 4);
        grid.height = px(serverListH);
      }
    } else {
      grid.isVisible = false;
      grid.height = px(0);
      serverListH = 0;
      setMeText(meLab, '');
      setBoardNote(
        serverNoteLab,
        t((serverResult.reason as Error).message) || t('Не удалось загрузить таблицу'),
        true,
        setServerNoteHeight,
      );
    }
    serverSection.height = px(getServerSectionHeight());

    if (showPlatformBoard && yaGrid && yaRankLab && yaNoteLab) {
      yaGrid.clearControls();
      if (yaResult.status === 'fulfilled' && yaResult.value) {
        const data = yaResult.value;
        this.renderPlatformBoard(
          data, yaGrid, yaRankLab, yaNoteLab, rowStyle, isGamePush, setBoardNote, setYaNoteHeight,
        );
        const n = Math.min(MAX_ENTRIES, data.entries.length);
        yaGrid.isVisible = n > 0;
        yaGrid.height = px(n > 0
          ? Math.min(MAX_LIST_H, n * rowH + (n - 1) * rowSpacing + 4)
          : 0);
      } else {
        yaGrid.isVisible = false;
        yaGrid.height = px(0);
        yaRankLab.text = '';
        yaRankLab.isVisible = false;
        setBoardNote(yaNoteLab, t(isGamePush
          ? 'Не удалось загрузить таблицу GamePush'
          : 'Не удалось загрузить таблицу Яндекса'), true, setYaNoteHeight);
      }
    }
    serverSection.height = px(getServerSectionHeight());
    setPanelHeight(calculatePanelHeight());
  }

  private renderPlatformBoard(
    data: Awaited<ReturnType<typeof platform.getLeaderboardEntries>>,
    grid: StackPanel,
    rankLab: ReturnType<typeof mkLabel>,
    noteLab: ReturnType<typeof mkLabel>,
    style: BoardRowStyle,
    isGamePush: boolean,
    note: BoardNoteFn,
    setNoteHeight: (h: number) => void,
  ): void {
    grid.clearControls();
    const entries = data.entries.slice(0, 10);
    if (entries.length === 0) {
      grid.isVisible = false;
      note(noteLab, data.error
        ? t(isGamePush
          ? 'Не удалось загрузить таблицу GamePush'
          : 'Не удалось загрузить таблицу Яндекса')
        : t('Нет сыгранных партий'), !!data.error, setNoteHeight);
    } else {
      grid.isVisible = true;
      note(noteLab, '', false, setNoteHeight);
      entries.forEach((entry, i) => {
        const rank = entry.rank > 0 ? entry.rank : i + 1;
        const row = hrow(style.gap);
        row.width = '100%';
        row.height = px(style.rowH);
        row.addControl(mkLabel(`${rank}.`, {
          fontSize: style.font, noWrap: true, color: rankColor(rank, false),
          width: style.rankW, height: style.rowH, hAlign: 'left',
        }));
        row.addControl(mkLabel(textTruncate(entry.name, style.font, style.nameW), {
          fontSize: style.font, noWrap: true, color: WHITE90,
          width: style.nameW, height: style.rowH, hAlign: 'left',
        }));
        row.addControl(mkLabel(String(entry.score), {
          fontSize: style.font, noWrap: true, color: WHITE90,
          width: style.scoreW, height: style.rowH, hAlign: 'right',
        }));
        grid.addControl(row);
      });
    }
    rankLab.text = data.userRank > 0
      ? t('Ваше место: %d', data.userRank)
      : '';
    rankLab.fontSize = style.font;
    rankLab.width = px(style.width);
    rankLab.height = px(Math.max(
      Math.ceil(style.font * 1.5),
      Math.ceil(estimateWrappedTextHeight(rankLab.text || '0', style.width, style.font) + 6),
    ));
    rankLab.isVisible = data.userRank > 0;
  }

  // _render_board-порт: строки «место · игрок · победы».
  private renderBoard(
    res: BoardListMsg,
    grid: StackPanel,
    meLab: ReturnType<typeof mkLabel>,
    noteLab: ReturnType<typeof mkLabel>,
    style: BoardRowStyle,
    note: BoardNoteFn,
    me: BoardMeFn,
    setNoteHeight: (h: number) => void,
  ): void {
    grid.clearControls();
    const entries = (res.entries ?? []).slice(0, 10);
    if (entries.length === 0) {
      note(noteLab, t('Нет сыгранных партий'), false, setNoteHeight);
    } else {
      note(noteLab, '', false, setNoteHeight);
    }
    const myNick = res.me?.nick ?? '';
    entries.forEach((e, i) => {
      const mine = myNick !== '' && e.nick === myNick;
      const row = hrow(style.gap);
      row.width = '100%';
      row.height = px(style.rowH);
      row.addControl(mkLabel(`${i + 1}.`, {
        fontSize: style.font, noWrap: true,
        color: rankColor(i + 1, mine), width: style.rankW, height: style.rowH, hAlign: 'left',
      }));
      row.addControl(mkLabel(textTruncate(e.nick, style.font, style.nameW), {
        fontSize: style.font, noWrap: true,
        color: mine ? '#A7B8CC' : WHITE90,
        width: style.nameW, height: style.rowH, hAlign: 'left',
      }));
      row.addControl(mkLabel(String(e.wins), {
        fontSize: style.font, noWrap: true,
        color: mine ? '#A7B8CC' : WHITE90,
        width: style.scoreW, height: style.rowH, hAlign: 'right',
      }));
      grid.addControl(row);
    });
    me(meLab, res.me
      ? t('Ваше место: %d · побед %d · партий %d', res.me.rank, res.me.wins, res.me.games)
      : t('Сыграйте партию, чтобы попасть в топ'));
  }

  // =============================================================== события сети (из App)

  // «Назад» в главное меню (online_lobby.gd close(), 203-218): комнату не
  // покидаем. Идущая партия — мягкий выход (место держится, сервер вернёт
  // room в ROOM_LEFT); лобби — просто паркуем локально. Возвращаем решение,
  // чтобы App сделал запрос/баннер.
  takeRoomForLeave(): { started: boolean; room: RoomLobbyView | null } {
    const out = { started: this.started, room: this.currentRoom };
    this.started = false;
    this.currentRoom = null;
    this.lobbyReady = false;
    return out;
  }

  // Игра закрылась в главное меню: забываем экранное состояние старой
  // комнаты, но pending в Api оставляем для баннера и последующего resume.
  resetAfterGameExit(): void {
    this.started = false;
    this.currentRoom = null;
    this.lobbyReady = false;
  }

  preparePendingReturn(): void {
    this.started = false;
    this.currentRoom = null;
    this.lobbyReady = false;
  }

  onRoomState(room: RoomLobbyView): void {
    this.applyRoom(room);
  }

  // ROOM_LEFT: комната закрылась (или нас выписали) — возвращаемся в список.
  onLeftRoom(): void {
    this.started = false;
    this.currentRoom = null;
    if (this.page === 'lobby') {
      this.setPage('rooms');
      void this.loadRooms(false);
    }
  }

  onSessionClosed(): void {
    this.updateStatus();
    setNote(this.busyLab, t('Нет связи с сервером'), true);
  }

  // ===== pending_room: «вы всё ещё в комнате» (net.gd 46-219) =====

  // Место сохранилось (мягкий выход / вход при живой комнате):
  // баннер на странице комнат с «Вернуться»/«Покинуть».
  applyPending(room: RoomLobbyView | null): void {
    this.pendingRoomState = room;
    if (!this.pendingBox) return;
    this.pendingBox.isVisible = room !== null;
    this.pendingLab.text = room
      ? (room.state === 'playing'
        ? t('Вы всё ещё в партии «%s». Вернуться?', room.name || room.code)
        : t('Вы всё ещё в комнате «%s». Вернуться?', room.name || room.code))
      : '';
    if (room) this.layoutPendingBox();
  }

  // Баннер растёт по высоте и складывает кнопки в колонку, если крупный
  // текст уже не помещается рядом. Фиксированная строка обрезала и подпись,
  // и кнопку «Покинуть» при масштабе ×2.
  private layoutPendingBox(): void {
    if (!this.pendingRoomState) return;
    const innerW = Math.max(120, this.avail - 24);
    const labelFont = fs(13);
    const labelH = estimateWrappedTextHeight(this.pendingLab.text, innerW, labelFont) + 4;
    this.pendingLab.fontSize = labelFont;
    this.pendingLab.width = px(innerW);
    this.pendingLab.height = px(labelH);
    this.pendingLab.left = px(12);
    this.pendingLab.top = px(8);
    this.pendingLab.resizeToFit = true;
    const buttonFont = fs(13);
    const buttonH = Math.max(SMALL_H, Math.ceil(buttonFont * 1.7));
    const returnW = Math.max(96, Math.ceil(measureTextWidth(this.pendingReturnBtn.textBlock!.text, buttonFont)) + 28);
    const leaveW = Math.max(88, Math.ceil(measureTextWidth(this.pendingLeaveBtn.textBlock!.text, buttonFont)) + 28);
    const stacked = returnW + leaveW + 8 > innerW;
    const buttonW = stacked ? innerW : Math.floor((innerW - 8) / 2);
    const actionsH = stacked ? buttonH * 2 + 8 : buttonH;
    this.pendingActions.isVertical = stacked;
    this.pendingActions.spacing = 8;
    this.pendingActions.width = px(innerW);
    this.pendingActions.height = px(actionsH);
    this.pendingActions.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.pendingActions.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.pendingActions.left = px(12);
    this.pendingActions.top = px(8 + labelH + 6);
    for (const b of [this.pendingReturnBtn, this.pendingLeaveBtn]) {
      b.width = px(buttonW);
      b.height = px(buttonH);
      b.fontSize = buttonFont;
      b.textBlock!.fontSize = buttonFont;
      b.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    }
    this.pendingBox.height = px(8 + labelH + 6 + actionsH + 8);
  }

  // Вернуться: идущая партия — через game.rejoin, лобби — room.join.
  // busyFlag здесь не преграда: вход в меню параллельно запускает сбор
  // списка комнат, и раньше этот флаг молча глотал «Вернуться».
  private returning = false;

  async returnToPending(): Promise<void> {
    const room = this.pendingRoomState;
    if (!room || this.returning) return;
    this.preparePendingReturn();
    this.returning = true;
    this.setBusy(t('Заходим в %s…', room.code));
    try {
      // Меню могло открыть экран до завершения входа: rejoin нельзя слать
      // в закрытый сокет. Ждём общий doConnect (он же ждёт меню).
      if (!this.app.api.isOpen) {
        await this.doConnect();
        if (!this.app.api.isOpen) {
          this.setBusy('');
          this.showToast(t('Нет связи с сервером'));
          return;
        }
        this.setBusy(t('Заходим в %s…', room.code));
      }
      if (room.state === 'playing') {
        const env = await this.app.api.rejoin();
        this.setBusy('');
        this.onRoomStateOrGame(env);
        return;
      }
      const env = await this.app.api.joinRoom(room.code, '');
      this.setBusy('');
      this.onRoomStateOrGame(env);
    } catch (e) {
      this.setBusy('');
      const msg = (e as Error).message;
      // Комнаты больше нет: место не держится, баннер врал бы
      // (online_lobby.gd:985-989).
      if (msg.includes('не найдена')) this.app.api.parkRoom(null);
      this.showToast(msg);
    } finally {
      this.returning = false;
    }
  }

  // Покинуть место окончательно (room.drop).
  async dropPending(): Promise<void> {
    if (!this.pendingRoomState || this.returning) return;
    this.returning = true;
    this.setBusy(t('Покидаем комнату…'));
    try {
      await this.app.api.dropRoom();
    } catch {
      /* уже не существует */
    }
    this.setBusy('');
    this.returning = false;
  }

  // Ответ join/rejoin: лобби или сразу партия.
  private onRoomStateOrGame(env: RoomLobbyEnvelope | GameEnvelope): void {
    if (env.t === S2C.GAME_STATE) {
      if (this.started) return;
      this.started = true;
      this.app.enterGame(env as GameEnvelope);
      return;
    }
    this.applyRoom((env as RoomLobbyEnvelope).room);
  }

  // Серверный TOAST: показываем в busy-строке и прибираем через 4 с.
  showToast(text: string): void {
    if (this.busyFlag) return;
    setNote(this.busyLab, t(text), false);
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      if (!this.busyFlag) setNote(this.busyLab, '', false);
      this.toastTimer = null;
    }, 4000);
  }

  // =============================================================== таймеры

  private startTimers(): void {
    this.stopTimers();
    this.healthTimer = setInterval(() => void this.onHealthTick(), HEALTH_TICK_MS);
    this.roomsTimer = setInterval(() => void this.onRoomsTick(), ROOMS_TICK_MS);
  }

  stopTimers(): void {
    if (this.healthTimer !== null) clearInterval(this.healthTimer);
    if (this.roomsTimer !== null) clearInterval(this.roomsTimer);
    this.healthTimer = null;
    this.roomsTimer = null;
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
  }

  /** Ушли с сетевого экрана: никаких фоновых опросов и анимаций. */
  suspend(): void {
    this.stopTimers();
    this.stopRoomsSpin();
  }

  /** Экран пересобран/показан заново — возвращаем фоновые опросы. */
  resumeTimers(): void {
    this.startTimers();
  }

  // _on_tick-порт: сервер умирает молча — сами пробуем вернуться.
  private async onHealthTick(): Promise<void> {
    const api = this.app.api;
    if (api.isOpen || this.connecting || this.busyFlag) return;
    // сессия сама переподключается с backoff — не мешаем вторым сокетом
    if (api.session.reconnecting) {
      this.updateStatus();
      return;
    }
    if (!api.ref) return;
    try {
      await api.connect(api.ref.id);
    } catch {
      return; // остаёмся офлайн до следующего тика
    }
    this.updateStatus();
    setNote(this.busyLab, '', false);
    this.updateButtons();
    if (api.user && this.page === 'rooms') void this.loadRooms(true);
  }

  // _on_rooms_tick-порт: раз в 10 секунд молча освежаем список, пока на
  // него смотрим: только чтение и только в покое.
  private async onRoomsTick(): Promise<void> {
    // Освежаем, только пока реально открыт экран комнат: таймер продолжает
    // жить и после ухода из «Игры по сети», и без этой проверки шли бы
    // лишние запросы в фоне.
    if (this.app.current !== 'online' || this.page !== 'rooms') return;
    if (this.busyFlag || this.roomsLoading || !this.app.api.user) return;
    await this.loadRooms(true);
  }
}
