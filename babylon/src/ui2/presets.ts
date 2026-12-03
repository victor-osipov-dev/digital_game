import { loadSettings, saveSettings, setBot, setPlayerCount } from '../core/settings';

// Готовые составы партии для главного меню. Названия — ключи t():
// переводы лежат в core/lang.ts.
export interface Preset {
  id: string;
  title: string;
  subtitle?: string;
  humans: number;
  bots: number;
}

export const PRESETS: Preset[] = [
  { id: '1v3', title: 'Один против трёх ботов', subtitle: 'Тренируйся и улучшай мастерство', humans: 1, bots: 3 },
  { id: '1v1', title: 'Один против бота', subtitle: 'Сразись с компьютером', humans: 1, bots: 1 },
  { id: '2local', title: 'Двое на одном устройстве', subtitle: 'Играйте вместе на одном устройстве', humans: 2, bots: 0 },
  { id: '4local', title: 'Четверо на одном устройстве', subtitle: 'Весёлая игра для компании', humans: 4, bots: 0 },
];

export function presetActive(p: Preset): boolean {
  const s = loadSettings();
  if (s.player_count !== p.humans + p.bots) return false;
  for (let i = 0; i < s.player_count; i += 1) {
    const shouldBeBot = i >= p.humans;
    if ((s.player_is_bot[i] === true) !== shouldBeBot) return false;
  }
  return true;
}

export function applyPreset(p: Preset): void {
  const total = p.humans + p.bots;
  setPlayerCount(total);
  for (let i = 0; i < total; i += 1) setBot(i, i >= p.humans);
  saveSettings({});
}
