import { app, BrowserWindow, shell, protocol, screen } from 'electron';
import path from 'path';
import fs from 'fs';
import { ensureDirs, paths } from './utils/paths';
import { readJson, writeJson } from './utils/store';
import type { AppSettings } from '../shared/types';
import { migrateInstanceFolders } from './minecraft/instances';
import { registerIpc } from './ipc';
import { importPackFile } from './mods/modpacks';
import { initUpdater, checkForUpdates } from './updater';
import { initDiscord } from './discord';
import { killAllServers, runningServerIds, stopAllServers } from './server';
import { stopAllTunnels } from './server/tunnel';
import { IPC } from '../shared/ipc-channels';
import { SHOT_SCHEME, registerShotProtocol } from './minecraft/screenshots';
import { MAP_SCHEME, registerMapProtocol } from './map';
import { findInvite } from './invites';
import { initTray, quitting, showWindow, trayNotice } from './tray';
import { runningGameIds, killGame } from './ipc';

// Custom schemes must be declared before the app is ready — all in one call.
protocol.registerSchemesAsPrivileged(
  [SHOT_SCHEME, MAP_SCHEME].map((scheme) => ({
    scheme,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }))
);

let mainWindow: BrowserWindow | null = null;

/** Pick a supported pack file path out of argv (set when opened via double-click). */
function findPackArg(argv: string[]): string | null {
  for (const a of argv) {
    if (/\.(zerda|mrpack|zip)$/i.test(a) && fs.existsSync(a)) return a;
  }
  return null;
}

/** A zerda://join/… invite link the OS handed us (clicked in a browser, etc.). */
function findInviteArg(argv: string[]): string | null {
  return argv.find((a) => a.startsWith('zerda://')) ?? null;
}

function openInvite(link: string): void {
  const invite = findInvite(link);
  if (!invite || !mainWindow) return;
  showWindow();
  mainWindow.webContents.send(IPC.invitesOpened, { invite, link });
}

/** Import a pack file that the OS handed us (file association / "open with"). */
async function importExternalPack(filePath: string): Promise<void> {
  const win = mainWindow;
  if (!win) return;
  showWindow();
  const send = (channel: string, payload: unknown) => win.webContents.send(channel, payload);
  try {
    send(IPC.packProgress, { current: 0, total: 1, message: 'Importuję paczkę…' });
    const id = await importPackFile(filePath, (current, total, message) =>
      send(IPC.packProgress, { current, total, message })
    );
    send(IPC.packImported, { ok: true, id, name: path.basename(filePath) });
  } catch (e) {
    send(IPC.packImported, { ok: false, error: (e as Error).message });
  }
}

const WINDOW_FILE = () => path.join(paths.root, 'window.json');

/** Last window size/position, if it still fits on a connected screen. */
function savedBounds(): { width: number; height: number; x?: number; y?: number } {
  const b = readJson<{ x?: number; y?: number; width?: number; height?: number }>(WINDOW_FILE(), {});
  const width = Math.max(980, b.width ?? 1180);
  const height = Math.max(620, b.height ?? 760);
  if (b.x === undefined || b.y === undefined) return { width, height };
  const area = screen.getDisplayMatching({ x: b.x, y: b.y, width, height }).workArea;
  const visible = b.x + 100 > area.x && b.y >= area.y - 10 && b.x < area.x + area.width - 100 && b.y < area.y + area.height - 50;
  return visible ? { width, height, x: b.x, y: b.y } : { width, height };
}

function createWindow(): void {
  const iconPath = path.join(app.getAppPath(), 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    ...savedBounds(),
    minWidth: 980,
    minHeight: 620,
    show: false,
    title: 'ZerdaLauncher',
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  });

  mainWindow.on('ready-to-show', () => {
    if (readJson<Partial<AppSettings>>(paths.settings, {}).startMaximized) mainWindow?.maximize();
    mainWindow?.show();
  });

  // Remember the normal (un-maximized) size and position for the next start.
  const saveBounds = () => {
    if (!mainWindow || mainWindow.isMinimized()) return;
    writeJson(WINDOW_FILE(), mainWindow.getNormalBounds());
  };
  mainWindow.on('resized', saveBounds);
  mainWindow.on('moved', saveBounds);

  // Closing the window while a game or a server runs keeps the launcher in the
  // tray (servers stay up; crash detection, playtime and Discord keep working).
  let trayHintShown = false;
  mainWindow.on('close', (e) => {
    const game = runningGameIds().length > 0;
    if (quitting || (!game && !runningServerIds().length)) return;
    e.preventDefault();
    mainWindow?.hide();
    if (!trayHintShown) {
      trayHintShown = true;
      trayNotice(
        'ZerdaLauncher działa w zasobniku',
        game
          ? 'Gra jest uruchomiona. Kliknij ikonę, aby wrócić do launchera.'
          : 'Twój serwer dalej działa. Aby go wyłączyć, kliknij ikonę prawym przyciskiem i wybierz Zakończ.'
      );
    }
  });

  // Windows is shutting down: no time to wait, but let servers begin saving.
  mainWindow.on('session-end', () => void stopAllServers());

  // Only web links go to the system browser (mod pages contain third-party links).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // Once the renderer is ready: import a double-clicked .zerda (if any) and
  // kick off a background update check.
  const initialFile = findPackArg(process.argv.slice(1));
  const initialInvite = findInviteArg(process.argv.slice(1));
  mainWindow.webContents.once('did-finish-load', () => {
    if (initialFile) void importExternalPack(initialFile);
    if (initialInvite) openInvite(initialInvite);
    checkForUpdates();
  });

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

// Single instance: opening a second .zerda routes the file to the running app.
// A ZERDA_HOME run uses its own data folder, so it may run next to the normal app.
const gotLock = process.env.ZERDA_HOME ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const file = findPackArg(argv.slice(1));
    const invite = findInviteArg(argv.slice(1));
    // Also brings the window back from the tray.
    showWindow();
    if (file) void importExternalPack(file);
    if (invite) openInvite(invite);
  });

  // macOS "open-with" (harmless on Windows).
  app.on('open-file', (e, filePath) => {
    e.preventDefault();
    if (mainWindow) void importExternalPack(filePath);
    else process.argv.push(filePath);
  });

  app.whenReady().then(() => {
    // zerda://join/… invite links open the installed launcher (never a dev/test copy).
    if (app.isPackaged && !process.env.ZERDA_HOME) app.setAsDefaultProtocolClient('zerda');
    ensureDirs();
    migrateInstanceFolders();
    initUpdater(() => mainWindow);
    void initDiscord();
    registerIpc(() => mainWindow);
    registerShotProtocol();
    registerMapProtocol();
    createWindow();
    initTray({ getWindow: () => mainWindow, runningGames: runningGameIds, stopGame: killGame });
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // Servers get to save their worlds before the launcher goes away.
  let serversDone = false;
  let stoppingServers = false;
  app.on('before-quit', (e) => {
    if (serversDone || !runningServerIds().length) {
      killAllServers();
      stopAllTunnels();
      return;
    }
    e.preventDefault();
    if (stoppingServers) return;
    stoppingServers = true;
    mainWindow?.hide();
    trayNotice('Zamykam ZerdaLauncher', 'Zapisuję światy serwerów, to może chwilę potrwać…');
    void stopAllServers().finally(() => {
      serversDone = true;
      app.quit();
    });
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
