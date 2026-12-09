import { Button, Container, Control, Image as GuiImage, Rectangle, ScrollViewer, StackPanel } from '@babylonjs/gui';
import { appName, t } from '../core/lang';
import { fs, fsCapped, loadSettings } from '../core/settings';
import {
  BUTTON_STYLE,
  enableSmoothScroll,
  estimateWrappedTextHeight,
  fitTextFontSize,
  measureTextWidth,
  mkButton,
  mkLabel,
  SKIN,
  softPanel,
  wrapTextToWidth,
  px,
} from './uiskin';
import { openAchievementsOverlay, openModesOverlay, openRulesOverlay, openShopOverlay, openStatsOverlay } from './overlays';
import { openGameSetupOverlay } from './game_setup';
import { PRESETS, Preset, applyPreset, presetActive } from './presets';
import { platform } from '../platform';
import { play } from '../core/audio';
import {
  CHECKIN_DAYS,
  checkinState,
  claimCheckin,
  coins,
  rankFor,
} from '../core/meta';
import {
  avatarTexture,
  menuBackdropTexture,
  menuIconTexture,
  tileTexture,
} from './skin_art';
import type { MenuIconName } from './skin_art';

import type { MenuHost } from './ports';
import { measureScale, viewHeight, viewWidth } from './viewport';

function px1(n: number): string {
  return `${n}px`;
}

// Цветные кольца вокруг аватаров: игрок и бот визуально различаются.
const RING_PLAYER = '#5BC46B';
const RING_BOT = '#A98BE8';

// Палитра главного меню: тёмная зелень, тёплое золото и сдержанные
// серо-зелёные подписи. Фишки и аватары остаются из общей темы игры.
const MENU = {
  card: '#12251BCC',
  cardBorder: '#FFFFFF1F',
  cardActive: '#252A16CC',
  cardActiveBorder: '#FFD54F',
  text: '#FFFFFF',
  dim: '#A7B8AE',
  gold: '#FFD54F',
  goldSoft: '#FFE7A3',
  green: '#2FA84E',
  greenHover: '#39BE5C',
  greenPress: '#21833C',
  blue: '#1F66C4',
  blueHover: '#2C7BE0',
  bluePress: '#164C96',
  purple: '#6A3FB5',
  nav: '#08140DEB',
  navBorder: '#FFFFFF16',
};

type ModeRowKind = 'solo' | 'duo' | 'quad' | 'daily' | 'custom';

export class MenuScreen {
  private popups!: Container;
  // Поколение анимаций: пересборка экрана должна останавливать старый цикл
  // покачивания фишек, иначе RAF-и копятся после каждого rebuild.
  private animGen = 0;

  constructor(private host: MenuHost) {}

  build(root: Container): void {
    this.animGen += 1;
    const vw = viewWidth();
    const vh = viewHeight();
    const avail = Math.max(220, Math.min(vw - 20, 478));
    // Тонкая полоса прокрутки занимает 4 px вместо 20: освободившееся место
    // отдаём колонке, чтобы элементы не выглядели сдвинутыми влево.
    const colW = Math.max(208, avail - 8);
    const navH = 62;
    const navGap = 8;

    const bg = new GuiImage('bg', menuBackdropTexture(vw, vh));
    bg.width = '100%';
    bg.height = '100%';
    bg.stretch = GuiImage.STRETCH_FILL;
    bg.isHitTestVisible = false;
    bg.isPointerBlocker = false;
    root.addControl(bg);

    const center = new Container('center');
    center.width = '100%';
    center.height = '100%';
    root.addControl(center);

    // Нижняя навигация закреплена: прокручивается только контент над ней.
    this.addBottomNav(root, colW, navH, navGap);

    const scroll = new ScrollViewer('menuScroll');
    scroll.thickness = 0;
    scroll.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    scroll.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    scroll.width = px(avail + 12);
    scroll.height = px1(Math.max(200, vh - navH - navGap * 2));
    // Тонкий скроллбар: толстая полоса по умолчанию занимала заметную часть
    // ширины и оставляла пустую полосу справа.
    scroll.barSize = 4;
    // Горизонтального скролла здесь не должно быть: колонка жёстко
    // ограничена avail, а хвост скроллбара прячем.
    (scroll as unknown as { _horizontalBar: Control })._horizontalBar.isVisible = false;
    (scroll as unknown as { _forceHorizontalBar: boolean })._forceHorizontalBar = false;
    center.addControl(scroll);
    enableSmoothScroll(scroll);

    const col = new StackPanel('menuBox');
    col.isVertical = true;
    col.width = px(colW);
    col.paddingLeft = '0px';
    col.paddingTop = '0px';
    col.paddingBottom = px(10);
    col.spacing = 10;
    scroll.addControl(col);

    // StackPanel не сдвигает детей через paddingTop — добавляем явный
    // верхний отступ, чтобы шапка не прилипала к краю экрана.
    const topSpace = new Control('menuTopSpace');
    topSpace.height = px(10);
    topSpace.isHitTestVisible = false;
    topSpace.isPointerBlocker = false;
    col.addControl(topSpace);

    this.popups = new Container('popups');
    this.popups.width = px(vw);
    this.popups.height = px(vh);
    this.popups.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    this.popups.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    this.popups.isPointerBlocker = false;
    this.popups.isHitTestVisible = false;
    root.addControl(this.popups);

    // pending_room: «вы всё ещё в комнате» с возвратом/отказом
    const pending = this.host.pendingRoom();
    if (pending) this.addPendingBanner(col, colW, pending);
    // Плашка «кто-то играет по сети»: появляется, когда в списке комнат
    // есть хотя бы одна живая комната. Показан ровно один баннер.
    if (!pending && this.host.hasOnlineRooms()) this.addOnlineBanner(col, colW);

    this.addTopBar(col, colW);
    this.addHero(col, colW);
    this.addProfileCard(col, colW);
    this.addCheckinCard(col, colW);
    this.addModeSection(col, colW);

    // Отдельный отступ между блоком настроек состава и кнопкой «Играть»:
    // общий spacing колонки для этого маловат.
    const actionGap = new Container('menuActionGap');
    actionGap.width = '100%';
    actionGap.height = px(4);
    actionGap.isHitTestVisible = false;
    actionGap.isPointerBlocker = false;
    col.addControl(actionGap);

    // ===== главные действия =====
    const startBtn = mkButton(t('Играть'), {
      fontSize: fsCapped(22, 1),
      height: 60,
      corner: 14,
      theme: { bg: MENU.green, hover: MENU.greenHover, press: MENU.greenPress },
      onClick: () => openModesOverlay(this.popups, (mode) => this.host.onStart(mode)),
    });
    startBtn.width = '100%';
    startBtn.textBlock!.fontWeight = 'bold';
    col.addControl(startBtn);

    if (platform.supportsOnline) {
      const onlineLabel = t('Играть с другими');
      const onlineFont = fsCapped(17, 1);
      const onlineBtn = mkButton(onlineLabel, {
        fontSize: onlineFont,
        height: 52,
        corner: 14,
        theme: { bg: MENU.blue, hover: MENU.blueHover, press: MENU.bluePress },
        onClick: () => this.host.onOnline(),
      });
      onlineBtn.width = '100%';
      // Иконка «люди» слева от подписи: компенсируем её ширину, чтобы
      // текст остался по центру кнопки.
      const textW = measureTextWidth(onlineLabel, onlineFont);
      const people = new GuiImage('onlinePeople', menuIconTexture('people', '#FFFFFF', 48));
      people.width = px(22);
      people.height = px(22);
      people.stretch = GuiImage.STRETCH_FILL;
      people.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      people.left = px(-(textW / 2 + 16));
      people.isHitTestVisible = false;
      people.isPointerBlocker = false;
      onlineBtn.addControl(people);
      col.addControl(onlineBtn);
    }
  }

