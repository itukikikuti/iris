// iris の窓（Electron）。
//
//  - 同梱の node で本体（server/main.ts）を起こす
//  - 本体が応答し始めたら、その画面を窓に出す
//  - 落ちたら起こし直す（Linux の systemd がやっていたことの代わり）
//  - トレイに常駐する。窓を閉じても裏で動き続ける（終了はトレイから）
//
// 開発中（npm start）は、このフォルダの親を本体として見る。IRIS_NODE で node を差せる。

import { app, BrowserWindow, Menu, Tray, dialog, nativeImage, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerProcess, waitForServer } from './server-process.js';
import { installDeps, missingDeps } from './install-deps.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 本体（server/ shared/ web/ node_modules/）の場所 */
const appRoot = app.isPackaged ? path.join(process.resourcesPath, 'app') : path.resolve(here, '..');
/** 本体を動かす node。同梱のものを使う（Electron 自身の node ではない） */
const nodeExe = app.isPackaged ? path.join(process.resourcesPath, 'node', 'node.exe') : process.env.IRIS_NODE || process.env.ALLAMA_NODE || 'node';
/** 同梱の npm。初回の依存入れ（npm ci）に使う */
const npmCli = path.join(process.resourcesPath, 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js');
/** 窓のログ。本体の記録（~/.iris）とは別に置く */
const logFile = path.join(app.getPath('userData'), 'iris.log');

let win = null;
let tray = null;
let server = null;
let quitting = false;
let url = 'http://127.0.0.1:3170/';

/** データの置き場所。以前の名前（allama）の頃は ~/.allama だった */
const HOME_DIR = path.join(os.homedir(), '.iris');
const LEGACY_HOME_DIR = path.join(os.homedir(), '.allama');

/**
 * ~/.allama があって ~/.iris が無ければ、丸ごと移す（本体の server/migrate.ts と同じ）。
 * 窓は本体より先に設定を作るので、ここで先に移しておかないと、空の ~/.iris ができてデータが置き去りになる
 */
function moveLegacyHome() {
  if (fs.existsSync(HOME_DIR) || !fs.existsSync(LEGACY_HOME_DIR)) return;
  try {
    fs.renameSync(LEGACY_HOME_DIR, HOME_DIR);
    log(`[iris] 以前のデータを移した: ${LEGACY_HOME_DIR} → ${HOME_DIR}\n`);
  } catch (e) {
    log(`[iris] 以前のデータを移せなかったので、今回は ${LEGACY_HOME_DIR} を使う: ${e.message}\n`);
  }
}

/** 今使うデータの置き場所（移せなかったときだけ ~/.allama のまま） */
const homeDir = () => (fs.existsSync(HOME_DIR) || !fs.existsSync(LEGACY_HOME_DIR) ? HOME_DIR : LEGACY_HOME_DIR);

/** 設定の置き場所。データと同じ ~/.iris に置く。新しい版に入れ替えても残るように（本体の server/config.ts と同じ決め方） */
const configFile = () => path.join(homeDir(), 'config.json');

/**
 * 設定を読み、無ければ作る。窓は port だけ知ればよい。
 * 前の版のフォルダに config.json があれば、それを新しい場所へ移す（設定を失わないように）
 */
function readConfig() {
  moveLegacyHome();
  const file = configFile();
  const legacy = path.join(appRoot, 'config.json');
  const example = path.join(appRoot, 'config.example.json');
  if (!fs.existsSync(file)) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(legacy)) {
        fs.copyFileSync(legacy, file);
        log(`[iris] 設定を ${file} へ移した（${legacy} から）\n`);
        try {
          fs.unlinkSync(legacy); // 移した後は要らない
        } catch {
          // 消せなくても進む（読む先はもう新しい場所）
        }
      } else if (fs.existsSync(example)) {
        fs.copyFileSync(example, file);
      }
    } catch (e) {
      log(`[iris] 設定を用意できなかった: ${e.message}\n`);
    }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { port: Number(raw.port) || 3170 };
  } catch {
    return { port: 3170 };
  }
}

/** 窓の側の出来事も、本体と同じログに残す */
function log(text) {
  try {
    fs.appendFileSync(logFile, text);
  } catch {
    // ログが書けなくても進む
  }
}

function setStatus(text) {
  if (!win || win.isDestroyed()) return;
  void win.webContents.executeJavaScript(`window.setStatus(${JSON.stringify(text)})`).catch(() => {});
}

function show() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

/** iris の画面（本体の口）か、読み込み中の頁か */
function isOwnPage(u) {
  try {
    const p = new URL(u);
    if (p.protocol === 'file:') return p.pathname.endsWith('/loading.html');
    return !!url && p.origin === new URL(url).origin;
  } catch {
    return false;
  }
}

