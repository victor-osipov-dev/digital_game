import { Container, Control, Image as GuiImage, InputText, ScrollViewer, StackPanel } from '@babylonjs/gui';
import { t } from '../core/lang';
import {
  BOT_LEVEL_NAMES,
  MAX_NAME_LEN,
  MAX_PLAYERS,
  MIN_PLAYERS,
  TEXT_SCALE_NAMES,
  TILE_SIZE_NAMES,
  fsCapped,
  loadSettings,
  saveSettings,
  setBot,
  setPlayerCount,
  setPlayerName,
} from '../core/settings';
import {
  BUTTON_STYLE,
  DropdownCtx,
  checkboxRow,
  dropdownRow,
  enableSmoothScroll,
  endInputSession,
  focusInputOnTap,
  hrow,
  mkButton,
  mkLabel,
  modalOverlay,
  onInputBlur,
  popupList,
  px,
  setInputMaxLength,
  softPanel,
  SKIN,
} from './uiskin';
import { avatarTexture } from './skin_art';
import { botCharacterFor } from '../core/meta';
import { viewHeight, viewWidth } from './viewport';
import { applySoundPreference } from '../core/sound';
import { isSoundEnabled, setSoundEnabled } from '../core/audio';

type Host = import('@babylonjs/gui').Container;

// Цветные кольца вокруг аватаров: игрок и бот визуально различаются
// в списках настроек.
const RING_PLAYER = '#5BC46B';
const RING_BOT = '#A98BE8';

