import {
  Container,
  Control,
  Image as GuiImage,
  InputText,
  Rectangle,
  ScrollViewer,
  StackPanel,
} from '@babylonjs/gui';
import { t } from '../core/lang';
import {
  BOT_LEVEL_NAMES,
  MAX_NAME_LEN,
  MAX_PLAYERS,
  MIN_PLAYERS,
  TEXT_SCALE_NAMES,
  TILE_SIZE_NAMES,
  freshPlayerName,
  fsCapped,
  loadSettings,
  saveSettings,
  setBot,
  setPlayerCount,
  setPlayerName,
} from '../core/settings';
import {
  enableSmoothScroll,
  endInputSession,
  fitTextFontSize,
  focusInputOnTap,
  measureTextWidth,
  mkButton,
  mkLabel,
  modalOverlay,
  onInputBlur,
  px,
  setInputMaxLength,
  sliderRow,
  softPanel,
} from './uiskin';
import { avatarTexture, menuIconTexture } from './skin_art';
import type { MenuIconName } from './skin_art';
import { botCharacterFor } from '../core/meta';
import { viewHeight, viewWidth } from './viewport';
import { applySoundPreference, applyVolumePreferences } from '../core/sound';
import { isSoundEnabled, play, setSoundEnabled } from '../core/audio';

type Host = import('@babylonjs/gui').Container;

// Цветные кольца вокруг аватаров: игрок и бот визуально различаются
// в списках настроек. Оттенки приглушены, чтобы не спорить с графитовым
// фоном модалки.
const RING_PLAYER = '#8AB49B';
const RING_BOT = '#A79BC4';

// Настройки партии — служебный экран: графитовые поверхности и яркое
// золото магазина/достижений в акцентах, без кислотных оттенков.
const SETUP = {
  gold: '#FFD54F',
  goldHover: '#FFE082',
  goldPress: '#E0B93F',
  goldText: '#2A2415',
  card: '#20242BCC',
  cardActive: '#2A2F38EE',
  cardBorder: 'rgba(255,255,255,0.1)',
  field: '#12151A',
  switchOff: '#353B45',
  text: '#EDEFF3',
  dim: '#98A1AD',
  green: '#3C6E57',
  greenHover: '#487F65',
  greenPress: '#305944',
};