  // ===== верхняя строка: помощь и кошелёк =====
  private addTopBar(col: StackPanel, colW: number): void {
    const top = new Container('menuTop');
    top.width = '100%';
    top.height = px(38);
    col.addControl(top);

    const help = softPanel({ bg: '#FFFFFF10', border: '#FFFFFF24', thickness: 1, corner: 17, width: 34, height: 34 });
    help.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    help.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    help.root.hoverCursor = 'pointer';
    help.root.isPointerBlocker = true;
    const helpText = mkLabel('?', {
      color: '#DCE8DF', fontSize: fsCapped(17, 1), width: 34, height: 34,
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    helpText.fontWeight = 'bold';
    helpText.isHitTestVisible = false;
    help.root.addControl(helpText);
    help.root.onPointerUpObservable.add(() => {
      play('click');
      this.openHelp();
    });
    top.addControl(help.root);

    const coinValue = String(coins());
    const coinFont = fsCapped(15, 1);
    const valueW = Math.max(30, Math.ceil(measureTextWidth(coinValue, coinFont)) + 4);
    const chipW = Math.max(94, 32 + valueW + 34);
    const chip = softPanel({ bg: '#09150EE6', border: '#FFD54F3D', thickness: 1, corner: 19, width: chipW, height: 38 });
    chip.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    chip.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    chip.root.hoverCursor = 'pointer';
    chip.root.isPointerBlocker = true;
    top.addControl(chip.root);

    const coinIcon = new GuiImage('coinIcon', menuIconTexture('coin', '#F4C542', 48));
    coinIcon.width = px(22);
    coinIcon.height = px(22);
    coinIcon.stretch = GuiImage.STRETCH_FILL;
    coinIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    coinIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    coinIcon.left = px(9);
    coinIcon.isHitTestVisible = false;
    chip.root.addControl(coinIcon);

    const coinLab = mkLabel(coinValue, {
      color: '#FFE9B0', fontSize: coinFont, width: valueW, height: 24,
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    coinLab.fontWeight = 'bold';
    coinLab.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    coinLab.left = px(35);
    coinLab.isHitTestVisible = false;
    chip.root.addControl(coinLab);

    const plus = new GuiImage('coinPlus', menuIconTexture('plus', '#3FCE62', 48));
    plus.width = px(23);
    plus.height = px(23);
    plus.stretch = GuiImage.STRETCH_FILL;
    plus.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    plus.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    plus.left = px(-8);
    plus.isHitTestVisible = false;
    chip.root.addControl(plus);

    chip.root.onPointerUpObservable.add(() => {
      play('click');
      this.openShop();
    });
  }

  // ===== шапка: три фишки веером, название и подзаголовок =====
  private addHero(col: StackPanel, colW: number): void {
    const hero = new Container('hero');
    hero.width = px(colW);
    const tileW = Math.max(42, Math.min(58, Math.round(colW * 0.125)));
    const tileH = Math.round(tileW * 1.4);
    // Запас по высоте: наклонённая фишка выходит за свои габариты примерно
    // на tileW·sin(18°)/2 + покачивание. Раньше контейнер был всего на 8 px
    // выше фишки, и нижние углы срезала следующая карточка профиля.
    hero.height = px(tileH + 26);
    const specs: { color: number; value: number; rot: number; x: number }[] = [
      { color: 0, value: 7, rot: -0.18, x: -Math.round(tileW * 1.1) },
      { color: 1, value: 7, rot: 0, x: 0 },
      { color: 3, value: 7, rot: 0.18, x: Math.round(tileW * 1.1) },
    ];
    for (const s of specs) {
      const img = new GuiImage('heroTile', tileTexture({ id: 0, color: s.color, value: s.value, is_joker: false }, false));
      img.width = px(tileW);
      img.height = px(tileH);
      img.stretch = GuiImage.STRETCH_FILL;
      img.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      img.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      img.left = px(s.x);
      img.top = px(0);
      img.rotation = s.rot;
      img.isHitTestVisible = false;
      img.isPointerBlocker = false;
      hero.addControl(img);
    }
    col.addControl(hero);

    // Лёгкое покачивание веера: фишки «дышат» с разными фазами. Амплитуда
    // маленькая, чтобы не мешать читать заголовок и не укачивать.
    const gen = this.animGen;
    const tileImgs = hero.children.filter((c): c is GuiImage => c instanceof GuiImage);
    const baseRot = specs.map((s) => s.rot);
    // Фаза копится по кадрам с ограничением шага: после паузы вкладки
    // performance.now() прыгает вперёд, и синус дёргал фишку в новый угол.
    let phase = 0;
    let last = performance.now();
    const tick = (now: number): void => {
      if (gen !== this.animGen || !hero.parent) return;
      const dt = Math.min(50, Math.max(0, now - last));
      last = now;
      phase += dt / 1000;
      for (let i = 0; i < tileImgs.length; i += 1) {
        const img = tileImgs[i];
        if (!img) continue;
        img.rotation = (baseRot[i] ?? 0) + Math.sin(phase * 1.35 + i * 1.9) * 0.04;
        // Дышим масштабом, а не top: позиции Babylon GUI округляет до целых
        // пикселей (Math.ceil при idealWidth), и покачивание по top шло
        // ступеньками в 1 px — со стороны это выглядело как рывки.
        const breath = 1 + Math.sin(phase * 1.05 + i * 1.3) * 0.01;
        img.scaleX = breath;
        img.scaleY = breath;
      }
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);

    const titleText = appName();
    // Заголовок рисуется жирным и с обводкой: fitFontSize мерил обычное
    // начертание, и при крупном тексте «Антисклероз» обрезался с двух сторон.
    let titleFont = fitTextFontSize(titleText, colW - 20, fs(38), 12, true);
    let titleOutline = Math.max(3, Math.round(titleFont * 0.06));
    titleFont = fitTextFontSize(titleText, colW - 16 - titleOutline * 2, titleFont, 12, true);
    titleOutline = Math.max(3, Math.round(titleFont * 0.06));
    const title = mkLabel(titleText, {
      color: MENU.gold,
      fontSize: titleFont,
      width: '100%',
      height: Math.max(46, Math.ceil(titleFont * 1.2)),
      noWrap: true,
      vAlign: 'center',
    });
    title.fontWeight = 'bold';
    title.outlineColor = 'rgba(54,34,0,0.7)';
    title.outlineWidth = titleOutline;
    col.addControl(title);

    const subtitleText = t('Для тренировки мозга');
    const subtitleFont = fsCapped(14, 1);
    const subtitleW = Math.ceil(measureTextWidth(subtitleText, subtitleFont)) + 2;
    const lineW = Math.max(16, Math.floor((colW - subtitleW - 28) / 2));
    const subRow = new Container('heroSub');
    subRow.width = '100%';
    subRow.height = px(Math.max(22, Math.ceil(subtitleFont * 1.6)));
    col.addControl(subRow);

    const leftLine = new Rectangle('heroLineL');
    leftLine.width = px(lineW);
    leftLine.height = px(1);
    leftLine.thickness = 0;
    leftLine.background = '#FFD54F59';
    leftLine.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    leftLine.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    leftLine.isHitTestVisible = false;
    subRow.addControl(leftLine);

    const rightLine = new Rectangle('heroLineR');
    rightLine.width = px(lineW);
    rightLine.height = px(1);
    rightLine.thickness = 0;
    rightLine.background = '#FFD54F59';
    rightLine.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    rightLine.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    rightLine.isHitTestVisible = false;
    subRow.addControl(rightLine);

    const subtitle = mkLabel(subtitleText, {
      color: '#D9E4DD', fontSize: subtitleFont, width: '100%', height: '100%',
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    subtitle.isHitTestVisible = false;
    subRow.addControl(subtitle);
  }

  // ===== карточка игрока: звание, уровень и прогресс =====
  private addProfileCard(col: StackPanel, colW: number): void {
    const S = loadSettings();
    const rank = rankFor(S.stat_wins);
    const level = rank.index + 1;
    const xpNow = Math.round(rank.progress * 100);
    const xpNeed = 100;
    const pad = 12;
    const avatarS = 48;
    const chevronW = 18;
    const textLeft = pad + avatarS + 12;
    const textW = Math.max(100, colW - textLeft - chevronW - pad - 8);
    const barW = textW;
    const nameFont = fsCapped(18, 1);
    const levelFont = fsCapped(11, 1);
    const nameH = Math.ceil(nameFont * 1.2);
    const levelH = Math.ceil(levelFont * 1.3);
    const barH = 6;
    // Вертикальная раскладка считается от текста, а полоса прогресса
    // получает собственный нижний отступ — раньше она прилипала к краю.
    const nameTop = 10;
    const levelTop = nameTop + nameH + 1;
    const barTop = levelTop + levelH + 4;
    const cardH = Math.max(76, barTop + barH + 13);

    const box = softPanel({
      bg: MENU.card, border: MENU.cardBorder, thickness: 1, corner: 14, height: cardH,
    });
    box.root.width = '100%';
    box.root.hoverCursor = 'pointer';
    box.root.isPointerBlocker = true;
    box.root.onPointerUpObservable.add(() => {
      play('click');
      this.openStats();
    });
    col.addControl(box.root);

    const av = new GuiImage('meAvatar', avatarTexture('guest', RING_PLAYER));
    av.width = px(avatarS);
    av.height = px(avatarS);
    av.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    av.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    av.left = px(pad);
    av.isHitTestVisible = false;
    box.root.addControl(av);

    const nameLab = mkLabel(rank.name, {
      color: MENU.text, fontSize: nameFont, width: textW, height: nameH,
      align: 'left', hAlign: 'left', vAlign: 'top', noWrap: true,
    });
    nameLab.fontWeight = 'bold';
    nameLab.left = px(textLeft);
    nameLab.top = px(nameTop);
    nameLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    nameLab.isHitTestVisible = false;
    box.root.addControl(nameLab);

    const levelLab = mkLabel(t('Уровень %d · %d / %d XP', level, xpNow, xpNeed), {
      color: MENU.dim, fontSize: levelFont, width: textW, height: levelH,
      align: 'left', hAlign: 'left', vAlign: 'top', noWrap: true,
    });
    levelLab.left = px(textLeft);
    levelLab.top = px(levelTop);
    levelLab.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    levelLab.isHitTestVisible = false;
    box.root.addControl(levelLab);

    const barBg = new Rectangle('rankBarBg');
    barBg.width = px(barW);
    barBg.height = px(barH);
    barBg.cornerRadius = 3;
    barBg.thickness = 0;
    barBg.background = '#FFFFFF24';
    barBg.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    barBg.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    barBg.left = px(textLeft);
    barBg.top = px(barTop);
    barBg.isHitTestVisible = false;
    box.root.addControl(barBg);

    const barFill = new Rectangle('rankBarFill');
    barFill.width = px(Math.max(3, Math.round(barW * rank.progress)));
    barFill.height = px(barH);
    barFill.cornerRadius = 3;
    barFill.thickness = 0;
    barFill.background = rank.isMax ? '#9BE7A5' : MENU.gold;
    barFill.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    barFill.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    barFill.left = px(textLeft);
    barFill.top = px(barTop);
    barFill.isHitTestVisible = false;
    box.root.addControl(barFill);

    const chevron = mkLabel('›', {
      color: '#CBD8D0', fontSize: fsCapped(28, 1), width: chevronW, height: cardH,
      align: 'center', hAlign: 'right', vAlign: 'center', noWrap: true,
    });
    chevron.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    chevron.left = px(-pad + 2);
    chevron.isHitTestVisible = false;
    box.root.addControl(chevron);
  }

  // ===== ежедневный вход: 7 дней, бонус и анимация монет =====
  private addCheckinCard(col: StackPanel, colW: number): void {
    const state = checkinState();
    const pad = 12;
    const innerW = Math.max(160, colW - pad * 2);
    const smallFont = fsCapped(10, 1);
    const chipFont = fsCapped(10, 1);
    const chipText = t('День %d из %d', state.todayDay, CHECKIN_DAYS);
    // Плашка дня тоже жирная: меряем тем же начертанием, иначе край буквы
    // прижимается к рамке и обрезается.
    const chipW = Math.max(58, Math.ceil(measureTextWidth(chipText, chipFont, true)) + 18);
    const chipH = 24;
    const titleText = t('Ежедневный вход');
    const titleMaxW = Math.max(90, innerW - 42 - chipW - 10);
    // Заголовок рисуется жирным: подбираем кегль по жирной ширине и оставляем
    // пару пикселей запаса, чтобы буквы не липли к краям плашки.
    const titleFont = fitTextFontSize(titleText, Math.max(60, titleMaxW - 4), fsCapped(16, 1), 11, true);
    const titleH = Math.ceil(titleFont * 1.4);
    const headerH = Math.max(36, titleH + 4);
    // Бонус справа: ширина зависит от числа (+20, +100), иначе сумма
    // обрезается по бокам. Дни ужимаются под фактическую ширину бонуса.
    const bonusText = `+${state.bonus}`;
    const bonusFont = fsCapped(15, 1);
    const bonusTextW = Math.ceil(measureTextWidth(bonusText, bonusFont, true));
    const bonusW = 24 + Math.max(18, bonusTextW + 6);
    const circleS = Math.max(
      22,
      Math.min(32, Math.floor((innerW - bonusW - 8 - (CHECKIN_DAYS - 1) * 4) / CHECKIN_DAYS)),
    );
    const stripH = circleS;
    const btnH = 44;
    const hintH = Math.ceil(smallFont * 1.6);
    const actionH = state.available ? btnH : hintH;
    const cardH = pad + headerH + 9 + stripH + 10 + actionH + pad;

    const card = softPanel({
      bg: '#171B0FDD',
      border: MENU.gold,
      thickness: 2,
      corner: 15,
      height: cardH,
    });
    card.root.width = '100%';
    col.addControl(card.root);

    const gift = new GuiImage('checkinGift', menuIconTexture('gift', '#F4C542', 48));
    gift.width = px(30);
    gift.height = px(30);
    gift.stretch = GuiImage.STRETCH_FILL;
    gift.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    gift.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    gift.left = px(pad);
    gift.top = px(pad + 1);
    gift.isHitTestVisible = false;
    card.root.addControl(gift);

    const title = mkLabel(titleText, {
      color: MENU.goldSoft,
      fontSize: titleFont, width: titleMaxW, height: titleH,
      align: 'left', hAlign: 'left', vAlign: 'top', noWrap: true,
    });
    title.fontWeight = 'bold';
    title.left = px(pad + 40);
    title.top = px(pad + Math.max(0, Math.round((headerH - titleH) / 2)));
    title.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    title.isHitTestVisible = false;
    card.root.addControl(title);

    const chip = softPanel({ bg: MENU.green, corner: chipH / 2, width: chipW, height: chipH });
    chip.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    chip.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    chip.root.left = px(-pad);
    chip.root.top = px(pad + Math.max(0, Math.round((headerH - chipH) / 2)));
    chip.root.isHitTestVisible = false;
    chip.root.isPointerBlocker = false;
    const chipLab = mkLabel(chipText, {
      color: '#FFFFFF', fontSize: chipFont, width: chipW, height: chipH,
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    chipLab.fontWeight = 'bold';
    chipLab.isHitTestVisible = false;
    chip.root.addControl(chipLab);
    card.root.addControl(chip.root);

    const stripTop = pad + headerH + 9;
    const stripW = CHECKIN_DAYS * circleS + (CHECKIN_DAYS - 1) * 4;
    const strip = new StackPanel('checkinStrip');
    strip.isVertical = false;
    strip.spacing = 4;
    strip.width = px(stripW);
    strip.height = px(stripH);
    strip.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    strip.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    strip.left = px(pad);
    strip.top = px(stripTop);
    card.root.addControl(strip);
    for (let day = 1; day <= CHECKIN_DAYS; day += 1) {
      const done = day <= state.completed;
      const today = state.available && day === state.todayDay;
      const circle = new Rectangle(`checkinDay${day}`);
      circle.width = px(circleS);
      circle.height = px(circleS);
      circle.cornerRadius = circleS / 2;
      circle.thickness = today ? 2 : 1;
      circle.color = today ? MENU.gold : done ? '#00000000' : '#FFFFFF26';
      circle.background = done ? '#F4C542' : today ? '#FFD54F1F' : '#FFFFFF0D';
      circle.isHitTestVisible = false;
      const num = mkLabel(done ? '✓' : String(day), {
        fontSize: Math.max(9, Math.round(circleS * 0.45)),
        color: done ? '#3B2B00' : today ? MENU.gold : '#FFFFFF80',
        width: px(circleS), height: px(circleS), align: 'center', hAlign: 'center', vAlign: 'center',
      });
      num.fontWeight = done ? 'bold' : 'normal';
      num.isHitTestVisible = false;
      circle.addControl(num);
      strip.addControl(circle);
      if (today) this.pulseToday(circle);
    }

    // Справа от дней — сегодняшний бонус.
    const bonus = new Container('checkinBonus');
    bonus.width = px(bonusW);
    bonus.height = px(stripH);
    bonus.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    bonus.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    bonus.left = px(-pad);
    bonus.top = px(stripTop);
    bonus.isHitTestVisible = false;
    bonus.isPointerBlocker = false;
    card.root.addControl(bonus);
    const bonusIcon = new GuiImage('checkinCoin', menuIconTexture('coin', '#F4C542', 48));
    bonusIcon.width = px(20);
    bonusIcon.height = px(20);
    bonusIcon.stretch = GuiImage.STRETCH_FILL;
    bonusIcon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    bonusIcon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    bonusIcon.left = px(-1);
    bonusIcon.isHitTestVisible = false;
    bonus.addControl(bonusIcon);
    const bonusLab = mkLabel(bonusText, {
      color: MENU.goldSoft, fontSize: bonusFont, width: px(bonusW - 24), height: px(stripH),
      align: 'right', hAlign: 'left', vAlign: 'center', noWrap: true,
    });
    bonusLab.fontWeight = 'bold';
    bonusLab.isHitTestVisible = false;
    bonus.addControl(bonusLab);

    const actionTop = stripTop + stripH + 10;
    if (state.available) {
      const claimBtn = mkButton(t('Получить +%d ●', state.bonus), {
        height: btnH,
        width: innerW,
        fontSize: fsCapped(16, 1),
        corner: 12,
        theme: {
          bg: '#2E9E43', hover: '#3AB553', press: '#227A34',
          border: '#FFD54F',
        },
        onClick: () => {
          const res = claimCheckin();
          if (!res) return;
          const r = claimBtn._currentMeasure;
          const s = measureScale();
          this.animateCoins((r.left + r.width / 2) / s, (r.top + r.height / 2) / s, res.coins);
          claimBtn.metadata = { stopPulse: true };
          this.pressButton(claimBtn);
          claimBtn.isEnabled = false;
          if (claimBtn.textBlock) claimBtn.textBlock.text = t('Получено!');
          // Пересобираем меню после анимации, но только если игрок ещё в нём.
          window.setTimeout(() => {
            if (this.popups.parent) this.host.rebuild();
          }, 1200);
        },
      });
      claimBtn.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      claimBtn.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      claimBtn.top = px(actionTop);
      claimBtn.textBlock!.fontWeight = 'bold';
      card.root.addControl(claimBtn);
      this.pulseButton(claimBtn);
    } else {
      const hint = mkLabel(t('Серия: %d дн. · заходите завтра', Math.max(1, state.streak)), {
        color: '#FFFFFF80',
        fontSize: smallFont, width: innerW, height: hintH,
        align: 'left', hAlign: 'left', vAlign: 'top', noWrap: true,
      });
      hint.left = px(pad);
      hint.top = px(actionTop);
      hint.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      hint.isHitTestVisible = false;
      card.root.addControl(hint);
    }
  }

  // ===== «Настройки партии»: пресеты состава и свой вариант =====
  private addModeSection(col: StackPanel, colW: number): void {
    this.addSectionTitle(col, t('Настройки партии'), colW);

    const list = new StackPanel('modeList');
    list.isVertical = true;
    list.spacing = 8;
    list.width = '100%';
    col.addControl(list);

    const cards: Array<{ preset: Preset; fill: Rectangle; check: GuiImage }> = [];
    const paint = (): void => {
      for (const item of cards) {
        const active = presetActive(item.preset);
        item.fill.color = active ? MENU.cardActiveBorder : MENU.cardBorder;
        item.fill.thickness = active ? 2 : 1;
        item.fill.background = active ? MENU.cardActive : MENU.card;
        item.check.isVisible = active;
      }
    };

    for (const preset of PRESETS) {
      const row = this.addPresetRow(list, colW, preset, () => {
        applyPreset(preset);
        paint();
      });
      cards.push({ preset, fill: row.fill, check: row.check });
    }

    // Свой состав: открывает полные настройки партии.
    this.addModeRow(list, colW, {
      kind: 'custom',
      title: t('Свой вариант'),
      subtitle: t('Настройте игру по своему вкусу'),
      onClick: () => openGameSetupOverlay(this.popups, () => this.host.rebuild()),
    });

    paint();
  }

  // Строка готового состава: каждый человек и бот нарисован отдельно,
  // группы разделены вертикальной линией — как в прежнем меню.
  private addPresetRow(
    list: StackPanel,
    colW: number,
    preset: Preset,
    onClick: () => void,
  ): { fill: Rectangle; check: GuiImage } {
    const humans = preset.humans;
    const bots = preset.bots;
    const total = humans + bots;
    const bothRoles = humans > 0 && bots > 0;
    const gap = 4;
    const dividerW = bothRoles ? 3 : 0;
    const count = total + (bothRoles ? 1 : 0);
    const groupWidth = (avatar: number): number => avatar * total + dividerW + gap * Math.max(0, count - 1);
    let avatar = Math.min(36, Math.max(32, Math.round(fsCapped(16, 1) * 1.65)));
    const maxGroupW = Math.floor(colW * 0.45);
    while (avatar > 26 && groupWidth(avatar) > maxGroupW) avatar -= 2;
    const chipsW = groupWidth(avatar);

    const pad = 12;
    const checkW = 34;
    const textLeft = pad + chipsW + 11;
    const textW = Math.max(80, colW - textLeft - checkW - pad);
    const titleFont = fsCapped(15, 1);
    const titleH = Math.max(
      Math.ceil(titleFont * 1.35),
      Math.ceil(estimateWrappedTextHeight(t(preset.title), textW - 8, titleFont)),
    );
    const rowH = Math.max(80, titleH + 28);

    const row = softPanel({
      bg: MENU.card, border: MENU.cardBorder, thickness: 1, corner: 14, height: rowH,
    });
    row.root.width = '100%';
    row.root.hoverCursor = 'pointer';
    row.root.isPointerBlocker = true;
    row.root.onPointerUpObservable.add(() => {
      play('click');
      onClick();
    });
    list.addControl(row.root);

    const chips = new StackPanel('presetChips');
    chips.isVertical = false;
    chips.spacing = gap;
    chips.width = px(chipsW);
    chips.height = px(avatar);
    chips.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    chips.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    chips.left = px(pad);
    row.root.addControl(chips);

    const addChip = (id: string, ring: string): void => {
      const img = new GuiImage('presetChip', avatarTexture(id, ring));
      img.width = px(avatar);
      img.height = px(avatar);
      img.stretch = GuiImage.STRETCH_FILL;
      img.isHitTestVisible = false;
      img.isPointerBlocker = false;
      chips.addControl(img);
    };
    for (let i = 0; i < humans; i += 1) addChip('guest', RING_PLAYER);
    if (bothRoles) {
      const divider = new Rectangle('presetDivider');
      divider.width = px(dividerW);
      divider.height = px(Math.round(avatar * 0.92));
      divider.cornerRadius = 2;
      divider.thickness = 0;
      divider.background = '#FFFFFF99';
      divider.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      divider.isHitTestVisible = false;
      chips.addControl(divider);
    }
    for (let i = 0; i < bots; i += 1) addChip('robot', RING_BOT);

    const title = mkLabel(t(preset.title), {
      color: MENU.text, fontSize: titleFont, width: textW, height: titleH,
      align: 'left', hAlign: 'left', vAlign: 'center', noWrap: false,
    });
    title.fontWeight = 'bold';
    title.left = px(textLeft);
    title.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    title.isHitTestVisible = false;
    row.root.addControl(title);

    const check = new GuiImage('modeCheck', menuIconTexture('check', MENU.gold, 64));
    check.width = px(29);
    check.height = px(29);
    check.stretch = GuiImage.STRETCH_FILL;
    check.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    check.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    check.left = px(-pad);
    check.isVisible = presetActive(preset);
    check.isHitTestVisible = false;
    check.isPointerBlocker = false;
    row.root.addControl(check);

    return { fill: row.fill, check };
  }

  private addSectionTitle(col: StackPanel, text: string, colW: number): void {
    const font = fsCapped(14, 1);
    const textW = Math.ceil(measureTextWidth(text, font)) + 2;
    const lineW = Math.max(14, Math.floor((colW - textW - 28) / 2));
    const rowH = Math.max(26, Math.ceil(font * 1.8));
    const row = new Container('sectionTitle');
    row.width = '100%';
    row.height = px(rowH);
    col.addControl(row);

    const leftLine = new Rectangle('sectionLineL');
    leftLine.width = px(lineW);
    leftLine.height = px(1);
    leftLine.thickness = 0;
    leftLine.background = '#DCE8DF4D';
    leftLine.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    leftLine.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    leftLine.isHitTestVisible = false;
    row.addControl(leftLine);

    const rightLine = new Rectangle('sectionLineR');
    rightLine.width = px(lineW);
    rightLine.height = px(1);
    rightLine.thickness = 0;
    rightLine.background = '#DCE8DF4D';
    rightLine.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    rightLine.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    rightLine.isHitTestVisible = false;
    row.addControl(rightLine);

    const lab = mkLabel(text, {
      color: '#EDF4EF', fontSize: font, width: '100%', height: '100%',
      align: 'center', hAlign: 'center', vAlign: 'center', noWrap: true,
    });
    lab.fontWeight = 'bold';
    lab.isHitTestVisible = false;
    row.addControl(lab);
  }

  private addModeRow(
    list: StackPanel,
    colW: number,
    opts: {
      kind: ModeRowKind;
      title: string;
      subtitle: string;
      active?: boolean;
      onClick: () => void;
    },
  ): { fill: Rectangle; check: GuiImage; root: Container } {
    const active = opts.active === true;
    const pad = 12;
    const avatarW = opts.kind === 'quad' || opts.kind === 'duo' ? 54 : 48;
    const checkW = 34;
    const textLeft = pad + avatarW + 11;
    const textW = Math.max(90, colW - textLeft - checkW - pad);
    const titleFont = fitTextFontSize(opts.title, Math.max(40, Math.floor(textW / 1.1)), fsCapped(16, 1), 13);
    const subFont = fsCapped(11, 1);
    // Заголовок подбираем так, чтобы он гарантированно влез в одну строку:
    // Arial Bold шире обычного примерно на 7 %, поэтому ширину уменьшаем
    // с запасом. Иначе вторая строка вылезала поверх подписи.
    const titleH = Math.ceil(titleFont * 1.35);
    const subH = opts.subtitle
      ? Math.max(Math.ceil(subFont * 1.4), Math.ceil(estimateWrappedTextHeight(opts.subtitle, textW, subFont)))
      : 0;
    const contentH = titleH + (subH > 0 ? 2 + subH : 0);
    const rowH = Math.max(72, contentH + 22);
    const top0 = Math.max(8, Math.round((rowH - contentH) / 2));

    const row = softPanel({
      bg: active ? MENU.cardActive : MENU.card,
      border: active ? MENU.cardActiveBorder : MENU.cardBorder,
      thickness: active ? 2 : 1,
      corner: 14,
      height: rowH,
    });
    row.root.width = '100%';
    row.root.hoverCursor = 'pointer';
    row.root.isPointerBlocker = true;
    row.root.onPointerUpObservable.add(() => {
      play('click');
      opts.onClick();
    });
    list.addControl(row.root);

    this.addModeAvatar(row.root, opts.kind, pad, avatarW);

    const title = mkLabel(opts.title, {
      color: MENU.text, fontSize: titleFont, width: textW, height: titleH,
      align: 'left', hAlign: 'left', vAlign: 'top', noWrap: true,
    });
    title.fontWeight = 'bold';
    title.left = px(textLeft);
    title.top = px(top0);
    title.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    title.isHitTestVisible = false;
    row.root.addControl(title);

    if (opts.subtitle) {
      const sub = mkLabel(opts.subtitle, {
        color: MENU.dim, fontSize: subFont, width: textW, height: subH,
        align: 'left', hAlign: 'left', vAlign: 'top', noWrap: false,
      });
      sub.left = px(textLeft);
      sub.top = px(top0 + titleH + 2);
      sub.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      sub.isHitTestVisible = false;
      row.root.addControl(sub);
    }

    const check = new GuiImage('modeCheck', menuIconTexture('check', MENU.gold, 64));
    check.width = px(29);
    check.height = px(29);
    check.stretch = GuiImage.STRETCH_FILL;
    check.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_RIGHT;
    check.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    check.left = px(-pad);
    check.isVisible = active;
    check.isHitTestVisible = false;
    check.isPointerBlocker = false;
    row.root.addControl(check);

    return { fill: row.fill, check, root: row.root };
  }

  private addModeAvatar(row: Container, kind: ModeRowKind, left: number, boxW: number): void {
    const wrap = new Container('modeAvatar');
    wrap.width = px(boxW);
    wrap.height = px(boxW);
    wrap.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    wrap.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    wrap.left = px(left);
    wrap.isHitTestVisible = false;
    wrap.isPointerBlocker = false;
    row.addControl(wrap);

    const avatar = (id: string, ring: string, size: number, x: number, y: number): void => {
      const img = new GuiImage('modeAvatarImg', avatarTexture(id, ring));
      img.width = px(size);
      img.height = px(size);
      img.stretch = GuiImage.STRETCH_FILL;
      img.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      img.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      img.left = px(x);
      img.top = px(y);
      img.isHitTestVisible = false;
      img.isPointerBlocker = false;
      wrap.addControl(img);
    };

    if (kind === 'solo') {
      avatar('guest', RING_PLAYER, 46, 0, 0);
    } else if (kind === 'duo') {
      avatar('guest', RING_PLAYER, 36, -10, 0);
      avatar('guest', RING_PLAYER, 36, 10, 0);
    } else if (kind === 'quad') {
      avatar('guest', RING_PLAYER, 27, -12, -12);
      avatar('guest', RING_PLAYER, 27, 12, -12);
      avatar('guest', RING_PLAYER, 27, -12, 12);
      avatar('guest', RING_PLAYER, 27, 12, 12);
    } else if (kind === 'daily') {
      const ring = new Rectangle('dailyIconBg');
      ring.width = px(46);
      ring.height = px(46);
      ring.cornerRadius = 23;
      ring.thickness = 0;
      ring.background = '#3A2A08';
      ring.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      ring.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      ring.isHitTestVisible = false;
      wrap.addControl(ring);
      const icon = new GuiImage('dailyGift', menuIconTexture('gift', '#F4C542', 48));
      icon.width = px(26);
      icon.height = px(26);
      icon.stretch = GuiImage.STRETCH_FILL;
      icon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      icon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      icon.isHitTestVisible = false;
      wrap.addControl(icon);
    } else {
      const ring = new Rectangle('customIconBg');
      ring.width = px(46);
      ring.height = px(46);
      ring.cornerRadius = 23;
      ring.thickness = 0;
      ring.background = MENU.purple;
      ring.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      ring.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      ring.isHitTestVisible = false;
      wrap.addControl(ring);
      const icon = new GuiImage('customShuffle', menuIconTexture('shuffle', '#FFFFFF', 48));
      icon.width = px(25);
      icon.height = px(25);
      icon.stretch = GuiImage.STRETCH_FILL;
      icon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      icon.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
      icon.isHitTestVisible = false;
      wrap.addControl(icon);
    }
  }

  // ===== закреплённая нижняя навигация =====
  private addBottomNav(root: Container, colW: number, navH: number, gap: number): void {
    const bar = softPanel({
      bg: MENU.nav,
      border: MENU.navBorder,
      thickness: 1,
      corner: 18,
      width: colW,
      height: navH,
    });
    bar.root.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    bar.root.verticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
    bar.root.top = px(-gap);
    bar.root.isPointerBlocker = true;
    root.addControl(bar.root);

    const items: Array<{ icon: MenuIconName; color: string; label: string; onClick: () => void }> = [
      {
        icon: 'trophy', color: MENU.gold, label: t('Задания'),
        onClick: () => {
          play('click');
          this.openAchievements();
        },
      },
      {
        icon: 'cart', color: '#E4EEE8', label: t('Магазин'),
        onClick: () => {
          play('click');
          this.openShop();
        },
      },
      {
        icon: 'stats', color: '#C7D6CC', label: t('Статистика'),
        onClick: () => {
          play('click');
          this.openStats();
        },
      },
      {
        icon: 'gear', color: '#C7D6CC', label: t('Настройки'),
        onClick: () => {
          play('click');
          openGameSetupOverlay(this.popups, () => this.host.rebuild());
        },
      },
    ];

    const innerW = colW - 8;
    const sepW = 1;
    const itemW = Math.floor((innerW - sepW * (items.length - 1)) / items.length);
    const row = new StackPanel('navRow');
    row.isVertical = false;
    row.spacing = 0;
    row.width = px(innerW);
    row.height = '100%';
    row.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    row.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
    bar.root.addControl(row);

    const navFont = fsCapped(10, 1);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const cell = new Container(`navCell${i}`);
      cell.width = px(itemW);
      cell.height = '100%';
      cell.isPointerBlocker = true;
      cell.hoverCursor = 'pointer';

      const hit = new Rectangle(`navHit${i}`);
      hit.width = '100%';
      hit.height = '100%';
      hit.thickness = 0;
      hit.background = '#FFFFFF01';
      hit.isHitTestVisible = true;
      hit.hoverCursor = 'pointer';
      hit.onPointerUpObservable.add(item.onClick);
      cell.addControl(hit);

      const icon = new GuiImage(`navIcon${i}`, menuIconTexture(item.icon, item.color, 48));
      icon.width = px(23);
      icon.height = px(23);
      icon.stretch = GuiImage.STRETCH_FILL;
      icon.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      icon.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      icon.top = px(10);
      icon.isHitTestVisible = false;
      icon.isPointerBlocker = false;
      cell.addControl(icon);

      const lab = mkLabel(item.label, {
        color: '#E7F0EA', fontSize: navFont, width: '100%', height: px(16),
        align: 'center', hAlign: 'center', vAlign: 'top', noWrap: true,
      });
      lab.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
      lab.verticalAlignment = Control.VERTICAL_ALIGNMENT_BOTTOM;
      lab.top = px(-8);
      lab.isHitTestVisible = false;
      cell.addControl(lab);

      row.addControl(cell);
      if (i < items.length - 1) {
        const sep = new Rectangle(`navSep${i}`);
        sep.width = px(sepW);
        sep.height = px(30);
        sep.thickness = 0;
        sep.background = '#FFFFFF1C';
        sep.verticalAlignment = Control.VERTICAL_ALIGNMENT_CENTER;
        sep.isHitTestVisible = false;
        row.addControl(sep);
      }
    }
  }

  // Кнопка «дышит», пока бонус не забрали: хочется нажать.
  private pulseButton(btn: Button): void {
    const start = performance.now();
    const tick = (now: number): void => {
      if (!btn.parent) return;
      const stop = (btn.metadata as { stopPulse?: boolean } | null)?.stopPulse === true;
      if (!btn.isEnabled || stop) {
        btn.scaleX = 1;
        btn.scaleY = 1;
        return;
      }
      const k = (now - start) / 1000;
      const s = 1 + 0.018 * Math.sin(k * 4.2);
      btn.scaleX = s;
      btn.scaleY = s;
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  // Отклик на нажатие: короткое «вдавливание» кнопки.
  private pressButton(btn: Button): void {
    const start = performance.now();
    const tick = (now: number): void => {
      if (!btn.parent) return;
      const k = Math.min(1, (now - start) / 190);
      const s = 1 - 0.09 * Math.sin(k * Math.PI);
      btn.scaleX = s;
      btn.scaleY = s;
      if (k < 1) window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  // Мягкое «дыхание» сегодняшнего дня: рамка чуть светлеет и гаснет.
  private pulseToday(circle: Rectangle): void {
    let frame = 0;
    const tick = (): void => {
      if (!circle.parent) return;
      frame += 1;
      const k = (Math.sin(frame / 14) + 1) / 2;
      circle.alpha = 0.65 + 0.35 * k;
      if (frame < 240) window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }

  // Монеты разлетаются вверх от карточки — короткая награда за вход.
  private animateCoins(x: number, y: number, amount: number): void {
    const host = this.popups;
    const parts = 8;
    for (let i = 0; i < parts; i += 1) {
      const label = mkLabel(`+${Math.max(1, Math.round(amount / parts))}`, {
        color: '#FFD54F', fontSize: fsCapped(14, 1), width: 60, height: 20,
        align: 'center', hAlign: 'left', vAlign: 'top', noWrap: true,
      });
      label.left = px(x - 30 + (Math.random() * 80 - 40));
      label.top = px(y);
      label.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
      label.zIndex = 900;
      label.isHitTestVisible = false;
      label.isPointerBlocker = false;
      host.addControl(label);
      const start = performance.now() + i * 45;
      const drift = (Math.random() * 50 - 25);
      const tick = (now: number): void => {
        const k = Math.min(1, Math.max(0, (now - start) / 800));
        label.top = px(y - 70 * k);
        label.left = px(x - 30 + drift * k);
        label.alpha = 1 - k;
        if (k < 1) window.requestAnimationFrame(tick);
        else host.removeControl(label);
      };
      window.requestAnimationFrame(tick);
    }
    const total = mkLabel(`+${amount} ●`, {
      color: '#FFE9B0', fontSize: fsCapped(20, 1), width: 140, height: 30,
      align: 'center', hAlign: 'left', vAlign: 'top', noWrap: true,
    });
    total.left = px(x - 70);
    total.top = px(y - 10);
    total.verticalAlignment = Control.VERTICAL_ALIGNMENT_TOP;
    total.zIndex = 901;
    total.isHitTestVisible = false;
    total.isPointerBlocker = false;
    host.addControl(total);
    const start = performance.now();
    const tick = (now: number): void => {
      const k = Math.min(1, (now - start) / 900);
      total.top = px(y - 10 - 60 * k);
      total.alpha = 1 - k;
      if (k < 1) window.requestAnimationFrame(tick);
      else host.removeControl(total);
    };
    window.requestAnimationFrame(tick);
  }

  private addPendingBanner(col: StackPanel, colW: number, pending: NonNullable<ReturnType<MenuHost['pendingRoom']>>): void {
    const message = pending.state === 'playing'
      ? t('Вы всё ещё в партии «%s»', pending.name || pending.code)
      : t('Вы всё ещё в комнате «%s»', pending.name || pending.code);
    const pad = 12;
    const innerW = Math.max(120, colW - 2 * pad);
    const labelFont = fs(14);
    const wrappedMessage = wrapTextToWidth(message, innerW, labelFont);
    const labelH = estimateWrappedTextHeight(wrappedMessage, innerW, labelFont) + 4;
    const buttonFont = fs(14);
    const buttonH = Math.max(40, Math.ceil(buttonFont * 1.7));
    const backText = t('Вернуться');
    const dropText = t('Покинуть');
    const backNeed = Math.ceil(measureTextWidth(backText, buttonFont)) + 28;
    const dropNeed = Math.ceil(measureTextWidth(dropText, buttonFont)) + 28;
    const stackButtons = backNeed + dropNeed + 8 > innerW;
    const actionH = stackButtons ? buttonH * 2 + 8 : buttonH;
    const box = softPanel({ bg: '#FFD54F14', border: SKIN.gold, thickness: 2, corner: 10 });
    box.root.width = '100%';
    box.root.height = px(pad + labelH + 6 + actionH + pad);
    const bcol = new StackPanel('pendingCol');
    bcol.isVertical = true;
    bcol.spacing = 6;
    bcol.width = px(innerW);
    bcol.horizontalAlignment = Control.HORIZONTAL_ALIGNMENT_CENTER;
    bcol.paddingLeft = '0px';
    bcol.paddingRight = '0px';
    box.root.addControl(bcol);
    const pendingLabel = mkLabel(wrappedMessage, {
      fontSize: labelFont,
      color: SKIN.noteGold,
      width: innerW,
      height: labelH,
      noWrap: false,
      align: 'left',
      vAlign: 'top',
    });
    pendingLabel.textHorizontalAlignment = Control.HORIZONTAL_ALIGNMENT_LEFT;
    bcol.addControl(pendingLabel);
    const actions = new StackPanel('pendingActions');
    actions.isVertical = stackButtons;
    actions.spacing = 8;
    actions.width = px(innerW);
    actions.height = px(actionH);
    bcol.addControl(actions);
    const buttonW = stackButtons ? innerW : Math.floor((innerW - 8) / 2);
    const backBtn = mkButton(backText, { height: buttonH, width: buttonW, fontSize: buttonFont, theme: BUTTON_STYLE.green });
    backBtn.onPointerUpObservable.clear();
    backBtn.onPointerUpObservable.add(() => this.host.onReturnToRoom());
    const dropBtn = mkButton(dropText, { height: buttonH, width: buttonW, fontSize: buttonFont, theme: BUTTON_STYLE.deck });
    dropBtn.onPointerUpObservable.clear();
    dropBtn.onPointerUpObservable.add(() => this.host.onDropRoom());
    actions.addControl(backBtn);
    actions.addControl(dropBtn);
    col.addControl(box.root);
  }

  private addOnlineBanner(col: StackPanel, colW: number): void {
    const onlineText = t('Кто-то играет по сети');
    const onlineFont = fs(15);
    const pad = 10;
    const labelH = Math.max(34, Math.ceil(onlineFont * 1.8));
    const onlinePanel = softPanel({
      bg: '#7CFFB2', bgAlpha: 0.08, border: '#7CFFB2',
      thickness: 2, corner: 10, width: colW, height: pad * 2 + labelH,
    });
    onlinePanel.root.addControl(mkLabel(onlineText, {
      color: '#A8FFC8',
      fontSize: onlineFont,
      width: colW - pad * 2,
      height: labelH,
      align: 'center',
      hAlign: 'center',
      vAlign: 'center',
    }));
    col.addControl(onlinePanel.root);
  }

  private openHelp(): void {
    openRulesOverlay(this.popups, () => {});
  }

  private openStats(): void {
    openStatsOverlay(this.popups, platform.supportsOnline
      ? { loadOnline: () => this.host.onlineStats() }
      : {});
  }

  private openShop(): void {
    openShopOverlay(this.popups, () => this.host.rebuild());
  }

  private openAchievements(): void {
    openAchievementsOverlay(this.popups);
  }
}

export type { MenuHost } from './ports';
