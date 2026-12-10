import playgamaBridge from '@playgama/bridge/vite';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// GamePush: projectId и publicToken из панели проекта. Это публичные
// идентификаторы, они всё равно видны в HTML. Можно переопределить
// переменными окружения GP_PROJECT_ID / GP_PUBLIC_TOKEN.
const GP_PROJECT_ID = process.env.GP_PROJECT_ID || '33206';
const GP_PUBLIC_TOKEN = process.env.GP_PUBLIC_TOKEN || 'tQnsjN2tXtslvcQnmZamPkLYjPHDKsnL';

// Сниппет GamePush ставится перед </body>. Сначала синхронный маркер (чтобы
// площадка опознавалась до загрузки SDK), затем загрузчик game-score.js.
function gamePushSnippet(): string {
  const query = `?projectId=${encodeURIComponent(GP_PROJECT_ID)}`
    + `&publicToken=${encodeURIComponent(GP_PUBLIC_TOKEN)}`
    + '&callback=onGPInit';
  return `<script>
    window.__dgGP = null;
    window.__dgGamePush = true;
    window.onGPInit = function (gp) {
      window.__dgGP = gp;
      window.gp = gp;
    };
    ((s,c,o,r,e)=>{var f=0,p=0,t={},a=r.map(()=>new AbortController),l=u=>{t[u]=1;var d=c.createElement(o);d.async=1;d.src=u+e;d.onerror=()=>{d.remove();n()};var g=c.getElementsByTagName(o)[0];g.parentNode.insertBefore(d,g)},n=()=>{var u=r.find(u=>!t[u]);u&&l(u)},j=u=>{if(f)return;f=1;a.forEach(x=>x.abort());u?l(u):n()},q=()=>{++p>=r.length&&j()};r.forEach((u,i)=>s.fetch(u,{method:"HEAD",signal:a[i].signal}).then(x=>x.ok?j(u):q()).catch(q));s.setTimeout(j,5000)})(window,document,"script",atob("aHR0cHM6Ly9ncy5lcG9uZXNoLmNvbS9zZGsvZ2FtZS1zY29yZS5qcyxodHRwczovL3MzLmdhbWVwdXNoLmNvbS9maWxlcy9ncy9zZGsvZ2FtZS1zY29yZS5qcyxodHRwczovL3MzLWV1LmdhbWVwdXNoLmNvbS9zZGsvZ2FtZS1zY29yZS5qcyxodHRwczovL2dhbWVwdXNoLmNvbS9zZGsvZ2FtZS1zY29yZS5qcw==").split(","),"${query}");
  </script>`;
}

function gamePushSnippetPlugin(): { name: string; transformIndexHtml: (html: string) => string } {
  return {
    name: 'dg-gamepush-snippet',
    transformIndexHtml(html: string): string {
      return html.replace('</body>', `${gamePushSnippet()}\n</body>`);
    },
  };
}

// Скрипт SDK площадки ставится в <head> ДО кода игры (требование YouTube
// Playables; для CrazyGames — штатное подключение v3).
function sdkScriptPlugin(src: string): { name: string; transformIndexHtml: (html: string) => string } {
  return {
    name: 'dg-sdk-script',
    transformIndexHtml(html: string): string {
      return html.replace('</head>', `  <script src="${src}"></script>\n</head>`);
    },
  };
}

const CRAZYGAMES_SDK = 'https://sdk.crazygames.com/crazygames-sdk-v3.js';
const YOUTUBE_SDK = 'https://www.youtube.com/game_api/v1';

// MirraWeb SDK: скрипт Mirra определяет площадку и даёт рекламу, платежи,
// данные и достижения. window.Module нужен, потому что SDK написан для
// Unity WebGL и в конце вешает API на Module.
function mirraSdkPlugin(outDir: string): { name: string; transformIndexHtml: (html: string) => string; closeBundle: () => void } {
  const tags = [
    '<script>window.Module = window.Module || {};</script>',
    '<script src="./mirra-config.js"></script>',
    '<script src="./mirra-sdk.js"></script>',
  ].join('\n  ');
  return {
    name: 'dg-mirra-sdk',
    transformIndexHtml(html: string): string {
      return html.replace('</head>', `  ${tags}\n</head>`);
    },
    // SDK лежит вне public: иначе он попадал бы во все сборки. Копируем
    // только в Mirra-сборку, после записи бандла.
    closeBundle(): void {
      const src = path.resolve(process.cwd(), 'sdk', 'mirra');
      const dst = path.resolve(process.cwd(), outDir);
      for (const file of ['mirra-sdk.js', 'mirra-config.js']) {
        const from = path.join(src, file);
        if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dst, file));
      }
    },
  };
}

// Пикабу Игры: SDK подключается асинхронно в <head> — как требует площадка.
// Скрипт живёт на games.pikabu.ru и работает только внутри страницы игры на
// Пикабу или в тестовом окружении Студии; вне площадки init просто не пройдёт,
// и адаптер откатится на localStorage.
const PIKABU_SDK = 'https://games.pikabu.ru/sdk/sdk.js';

function pikabuSdkPlugin(): { name: string; transformIndexHtml: (html: string) => string } {
  return {
    name: 'dg-pikabu-sdk',
    transformIndexHtml(html: string): string {
      return html.replace('</head>', `  <script async src="${PIKABU_SDK}"></script>\n</head>`);
    },
  };
}