export function openGameSetupOverlay(parent: Host, onDone: () => void): void {
  const vw = viewWidth();
  const vh = viewHeight();
  const panelWidth = Math.max(300, Math.min(vw - 32, 480));
  const panelHeight = Math.max(360, Math.min(vh - 24, 860));
  const pad = 14;
  const contentWidth = Math.max(180, panelWidth - pad * 2);
  const rowFont = fsCapped(15, 1);
  const titleFont = fitTextFontSize(t('Настройки партии'), (contentWidth - 100) / 1.08, fsCapped(21, 1), 15);

  const { overlay, close } = modalOverlay(parent, 'gameSetupOverlay', { alpha: 0.72, zIndex: 840 });
  const panel = softPanel({
    bg: '#191C22',
    border: 'rgba(255,255,255,0.14)',
    thickness: 1,
    corner: 22,
    width: panelWidth,
    height: panelHeight,
  });
  overlay.addControl(panel.root);

  const closeAll = (): void => {
    // Завершаем ввод до уничтожения полей: пустые имена успевают замениться
    // на имя по умолчанию, а набранное — сохраниться.
    endInputSession();
    close();
    onDone();
  };

  // ===== шапка =====
  const headH = Math.max(54, Math.ceil(titleFont * 1.6));
  const head = new Container('setupHead');
  head.width = px(contentWidth);
  head.height = px(headH);
  head.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  head.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
  head.top = px(pad);
  panel.root.addControl(head);

  const headIcon = new GuiImage('setupHeadIcon', menuIconTexture('people', SETUP.gold, 64));
  headIcon.width = px(30);
  headIcon.height = px(30);
  headIcon.stretch = GuiImage.STRETCH_FILL;
  headIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  headIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  headIcon.left = px(6);
  headIcon.isHitTestVisible = false;
  head.addControl(headIcon);

  const title = mkLabel(t('Настройки партии'), {
    color: SETUP.gold,
    fontSize: titleFont,
    width: Math.max(120, contentWidth - 92),
    height: headH,
    align: 'left',
    hAlign: 'left',
    vAlign: 'center',
    noWrap: true,
  });
  title.fontWeight = 'bold';
  title.left = px(44);
  title.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  title.isHitTestVisible = false;
  head.addControl(title);

  const closeBox = softPanel({
    bg: '#22262E', border: 'rgba(255,255,255,0.16)', thickness: 1, corner: 19, width: 38, height: 38,
  });
  closeBox.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
  closeBox.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  closeBox.root.hoverCursor = 'pointer';
  closeBox.root.isPointerBlocker = true;
  closeBox.root.onPointerUpObservable.add(closeAll);
  const closeIcon = new GuiImage('setupClose', menuIconTexture('close', '#C6CDD6', 48));
  closeIcon.width = px(18);
  closeIcon.height = px(18);
  closeIcon.stretch = GuiImage.STRETCH_FILL;
  closeIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  closeIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  closeIcon.isHitTestVisible = false;
  closeBox.root.addControl(closeIcon);
  head.addControl(closeBox.root);

  // ===== кнопка «Готово» внизу =====
  const doneH = Math.max(58, Math.min(68, Math.round(fsCapped(20, 1) * 1.7) + 22));
  const doneLabel = t('Готово');
  const done = mkButton(doneLabel, {
    fontSize: fsCapped(20, 1),
    height: doneH,
    width: contentWidth,
    corner: 16,
    theme: { bg: SETUP.green, hover: SETUP.greenHover, press: SETUP.greenPress },
    onClick: closeAll,
  });
  done.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  done.verticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
  done.top = px(-pad);
  done.textBlock!.fontWeight = 'bold';
  const doneTextW = measureTextWidth(doneLabel, fsCapped(20, 1));
  const playIcon = new GuiImage('setupPlay', menuIconTexture('play', '#FFFFFF', 48));
  playIcon.width = px(20);
  playIcon.height = px(20);
  playIcon.stretch = GuiImage.STRETCH_FILL;
  playIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  playIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  playIcon.left = px(-(doneTextW / 2 + 18));
  playIcon.isHitTestVisible = false;
  done.addControl(playIcon);
  panel.root.addControl(done);

  // ===== прокручиваемое содержимое =====
  const scrollTop = pad + headH + 10;
  const scrollH = Math.max(120, panelHeight - scrollTop - doneH - pad - 12);
  const scroll = new ScrollViewer('setupScroll');
  scroll.thickness = 0;
  scroll.barSize = 4;
  scroll.width = px(contentWidth);
  scroll.height = px(scrollH);
  scroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  scroll.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
  scroll.top = px(scrollTop);
  panel.root.addControl(scroll);
  enableSmoothScroll(scroll);

  const list = new StackPanel('setupList');
  list.isVertical = true;
  list.spacing = 8;
  list.width = '100%';
  scroll.addControl(list);

  const S = loadSettings();

  // ===== строка количества игроков =====
  const countH = 50;
  const countRow = softPanel({
    bg: SETUP.card, border: SETUP.cardBorder, thickness: 1, corner: 14, height: countH,
  });
  countRow.root.width = '100%';
  list.addControl(countRow.root);

  const countIcon = new GuiImage('setupCountIcon', menuIconTexture('people', SETUP.gold, 48));
  countIcon.width = px(24);
  countIcon.height = px(24);
  countIcon.stretch = GuiImage.STRETCH_FILL;
  countIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
  countIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  countIcon.left = px(12);
  countIcon.isHitTestVisible = false;
  countRow.root.addControl(countIcon);

  const stepW = Math.min(172, Math.max(132, Math.round(contentWidth * 0.42)));
  const countTextW = Math.max(86, contentWidth - 46 - stepW - 24);
  const countLab = mkLabel(t('Игроков:'), {
    color: SETUP.text, fontSize: fsCapped(16, 1), width: countTextW,
    height: countH, align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
  });
  countLab.left = px(46);
  countLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  countLab.isHitTestVisible = false;
  countRow.root.addControl(countLab);

  const stepper = softPanel({
    bg: SETUP.field, border: 'rgba(255,255,255,0.14)', thickness: 1, corner: 21, width: stepW, height: 42,
  });
  stepper.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
  stepper.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
  stepper.root.left = px(-8);
  countRow.root.addControl(stepper.root);

  const countValue = mkLabel(String(S.player_count), {
    color: SETUP.gold, fontSize: fsCapped(18, 1), width: stepW - 72, height: 42,
    align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
  });
  countValue.fontWeight = 'bold';
  countValue.isHitTestVisible = false;
  stepper.root.addControl(countValue);

  const changeCount = (delta: number): void => {
    const next = Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, S.player_count + delta));
    if (next === S.player_count) return;
    setPlayerCount(next);
    saveSettings({});
    reopen();
  };

  const countButton = (icon: MenuIconName, right: boolean): void => {
    const hit = new Rectangle(`count${icon}`);
    hit.width = px(48);
    hit.height = px(42);
    hit.thickness = 0;
    hit.background = '#FFFFFF01';
    hit.horizontalAlignment = right ? Control.HORIZONTAL_ALIGNMENT_RIGHT : Control.HORIZONTAL_ALIGNMENT_LEFT;
    hit.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    hit.hoverCursor = 'pointer';
    hit.onPointerUpObservable.add(() => changeCount(right ? 1 : -1));
    const img = new GuiImage(`countIcon${icon}`, menuIconTexture(icon, '#C3C9D2', 48));
    img.width = px(17);
    img.height = px(17);
    img.stretch = GuiImage.STRETCH_FILL;
    img.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    img.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    img.isHitTestVisible = false;
    hit.addControl(img);
    stepper.root.addControl(hit);
  };
  countButton('left', false);
  countButton('right', true);

  // ===== игроки =====
  const names = new StackPanel('setupNames');
  names.isVertical = true;
  names.spacing = 8;
  names.width = '100%';
  list.addControl(names);

  const rowFills: Rectangle[] = [];
  const setActiveRow = (index: number): void => {
    for (let i = 0; i < rowFills.length; i += 1) {
      const active = i === index;
      rowFills[i].color = active ? SETUP.gold : SETUP.cardBorder;
      rowFills[i].thickness = active ? 2 : 1;
      rowFills[i].background = active ? SETUP.cardActive : SETUP.card;
    }
  };

  const playerH = 56;
  const avatarS = 40;
  const botBlockW = 78;
  const textLeft = 10 + avatarS + 10;
  const inputW = Math.max(80, contentWidth - textLeft - botBlockW - 10);
  const inputH = 40;
  for (let i = 0; i < S.player_count; i += 1) {
    const isBotSeat = S.player_is_bot[i] ?? false;
    const row = softPanel({
      bg: SETUP.card, border: SETUP.cardBorder, thickness: 1, corner: 14, height: playerH,
    });
    row.root.width = '100%';
    row.root.hoverCursor = 'pointer';
    row.root.isPointerBlocker = true;
    names.addControl(row.root);
    rowFills.push(row.fill);

    const av = new GuiImage(
      `setupAvatar${i}`,
      avatarTexture(isBotSeat ? botCharacterFor(i, S.bot_level).id : 'guest', isBotSeat ? RING_BOT : RING_PLAYER),
    );
    av.width = px(avatarS);
    av.height = px(avatarS);
    av.stretch = GuiImage.STRETCH_FILL;
    av.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    av.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    av.left = px(10);
    av.isHitTestVisible = false;
    row.root.addControl(av);

    const inputBack = new Rectangle(`setupInputBack${i}`);
    inputBack.width = px(inputW);
    inputBack.height = px(inputH);
    inputBack.cornerRadius = 11;
    inputBack.thickness = 1;
    inputBack.color = '#FFFFFF12';
    inputBack.background = SETUP.field;
    inputBack.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    inputBack.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    inputBack.left = px(textLeft);
    inputBack.isHitTestVisible = false;
    row.root.addControl(inputBack);

    const input = new InputText(undefined, S.player_names[i] ?? '');
    input.width = px(inputW - 18);
    input.height = px(inputH - 2);
    input.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    input.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    input.left = px(textLeft + 10);
    input.color = SETUP.text;
    input.background = '#00000000';
    input.focusedBackground = '#00000000';
    input.thickness = 0;
    input.fontSize = rowFont;
    input.fontFamily = 'Arial, sans-serif';
    // Пустое имя не оставляем безликим «Игрок N»: подставляем живое имя
    // персонажа на текущем языке — и в подсказке, и в самом поле после
    // потери фокуса.
    const fallbackName = freshPlayerName(i);
    input.placeholderText = fallbackName;
    input.placeholderColor = '#FFFFFF55';
    focusInputOnTap(input);
    setInputMaxLength(input, MAX_NAME_LEN);
    // Пустое имя не оставляем «серым»: подставляем имя по умолчанию
    // на текущем языке прямо в поле, чтобы было видно, кого сохранили.
    onInputBlur(input, () => {
      const typed = input.text.trim();
      const finalName = typed === '' ? fallbackName : typed;
      if (input.text !== finalName) input.text = finalName;
      setPlayerName(i, finalName);
    });
    input.onPointerDownObservable.add(() => setActiveRow(i));
    row.root.addControl(input);

    const botToggle = new Container(`setupBot${i}`);
    botToggle.width = px(botBlockW);
    botToggle.height = px(playerH);
    botToggle.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    botToggle.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    row.root.addControl(botToggle);

    const botBox = new Rectangle(`setupBotBox${i}`);
    botBox.width = px(26);
    botBox.height = px(26);
    botBox.cornerRadius = 7;
    botBox.thickness = 1;
    botBox.color = isBotSeat ? SETUP.gold : '#FFFFFF33';
    botBox.background = isBotSeat ? SETUP.gold : SETUP.field;
    botBox.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    botBox.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    botBox.left = px(4);
    botBox.isHitTestVisible = false;
    botToggle.addControl(botBox);

    if (isBotSeat) {
      const tick = mkLabel('✓', {
        color: SETUP.goldText, fontSize: fsCapped(15, 1), width: 26, height: 26,
        align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
      });
      tick.fontWeight = 'bold';
      tick.isHitTestVisible = false;
      botBox.addControl(tick);
    }

    const botLab = mkLabel(t('Бот'), {
      color: SETUP.text, fontSize: rowFont, width: 42, height: playerH,
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    botLab.left = px(36);
    botLab.isHitTestVisible = false;
    botToggle.addControl(botLab);

    const botHit = new Rectangle(`setupBotHit${i}`);
    botHit.width = '100%';
    botHit.height = '100%';
    botHit.thickness = 0;
    botHit.background = '#FFFFFF01';
    botHit.hoverCursor = 'pointer';
    botHit.onPointerUpObservable.add(() => {
      setActiveRow(i);
      setBot(i, !isBotSeat);
      reopen();
    });
    botToggle.addControl(botHit);

    row.root.onPointerDownObservable.add(() => setActiveRow(i));
  }
  setActiveRow(0);

  // ===== переключатели =====
  const switchRow = (
    icon: MenuIconName,
    label: string,
    value: boolean,
    onChange: (v: boolean) => void,
  ): void => {
    const rowH = 50;
    const row = softPanel({
      bg: SETUP.card, border: SETUP.cardBorder, thickness: 1, corner: 14, height: rowH,
    });
    row.root.width = '100%';
    list.addControl(row.root);

    const ic = new GuiImage(`setupIcon${icon}`, menuIconTexture(icon, SETUP.gold, 48));
    ic.width = px(24);
    ic.height = px(24);
    ic.stretch = GuiImage.STRETCH_FILL;
    ic.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    ic.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    ic.left = px(12);
    ic.isHitTestVisible = false;
    row.root.addControl(ic);

    const lab = mkLabel(label, {
      color: SETUP.text, fontSize: rowFont, width: Math.max(90, contentWidth - 100),
      height: rowH, align: 'left', hAlign: 'left', vAlign: 'center', noWrap: false,
    });
    lab.left = px(46);
    lab.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    lab.isHitTestVisible = false;
    row.root.addControl(lab);

    let state = value;
    const sw = new Container(`setupSwitch${icon}`);
    sw.width = px(54);
    sw.height = px(30);
    sw.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    sw.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    sw.left = px(-10);
    sw.hoverCursor = 'pointer';
    row.root.addControl(sw);

    const track = new Rectangle(`setupTrack${icon}`);
    track.width = '100%';
    track.height = '100%';
    track.cornerRadius = 15;
    track.thickness = 0;
    track.isHitTestVisible = false;
    sw.addControl(track);

    const knob = new Rectangle(`setupKnob${icon}`);
    knob.width = px(24);
    knob.height = px(24);
    knob.cornerRadius = 12;
    knob.thickness = 0;
    knob.background = '#FFFFFF';
    knob.isHitTestVisible = false;
    sw.addControl(knob);

    const paint = (): void => {
      track.background = state ? SETUP.gold : SETUP.switchOff;
      knob.horizontalAlignment = state ? Control.HORIZONTAL_ALIGNMENT_RIGHT : Control.HORIZONTAL_ALIGNMENT_LEFT;
      knob.left = px(state ? -3 : 3);
    };
    paint();

    const hit = new Rectangle(`setupSwitchHit${icon}`);
    hit.width = '100%';
    hit.height = '100%';
    hit.thickness = 0;
    hit.background = '#FFFFFF01';
    hit.hoverCursor = 'pointer';
    hit.onPointerUpObservable.add(() => {
      state = !state;
      paint();
      onChange(state);
    });
    sw.addControl(hit);
  };

  switchRow('clock', t('Первый ход: от 30'), S.require_30, (v) => saveSettings({ require_30: v }));
  switchRow('robot', t('Анимация бота'), S.bot_anim, (v) => saveSettings({ bot_anim: v }));
  switchRow('note', t('Звук'), isSoundEnabled(), (v) => {
    saveSettings({ sound: v });
    setSoundEnabled(v);
    applySoundPreference(v);
  });

  // ===== громкость музыки и эффектов =====
  // Держим значения отдельно от снимка настроек S: saveSettings() заменяет
  // объект настроек, и старый снимок переставал видеть актуальные громкости.
  const volumes = { music: S.music_volume, sfx: S.sfx_volume };
  const applyVolumes = (): void => applyVolumePreferences(volumes.music, volumes.sfx);
  // Страховка от потерянного pointerup: даже если палец ушёл за пределы
  // ползунка и отпускание не дошло, громкость всё равно сохранится.
  let volSaveTimer = 0;
  const saveVolumesSoon = (): void => {
    if (volSaveTimer) window.clearTimeout(volSaveTimer);
    volSaveTimer = window.setTimeout(() => {
      volSaveTimer = 0;
      saveSettings({ music_volume: volumes.music, sfx_volume: volumes.sfx });
    }, 500);
  };
  const commitVolumes = (): void => {
    if (volSaveTimer) {
      window.clearTimeout(volSaveTimer);
      volSaveTimer = 0;
    }
    applyVolumes();
    saveSettings({ music_volume: volumes.music, sfx_volume: volumes.sfx });
  };
  const volumeRow = (
    label: string,
    value: number,
    onLive: (v: number) => void,
    onCommit: (v: number) => void,
  ): void => {
    const cardH = Math.max(64, Math.ceil(rowFont * 3.4));
    const card = softPanel({
      bg: SETUP.card,
      border: SETUP.cardBorder,
      thickness: 1,
      corner: 14,
      height: cardH,
    });
    card.root.width = '100%';
    list.addControl(card.root);
    const sl = sliderRow(label, value, {
      fontSize: rowFont,
      color: SETUP.gold,
      track: '#FFFFFF22',
      height: 24,
      onChange: onLive,
      onCommit,
    });
    sl.root.width = px(contentWidth - 24);
    sl.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    sl.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    card.root.addControl(sl.root);
  };
  volumeRow(
    t('Музыка'),
    S.music_volume,
    (v) => { volumes.music = v; applyVolumes(); saveVolumesSoon(); },
    (v) => {
      volumes.music = v;
      commitVolumes();
    },
  );
  volumeRow(
    t('Эффекты'),
    S.sfx_volume,
    (v) => { volumes.sfx = v; applyVolumes(); saveVolumesSoon(); },
    (v) => {
      volumes.sfx = v;
      commitVolumes();
      // Короткий щелчок — сразу слышно, насколько громко будут эффекты.
      play('click');
    },
  );

  // ===== варианты: сложность, текст, карточки, язык =====
  const optionRow = (
    icon: MenuIconName,
    label: string,
    values: string[],
    current: number,
    pick: (i: number) => void,
  ): void => {
    const n = values.length;
    const iconW = 24;
    const labelW = Math.min(132, Math.max(92, Math.round(contentWidth * 0.3)));
    const gap = 6;
    const inlineArea = contentWidth - 44 - labelW - 8;
    const inlineW = Math.floor((inlineArea - gap * (n - 1)) / n);
    const inline = inlineW >= 92;
    const gridW = inline ? inlineArea : contentWidth - 12;
    // Длинные подписи (4 сложности, 6 размеров карточек) не влезают в
    // узкую строку. На широком экране раскладываем их в ряд, на телефоне —
    // в две колонки, чтобы текст не обрезался.
    let cols = n;
    if (!inline) {
      if (n === 4) cols = gridW >= 4 * 86 + gap * 3 ? 4 : 2;
      else if (n === 6) cols = 3;
    }
    const segWFor = (c: number): number => (
      inline ? inlineW : Math.floor((gridW - gap * (c - 1)) / c)
    );
    let segW = segWFor(cols);
    // Если самое длинное значение не влезает даже обычным кеглем, на
    // широкой сетке переходим с четырёх колонок на две: «Невозможный»
    // получает полноценный размер вместо мелкого текста.
    const segBase = fsCapped(12, 1);
    const longestSeg = Math.max(...values.map((v) => measureTextWidth(v, segBase, true)));
    if (!inline && cols === 4 && longestSeg > segW - 16) {
      cols = 2;
      segW = segWFor(cols);
    }
    const rows = Math.ceil(n / cols);
    const gridH = rows * 38 + (rows - 1) * gap;
    const rowH = inline ? 50 : 40 + gridH + 2;
    const row = new Container(`setupOption${icon}`);
    row.width = '100%';
    row.height = px(rowH);
    list.addControl(row);

    const ic = new GuiImage(`setupOptIcon${icon}`, menuIconTexture(icon, SETUP.gold, 48));
    ic.width = px(iconW);
    ic.height = px(iconW);
    ic.stretch = GuiImage.STRETCH_FILL;
    ic.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    ic.verticalAlignment = inline ? Control.VERTICAL_ALIGNMENT_CENTER : Control.VERTICAL_ALIGNMENT_TOP;
    ic.left = px(6);
    ic.top = inline ? px(0) : px(2);
    ic.isHitTestVisible = false;
    row.addControl(ic);

    const lab = mkLabel(label, {
      color: SETUP.text, fontSize: fsCapped(14, 1), width: labelW,
      height: inline ? rowH : 30,
      align: 'left', hAlign: 'left', vAlign: inline ? 'center' : 'top', noWrap: false,
    });
    lab.left = px(38);
    lab.verticalAlignment = inline ? Control.VERTICAL_ALIGNMENT_CENTER : Control.VERTICAL_ALIGNMENT_TOP;
    lab.top = inline ? px(0) : px(0);
    lab.isHitTestVisible = false;
    row.addControl(lab);

    const segments = new StackPanel(`setupSegs${icon}`);
    segments.isVertical = true;
    segments.spacing = gap;
    segments.height = px(gridH);
    segments.width = px(gridW);
    segments.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    segments.verticalAlignment = inline ? Control.VERTICAL_ALIGNMENT_CENTER : Control.VERTICAL_ALIGNMENT_TOP;
    segments.top = inline ? px(0) : px(38);
    row.addControl(segments);

    const gridRows: StackPanel[] = [];
    for (let r = 0; r < rows; r += 1) {
      const line = new StackPanel(`setupSegRow${icon}${r}`);
      line.isVertical = false;
      line.spacing = gap;
      line.height = px(38);
      line.width = px(gridW);
      segments.addControl(line);
      gridRows.push(line);
    }

    for (let i = 0; i < n; i += 1) {
      const active = i === current;
      // Активная кнопка рисуется жирной: подбираем кегль по жирному
      // начертанию, иначе «Невозможный» вылезает за края и обрезается.
      const segFont = fitTextFontSize(values[i], segW - 16, segBase, 9, true);
      const btn = mkButton(values[i], {
        height: 38,
        width: segW,
        fontSize: segFont,
        corner: 10,
        theme: active
          ? { bg: SETUP.gold, hover: SETUP.goldHover, press: SETUP.goldPress, border: 'rgba(255,224,130,0.6)' }
          : { bg: '#22262E', hover: '#2C323B', press: '#1A1E25' },
        onClick: () => {
          pick(i);
          reopen();
        },
      });
      btn.fontSize = segFont;
      btn.textBlock!.fontSize = segFont;
      if (active) {
        btn.textBlock!.color = SETUP.goldText;
        btn.textBlock!.fontWeight = 'bold';
        btn.onPointerEnterObservable.add(() => { btn.textBlock!.color = SETUP.goldText; });
        btn.onPointerOutObservable.add(() => { btn.textBlock!.color = SETUP.goldText; });
        btn.onPointerUpObservable.add(() => { btn.textBlock!.color = SETUP.goldText; });
      }
      gridRows[Math.floor(i / cols)].addControl(btn);
    }
  };

  optionRow('stats', t('Сложность:'), BOT_LEVEL_NAMES.map((n) => t(n)), S.bot_level, (i) => {
    saveSettings({ bot_level: i });
  });
  optionRow('text', t('Текст:'), TEXT_SCALE_NAMES.map((n) => t(n)), S.text_scale, (i) => {
    saveSettings({ text_scale: i });
  });
  optionRow('cards', t('Карточки:'), TILE_SIZE_NAMES.map((n) => t(n)), S.tile_step, (i) => {
    saveSettings({ tile_step: i, tile_step_custom: true });
  });
  optionRow('people', t('Язык'), ['Русский', 'English'], S.lang === 'en' ? 1 : 0, (i) => {
    saveSettings({ lang: i === 1 ? 'en' : 'ru' });
  });

  // Пересобрать окно после изменения количества игроков/ботов/языка.
  function reopen(): void {
    // Смена настроек пересоздаёт поля — сохраняем имя из активного ввода
    // и корректно закрываем клавиатурную сессию.
    endInputSession();
    close();
    openGameSetupOverlay(parent, onDone);
  }
}