function openOutside(u) {
  try {
    if (['http:', 'https:', 'mailto:'].includes(new URL(u).protocol)) void shell.openExternal(u);
  } catch {
    // URL でないものは開かない
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'iris',
    backgroundColor: '#faf9f5',
    autoHideMenuBar: true,
    icon: path.join(here, 'build', 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  // 窓の中で別の頁を開かせない。外のリンクは既定のブラウザへ（http・https・mailto だけ。
  // 画面にはセッションの出力のリンクも出るので、file: やほかのアプリを起こす書き方は開かない）
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    openOutside(u);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, u) => {
    if (isOwnPage(u)) return;
    e.preventDefault();
    openOutside(u);
  });
  // マイクなどの許可は、iris の画面にだけ出す（窓の中に外の頁が開いても、勝手に許さない）
  win.webContents.session.setPermissionRequestHandler((wc, _permission, callback) => callback(isOwnPage(wc.getURL())));
  win.webContents.session.setPermissionCheckHandler((_wc, _permission, origin) => isOwnPage(origin));
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide(); // 閉じても裏で動き続ける
  });
  void win.loadFile(path.join(here, 'loading.html'));
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(here, 'build', 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('iris');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '開く', click: show },
      { label: 'ブラウザで開く', click: () => void shell.openExternal(url) },
      { type: 'separator' },
      { label: '本体を起こし直す', click: () => server?.restart() },
      { label: 'ログを見る', click: () => shell.showItemInFolder(logFile) },
      { type: 'separator' },
      {
        label: 'Windows にサインインしたら開く',
        type: 'checkbox',
        checked: app.isPackaged && app.getLoginItemSettings().openAtLogin,
        click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
      },
      {
        label: '終了',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on('double-click', show);
}

async function fail(message) {
  setStatus(message);
  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: 'iris を起こせない',
    message: 'iris の本体を起こせませんでした',
    detail: `${message}\n\nログ: ${logFile}`,
    buttons: ['もう一度', '終了'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) {
    await boot();
  } else {
    quitting = true;
    app.quit();
  }
}

/** 初回だけ、本体の依存を入れる（人が PowerShell や cmd を開かなくて済むように） */
async function prepareBody() {
  if (app.isPackaged && !fs.existsSync(nodeExe)) {
    await fail(`同梱の node が見つかりません: ${nodeExe}`);
    return false;
  }
  if (!missingDeps(appRoot).length) return true;

  log(`[iris] 本体の依存を入れる（${appRoot}）\n`);
  const done = await installDeps({
    appRoot,
    nodeExe: app.isPackaged ? nodeExe : undefined,
    npmCli: app.isPackaged ? npmCli : undefined,
    onStatus: (line) => setStatus(`初回の準備をしています…（本体の依存を取ってきます。1GBほど、5〜10分）\n${line}`),
    onLog: log,
  });
  if (!done.ok) {
    await fail(`${done.message}\n\n手で入れるなら:\ncd ${appRoot}\nnpm ci\n\n（install.ps1 を使うと、これも自動で入ります）`);
    return false;
  }
  const still = missingDeps(appRoot);
  if (still.length) {
    await fail(`依存を入れたのに見つかりません（${still.join('、')}）:\n${appRoot}`);
    return false;
  }
  log('[iris] 依存が入った\n');
  return true;
}

async function boot() {
  if (!(await prepareBody())) return;
  const { port } = readConfig();
  url = `http://127.0.0.1:${port}/`;

  server?.stop();
  server = createServerProcess({
    appRoot,
    nodeExe,
    logFile,
    onExit: ({ failures, wait }) => {
      const text = `本体が止まりました。${Math.round(wait / 1000)}秒後に起こし直します（${failures}回目の失敗）`;
      void win
        ?.loadFile(path.join(here, 'loading.html'))
        .then(() => setStatus(text))
        .catch(() => {});
    },
    // 起こし直したとき（落ちた・設定画面の「再起動」・トレイの「本体を起こし直す」）は、応答し始めたら画面を出し直す。
    // 最初に起こしたときは、下で待って出す
    onStart: ({ first }) => {
      if (first) return;
      void waitForServer(`${url}api/state`)
        .then(() => win?.loadURL(url))
        .catch((e) => setStatus(e.message));
    },
  });
  server.start();
  setStatus('iris を起こしています…');

  try {
    await waitForServer(`${url}api/state`);
  } catch (e) {
    await fail(e.message);
    return;
  }
  await win.loadURL(url);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', show);
  app.on('window-all-closed', () => {
    // トレイに残るので何もしない（Electron の既定だとここで終わってしまう）
  });
  app.on('before-quit', () => {
    quitting = true;
    server?.stop();
  });
  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    createWindow();
    createTray();
    await boot();
  });
}