// VK Bridge — общий SDK для ВКонтакте и Одноклассников. Библиотека лежит
// локально (без unpkg/CDN) и подключается в <head> до бандла игры: так
// VKWebAppInit уходит сразу, а не после загрузки шести мегабайт кода.
// Одновременно библиотека нужна адаптеру как window.vkBridge.
function vkSdkPlugin(outDir: string): Plugin {
  const src = path.resolve(
    process.cwd(), 'node_modules', '@vkontakte', 'vk-bridge', 'dist', 'browser.min.js',
  );
  const tags = [
    '<script src="./vk-bridge.min.js"></script>',
    '<script>try { var p = window.vkBridge && window.vkBridge.send("VKWebAppInit", {}); if (p && p.catch) p.catch(function () {}); } catch (e) {}</script>',
  ].join('\n  ');
  return {
    name: 'dg-vk-sdk',
    transformIndexHtml(html: string): string {
      return html.replace('</head>', `  ${tags}\n</head>`);
    },
    // В dev-режиме файла в public нет: отдаём его прямо из node_modules.
    configureServer(server): void {
      server.middlewares.use('/vk-bridge.min.js', (_req, res, next) => {
        try {
          if (!fs.existsSync(src)) {
            next();
            return;
          }
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(fs.readFileSync(src));
        } catch {
          next();
        }
      });
    },
    closeBundle(): void {
      const dst = path.resolve(process.cwd(), outDir);
      if (!fs.existsSync(dst)) fs.mkdirSync(dst, { recursive: true });
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dst, 'vk-bridge.min.js'));
    },
  };
}

// Варианты сборки (переключаются режимом Vite):
//   vite build                   — auto: площадка определяется в рантайме.
//                                  Это архив для Яндекс Игр (dist/).
//   vite build --mode yandex     — принудительно Яндекс Игры (dist/).
//   vite build --mode site       — только свой сайт, без Яндекса (dist-site/).
//   vite build --mode gamepush   — GamePush SDK + своя панель (dist-gamepush/).
//   vite build --mode crazygames — CrazyGames SDK v3 (dist-crazygames/).
//   vite build --mode youtube    — YouTube Playables SDK (dist-youtube/).
//   vite build --mode playgama   — Playgama с Bridge SDK (dist-playgama/):
//                                  SDK копируется локально в бандл (mode: local,
//                                  требование 1.2.5 — без CDN), target 'playgama'.
//   vite build --mode mirra      — MirraWeb SDK (dist-mirra/): автоопределение
//                                  площадки Mirra, реклама/IAP/данные/достижения.
//   vite build --mode vk         — VK Games + OK Games (dist-vk/): VK Bridge
//                                  локально, VKWebAppInit до бандла, реклама
//                                  и облачное сохранение через VK Bridge.
//   vite build --mode pikabu     — Пикабу Игры (dist-pikabu/): PkbSDK в <head>,
//                                  реклама и облачные сохранения через SDK.
export default defineConfig(({ mode }) => {
  const target = mode === 'site'
    ? 'standalone'
    : mode === 'yandex'
      ? 'yandex'
      : mode === 'gamepush'
        ? 'gamepush'
        : mode === 'crazygames'
          ? 'crazygames'
          : mode === 'youtube'
            ? 'youtube'
            : mode === 'playgama'
              ? 'playgama'
              : mode === 'mirra'
                ? 'mirra'
                : mode === 'vk'
                  ? 'vk'
                  : mode === 'pikabu'
                    ? 'pikabu'
                    : 'auto';
  const outDir = mode === 'site'
    ? 'dist-site'
    : mode === 'gamepush'
      ? 'dist-gamepush'
      : mode === 'crazygames'
        ? 'dist-crazygames'
        : mode === 'youtube'
          ? 'dist-youtube'
          : mode === 'playgama'
            ? 'dist-playgama'
            : mode === 'mirra'
              ? 'dist-mirra'
              : mode === 'vk'
                ? 'dist-vk'
                : mode === 'pikabu'
                  ? 'dist-pikabu'
                  : 'dist';
  const plugins = mode === 'playgama'
    ? [playgamaBridge({ mode: 'local' })]
    : mode === 'gamepush'
      ? [gamePushSnippetPlugin()]
      : mode === 'crazygames'
        ? [sdkScriptPlugin(CRAZYGAMES_SDK)]
        : mode === 'youtube'
          ? [sdkScriptPlugin(YOUTUBE_SDK)]
          : mode === 'mirra'
            ? [mirraSdkPlugin(outDir)]
            : mode === 'vk'
              ? [vkSdkPlugin(outDir)]
              : mode === 'pikabu'
                ? [pikabuSdkPlugin()]
                : [];
  return {
    base: './',
    // Сборки лежат в dist*/ — dev-сервер не должен их отслеживать: иначе
    // упаковка архива (index.zip) роняет watcher с EBUSY на Windows.
    server: { port: 5173, host: true, watch: { ignored: ['**/dist*/**'] } },
    plugins,
    // Значение видно коду как константа __DG_PLATFORM_TARGET__.
    define: { __DG_PLATFORM_TARGET__: JSON.stringify(target) },
    build: { outDir, emptyOutDir: true, target: 'es2022' },
    test: {
      environment: 'node',
      include: ['tests/**/*.test.ts'],
    },
  };
});