export function openGameSetupOverlay(parent: Host, onDone: () => void): void {
  const vw = viewWidth();
  const vh = viewHeight();
  const panelWidth = Math.min(vw - 24, 470);
  const panelHeight = Math.min(vh - 20, 660);
  const contentWidth = Math.max(180, panelWidth - 32);
  const font = fsCapped(15, 1);
  const headFont = fsCapped(20, 1);
  const headH = Math.ceil(headFont * 1.5);
  const closeH = Math.max(46, Math.ceil(fsCapped(16, 1) * 1.35) + 14);

  const { overlay, close } = modalOverlay(parent, 'gameSetupOverlay', { zIndex: 840 });
  const panel = softPanel({
    bg: SKIN.panelDark, border: '#ffffff40', thickness: 2, corner: 16,
    width: panelWidth, height: panelHeight,
  });
  overlay.addControl(panel.root);
  const col = new StackPanel('setupCol');
  col.isVertical = true;
  col.spacing = 8;
  col.width = '100%';
  col.height = '100%';
  col.paddingLeft = px(14);
  col.paddingRight = px(14);
  col.paddingTop = px(10);
  col.paddingBottom = px(10);
  panel.root.addControl(col);

  const popups = new Container('setupPopups');
  popups.width = '100%';
  popups.height = '100%';
  popups.isPointerBlocker = false;
  popups.isHitTestVisible = false;
  overlay.addControl(popups);
  const ctx: DropdownCtx = {
    openFor: (a, items, cur, cb, w) => popupList(popups, a, items, cur, cb, fsCapped(12, 1), w),
  };

  const closeAll = (): void => {
    // Завершаем ввод до уничтожения полей: пустые имена успевают замениться
    // на имя по умолчанию, а набранное — сохраниться.
    endInputSession();
    close();
    onDone();
  };

  col.addControl(mkLabel(t('Настройки партии'), {
    color: SKIN.gold, fontSize: headFont, width: contentWidth, height: headH,
    align: 'left', hAlign: 'left', vAlign: 'center',
  }));

  const scroll = new ScrollViewer('setupScroll');
  scroll.thickness = 0;
  scroll.barSize = 4;
  scroll.width = '100%';
  scroll.height = px(Math.max(120, panelHeight - 20 - headH - closeH - 16));
  col.addControl(scroll);
  enableSmoothScroll(scroll);
  const list = new StackPanel('setupList');
  list.isVertical = true;
  list.spacing = 10;
  list.width = '100%';
  scroll.addControl(list);

  const S = loadSettings();

  // ===== игроки =====
  const countRow = dropdownRow(t('Игроков:'), ctx, {
    height: Math.max(42, Math.ceil(font * 1.4)), fontSize: font, btnWidth: Math.min(120, contentWidth * 0.4),
  });
  const counts: string[] = [];
  for (let n = MIN_PLAYERS; n <= MAX_PLAYERS; n += 1) counts.push(String(n));
  countRow.setOptions(counts, S.player_count - MIN_PLAYERS, (i) => {
    setPlayerCount(Number(counts[i]));
    saveSettings({});
    reopen();
  });
  list.addControl(countRow.root);

  const names = new StackPanel('setupNames');
  names.isVertical = true;
  names.spacing = 8;
  names.width = '100%';
  list.addControl(names);
  const inputH = Math.max(40, Math.ceil(font * 2));
  const roleAvatar = Math.min(34, inputH);
  // Ширина галочки «Бот»: чекбокс + отступ + подпись (оценка как в uiskin).
  const botCheckW = Math.round(inputH * 0.45) + 8
    + Math.round(font * 0.62 * 3) + Math.round(font * 0.5);
  const nameInputW = Math.max(70, contentWidth - roleAvatar - botCheckW - 16);
  for (let i = 0; i < S.player_count; i += 1) {
    const isBotSeat = S.player_is_bot[i] ?? false;
    const row = hrow(8);
    row.width = px(contentWidth);
    row.height = px(inputH);
    row.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    const av = new GuiImage(
      `setupAvatar${i}`,
      avatarTexture(isBotSeat ? botCharacterFor(i, S.bot_level).id : 'guest', isBotSeat ? RING_BOT : RING_PLAYER),
    );
    av.width = px(roleAvatar);
    av.height = px(roleAvatar);
    av.stretch = GuiImage.STRETCH_FILL;
    av.isHitTestVisible = false;
    row.addControl(av);
    const input = new InputText(undefined, S.player_names[i] ?? '');
    input.width = px(nameInputW);
    input.height = px(inputH);
    input.color = SKIN.text;
    input.background = SKIN.deck;
    input.fontSize = font;
    input.fontFamily = 'Arial, sans-serif';
    input.placeholderText = t('Игрок %d', i + 1);
    focusInputOnTap(input);
    setInputMaxLength(input, MAX_NAME_LEN);
    // Пустое имя не оставляем «серым»: подставляем имя по умолчанию
    // на текущем языке прямо в поле, чтобы было видно, кого сохранили.
    onInputBlur(input, () => {
      const typed = input.text.trim();
      const finalName = typed === '' ? t('Игрок %d', i + 1) : typed;
      if (input.text !== finalName) input.text = finalName;
      setPlayerName(i, finalName);
    });
    row.addControl(input);
    const bot = checkboxRow(t('Бот'), isBotSeat, {
      height: inputH,
      fontSize: font,
      onChange: (v: boolean) => {
        setBot(i, v);
        reopen();
      },
    });
    row.addControl(bot.root);
    names.addControl(row);
  }

  const addCheck = (label: string, value: boolean, onChange: (v: boolean) => void): void => {
    const chk = checkboxRow(label, value, {
      height: Math.max(34, Math.ceil(font * 2)),
      fontSize: font,
      onChange,
    });
    chk.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    list.addControl(chk.root);
  };
  addCheck(t('Первый ход: от 30'), S.require_30, (v) => saveSettings({ require_30: v }));
  addCheck(t('Анимация бота'), S.bot_anim, (v) => saveSettings({ bot_anim: v }));
  addCheck(t('Звук'), isSoundEnabled(), (v) => {
    saveSettings({ sound: v });
    setSoundEnabled(v);
    applySoundPreference(v);
  });

  // ===== сложность, текст, карточки, язык: одинаковые ряды =====
  // Кнопки у всех четырёх настроек одного размера, подписи — слева.
  const optH = Math.max(42, Math.ceil(font * 1.4));
  const optBtnW = Math.min(196, Math.max(108, Math.round(contentWidth * 0.55)));
  const optLblW = Math.max(64, contentWidth - optBtnW - 10);
  const optionRow = (label: string, values: string[], current: number, pick: (i: number) => void): void => {
    const dd = dropdownRow(label, ctx, {
      height: optH, fontSize: font, btnWidth: optBtnW, lblWidth: optLblW,
    });
    dd.root.width = px(contentWidth);
    dd.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    dd.setOptions(values, current, pick);
    list.addControl(dd.root);
  };
  optionRow(t('Сложность:'), BOT_LEVEL_NAMES.map((n) => t(n)), S.bot_level, (i) => {
    saveSettings({ bot_level: i });
    reopen();
  });
  optionRow(t('Текст:'), TEXT_SCALE_NAMES.map((n) => t(n)), S.text_scale, (i) => {
    saveSettings({ text_scale: i });
    reopen();
  });
  optionRow(t('Карточки:'), TILE_SIZE_NAMES.map((n) => t(n)), S.tile_step, (i) => {
    saveSettings({ tile_step: i, tile_step_custom: true });
    reopen();
  });
  optionRow(t('Язык'), ['Русский', 'English'], S.lang === 'en' ? 1 : 0, (i) => {
    saveSettings({ lang: i === 1 ? 'en' : 'ru' });
    reopen();
  });

  const done = mkButton(t('Готово'), {
    fontSize: fsCapped(16, 1), height: closeH, width: Math.min(200, contentWidth), theme: BUTTON_STYLE.green,
  });
  done.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
  done.onPointerUpObservable.add(closeAll);
  col.addControl(done);

  // Пересобрать окно после изменения количества игроков/ботов/языка.
  function reopen(): void {
    // Смена настроек пересоздаёт поля — сохраняем имя из активного ввода
    // и корректно закрываем клавиатурную сессию.
    endInputSession();
    close();
    openGameSetupOverlay(parent, onDone);
  }
}
