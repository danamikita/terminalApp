import { app, BrowserWindow, ipcMain, dialog, shell, Menu } from 'electron';
import { autoUpdater } from 'electron-updater';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { execFileSync, execFile, exec } from 'child_process';
import { loadConfig, saveConfig, makeFolder, setConfigDirName, getConfigDir } from '../src/config';
import { AppState, FolderConfig, FolderSnapshot, GitFileStatusCode, IdeRuleConfig, ShellType, TrustedDevice } from '../src/types';
import { PtySession } from '../src/pty-session';
import { BrowserSession, OFFSCREEN_BOUNDS } from '../src/browser-session';
import { OmniSharpServer, pathToFileUri } from '../src/omnisharp';
import { findIdeMatches, buildLaunchPlan, defaultIdeRules } from '../src/ide-rules';
import {
  getGitInfo,
  listBranches,
  checkoutBranch,
  createBranch,
  gitPull,
  gitPush,
  getStatus,
  stageFile,
  unstageFile,
  getDiff,
  discardFile,
  revertHunk,
  commitStaged,
  cloneRepo,
} from '../src/git';
import { searchFileNames, searchFileContents } from '../src/file-search';
import { startWebDriver, getLanAddress, getTailscaleAddress, getTailscaleMagicDnsName, WebDriverHandle } from './web-driver';
import { startMcpBridge, McpBridgeHandle } from './mcp-bridge';
import { savePastedImage, listPastedImages, deletePastedImage } from './pasted-images';

interface FolderState extends FolderConfig {
  sessions: PtySession[];
  browserSessions: BrowserSession[];
  expanded: boolean;
  omnisharp?: OmniSharpServer;
}

const isTestMode = process.env.TERMINALAPP_TEST === '1';
if (!app.isPackaged) {
  // Keep a dev run's userData (incl. the single-instance lock) and saved
  // config separate from the installed app so both can run at once.
  // Automated-driver runs (TERMINALAPP_TEST=1) get their own config dir too,
  // so they never collide with a manually-run dev instance.
  app.setName(isTestMode ? 'terminalapp-test' : 'terminalapp-dev');
  setConfigDirName(isTestMode ? '.terminalapp-test' : '.terminalapp-dev');
}
const config = loadConfig();
const folders: FolderState[] = config.folders.map((f) => ({ ...f, sessions: [], browserSessions: [], expanded: true }));
// Test-mode never auto-resumes real sessions, even if a prior test run saved some.
let autoResumeEnabled = isTestMode ? false : config.autoResume !== false;
let ideRules: IdeRuleConfig[] = config.ideRules && config.ideRules.length > 0 ? config.ideRules : defaultIdeRules();
let defaultShell: ShellType = config.defaultShell || 'cmd';
let editorTheme: string = config.editorTheme || 'vs-dark';
let trustedDevices: TrustedDevice[] = config.trustedDevices || [];
let lastRepoDir: string | undefined = config.lastRepoDir;
let lastSeenFlushTimer: NodeJS.Timeout | null = null;

let win: BrowserWindow | null = null;
let activeClone: { cancel: () => void } | null = null;
let webDriver: WebDriverHandle | null = null;
let mcpBridge: McpBridgeHandle | null = null;
const WEB_DRIVER_PORT = Number(process.env.TERMINALAPP_WEBDRIVER_PORT) || 47832;

function sendToWindow(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

function persist(): void {
  saveConfig({
    folders: folders.map(({ sessions, expanded, omnisharp, ...f }) => f),
    autoResume: autoResumeEnabled,
    ideRules,
    defaultShell,
    trustedDevices,
    editorTheme,
    lastRepoDir,
  });
}

// Every authenticated web-driver request from a paired device touches
// lastSeenAt — persisting on every one would mean a full config.json
// rewrite per keystroke, so updates are batched and flushed at most every
// 30s (and on quit, see the before-quit handler below).
function touchTrustedDevice(deviceId: string): void {
  const device = trustedDevices.find((d) => d.id === deviceId);
  if (!device) return;
  device.lastSeenAt = Date.now();
  if (!lastSeenFlushTimer) {
    lastSeenFlushTimer = setTimeout(() => {
      lastSeenFlushTimer = null;
      persist();
    }, 30_000);
  }
}

// Backs web-driver's POST /pair-request: a device with no token at all asks
// to pair by name, and this puts up a native "X wants to connect?" dialog
// gating it on one click. Raises/focuses the window first since a background
// dialog is easy to miss entirely; async (not *Sync) so the web driver's HTTP
// server keeps serving other requests (SSE pings, existing sessions) while
// this one waits on the user.
async function requestPairingApproval(name: string, remoteAddress: string): Promise<boolean> {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    buttons: ['Deny', 'Allow'],
    defaultId: 0,
    cancelId: 0,
    title: 'Pairing request',
    message: `"${name}" wants to connect`,
    detail:
      `From ${remoteAddress}. Once allowed, it can type into any of your running terminal sessions, same as sitting at this keyboard.\n\n` +
      `Only allow this if you recognize the device and just initiated the connection yourself.`,
  };
  const { response } = win && !win.isDestroyed() ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return response === 1;
}

function findFolder(folderId: string): FolderState | undefined {
  return folders.find((f) => f.id === folderId);
}

function findSession(sessionId: string): PtySession | undefined {
  for (const folder of folders) {
    const session = folder.sessions.find((s) => s.id === sessionId);
    if (session) return session;
  }
  return undefined;
}

function findBrowserSession(id: string): BrowserSession | undefined {
  for (const folder of folders) {
    const bs = folder.browserSessions.find((b) => b.id === id);
    if (bs) return bs;
  }
  return undefined;
}

function removeBrowserSession(bs: BrowserSession): void {
  win?.contentView.removeChildView(bs.view);
  bs.destroy();
  const folder = findFolder(bs.folderId);
  if (!folder) return;
  const idx = folder.browserSessions.indexOf(bs);
  if (idx >= 0) folder.browserSessions.splice(idx, 1);
}

// One OmniSharp process per folder, started lazily the first time a C# file
// is touched in it (not pre-detected — OmniSharp itself discovers any
// .sln/.csproj under `cwd` recursively, so spawning eagerly for every folder
// regardless of whether it has C# in it isn't worth the resource cost).
function getOrCreateOmniSharp(folder: FolderState): OmniSharpServer {
  if (!folder.omnisharp) {
    folder.omnisharp = new OmniSharpServer({ folderId: folder.id, cwd: folder.path });
  }
  return folder.omnisharp;
}

// Cheap bounded directory walk used only to decide whether a folder looks
// like a C# project, so warm-up (below) doesn't spawn a dotnet process for
// every folder regardless of content — same resource-cost rationale as
// getOrCreateOmniSharp's comment, just checked earlier.
const WARMUP_SCAN_DIR_BUDGET = 500;
const WARMUP_SKIP_DIRS = new Set(['node_modules', '.git', 'bin', 'obj', '.vs', 'dist', 'build']);

async function hasCsharpProject(rootDir: string): Promise<boolean> {
  let dirsScanned = 0;
  const queue: string[] = [rootDir];
  while (queue.length > 0) {
    if (dirsScanned >= WARMUP_SCAN_DIR_BUDGET) return false;
    const dir = queue.shift()!;
    dirsScanned++;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!WARMUP_SKIP_DIRS.has(entry.name)) queue.push(path.join(dir, entry.name));
      } else if (/\.(sln|csproj)$/i.test(entry.name)) {
        return true;
      }
    }
  }
  return false;
}

// Starts a folder's OmniSharp process (and its solution/project load) as
// soon as the folder looks like a C# project, instead of waiting for the
// user to open a .cs file. By the time they actually invoke Go to
// Definition/Find References, the slow part (dotnet cold start + MSBuild
// project load) has already happened in the background.
async function warmUpOmniSharpIfCsharp(folder: FolderState): Promise<void> {
  if (folder.omnisharp) return; // already started/starting
  if (!(await hasCsharpProject(folder.path))) return;
  getOrCreateOmniSharp(folder)
    .ensureStarted()
    .catch((err) => {
      console.log(`[omnisharp:${folder.id}] warm-up failed: ${(err as Error).message}`);
    });
}

function pathIsValidDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// The one thing standing between a paired remote device and arbitrary
// filesystem reads: every folder-scoped web-driver route resolves its
// relPath through here first. Returns null for anything that escapes the
// folder's own root (`..` segments, absolute paths, symlink tricks handled
// by resolving before comparing), never the resolved path of something
// outside it.
function resolveWithinFolder(folder: FolderState, relPath: string): string | null {
  const root = path.resolve(folder.path);
  const resolved = path.resolve(root, relPath || '.');
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function buildResumeCommand(command: string): string {
  const trimmed = command.trim();
  const firstToken = trimmed.split(/\s+/)[0];
  const hasResumeFlag = /(^|\s)--(continue|resume)\b/.test(trimmed);
  if (firstToken === 'claude' && !hasResumeFlag) {
    return `${trimmed} --continue`;
  }
  return trimmed;
}

function createSessionForFolder(folder: FolderState, command: string, shell?: ShellType): PtySession | { error: string } {
  if (!pathIsValidDir(folder.path)) {
    return { error: `Folder path does not exist: ${folder.path}` };
  }
  let session: PtySession;
  try {
    session = new PtySession({
      folderId: folder.id,
      name: `${command.split(' ')[0]} #${folder.sessions.length + 1}`,
      command,
      cwd: folder.path,
      cols: 80,
      rows: 24,
      shell,
    });
  } catch (e) {
    return { error: `Could not start session: ${(e as Error).message}` };
  }

  session.onData = (data) => {
    sendToWindow('session:data', { sessionId: session.id, data });
  };
  session.onExit = () => pushState();
  session.onLastCommandChange = () => pushState();
  session.onActivityChange = () => pushState();
  folder.sessions.push(session);
  return session;
}

const DEFAULT_BROWSER_URL = 'https://www.google.com';

function createBrowserSessionForFolder(folder: FolderState, url?: string): BrowserSession {
  const bs = new BrowserSession({ folderId: folder.id, url: url?.trim() || DEFAULT_BROWSER_URL });
  bs.onUpdate = () => pushState();
  win?.contentView.addChildView(bs.view);
  bs.setBounds(OFFSCREEN_BOUNDS); // rendered and capturable immediately, just not on-screen until a pane claims it
  folder.browserSessions.push(bs);
  return bs;
}

function resumeSessionsOnStartup(): void {
  if (!autoResumeEnabled) return;
  for (const folder of folders) {
    for (const entry of folder.resumeSessions || []) {
      const result = createSessionForFolder(folder, buildResumeCommand(entry.command), entry.shell);
      if (!('error' in result)) result.rename(entry.name);
    }
  }
}

function getState(): AppState {
  return {
    autoResume: autoResumeEnabled,
    defaultShell,
    editorTheme,
    lastRepoDir,
    folders: folders.map<FolderSnapshot>((f) => ({
      id: f.id,
      name: f.name,
      path: f.path,
      lastCommand: f.lastCommand,
      lastShell: f.lastShell,
      archived: !!f.archived,
      sessions: f.sessions.map((s) => ({
        id: s.id,
        folderId: s.folderId,
        name: s.name,
        command: s.command,
        lastCommand: s.lastCommand,
        status: s.status,
        exitCode: s.exitCode,
        activity: s.activity,
        attention: s.attention,
      })),
      browserSessions: f.browserSessions.map((b) => ({
        id: b.id,
        folderId: b.folderId,
        name: b.name,
        url: b.url,
        loading: b.loading,
      })),
    })),
  };
}

function pushState(): void {
  sendToWindow('app:state', getState());
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Folderminal',
    backgroundColor: '#1e1e1e',
    // Packaged builds get this baked into the .exe via build.win.icon in
    // package.json (electron-builder) — this is what shows up instead when
    // running unpackaged (`npm start`/`npm run dev`), which otherwise falls
    // back to Electron's own default icon.
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', '..', 'renderer', 'index.html'));

  win.webContents.on('console-message', (event) => {
    console.log(`[renderer] ${event.message} (${event.sourceId}:${event.lineNumber})`);
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    console.log(`[renderer] failed to load: ${code} ${desc}`);
  });

  const isExternalHttpUrl = (url: string): boolean => {
    try {
      const protocol = new URL(url).protocol;
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  };

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank') return { action: 'allow' };
    if (isExternalHttpUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('did-create-window', (childWindow) => {
    childWindow.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      if (isExternalHttpUrl(url)) shell.openExternal(url);
      childWindow.close();
    });
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url === win!.webContents.getURL()) return;
    event.preventDefault();
    if (isExternalHttpUrl(url)) shell.openExternal(url);
  });

  win.on('close', (event) => {
    const runningCount = folders.reduce((n, f) => n + f.sessions.filter((s) => s.status === 'running').length, 0);
    if (runningCount > 0) {
      const choice = dialog.showMessageBoxSync(win!, {
        type: 'question',
        buttons: ['Quit', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: `${runningCount} session(s) still running. Quit and end them?`,
      });
      if (choice !== 0) {
        event.preventDefault();
        return;
      }
    }
    for (const folder of folders) {
      folder.resumeSessions = folder.sessions
        .filter((s) => s.status === 'running')
        .map((s) => ({ name: s.name, command: s.command, shell: s.shell }));
    }
    persist();
    for (const folder of folders) {
      for (const session of folder.sessions) session.kill();
      for (const bs of folder.browserSessions) bs.destroy();
      folder.omnisharp?.stop();
    }
  });

  win.on('closed', () => {
    win = null;
  });
}

function setupAutoUpdate(): void {
  if (!app.isPackaged) return;

  autoUpdater.on('update-downloaded', (info) => {
    dialog
      .showMessageBox(win!, {
        type: 'info',
        buttons: ['Restart now', 'Later'],
        defaultId: 0,
        message: `Version ${info.version} has been downloaded.`,
        detail: 'Restart to install the update.',
      })
      .then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
      });
  });

  autoUpdater.on('error', (err) => {
    console.log(`[updater] ${err.message}`);
  });

  autoUpdater.checkForUpdatesAndNotify();
  setInterval(() => autoUpdater.checkForUpdatesAndNotify(), 4 * 60 * 60 * 1000);
}

const CONTEXT_MENU_KEY = 'AddToFolderminalApp';

function registerWindowsContextMenu(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const exePath = process.execPath;
  const run = (args: string[]) => execFileSync('reg', args, { stdio: 'ignore' });
  try {
    run(['add', `HKCU\\Software\\Classes\\Directory\\shell\\${CONTEXT_MENU_KEY}`, '/ve', '/d', 'Add to Folderminal', '/f']);
    run(['add', `HKCU\\Software\\Classes\\Directory\\shell\\${CONTEXT_MENU_KEY}`, '/v', 'Icon', '/d', `"${exePath}",0`, '/f']);
    run(['add', `HKCU\\Software\\Classes\\Directory\\shell\\${CONTEXT_MENU_KEY}\\command`, '/ve', '/d', `"${exePath}" "--add-folder" "%1"`, '/f']);

    run(['add', `HKCU\\Software\\Classes\\Directory\\Background\\shell\\${CONTEXT_MENU_KEY}`, '/ve', '/d', 'Add this folder to Folderminal', '/f']);
    run(['add', `HKCU\\Software\\Classes\\Directory\\Background\\shell\\${CONTEXT_MENU_KEY}`, '/v', 'Icon', '/d', `"${exePath}",0`, '/f']);
    run(['add', `HKCU\\Software\\Classes\\Directory\\Background\\shell\\${CONTEXT_MENU_KEY}\\command`, '/ve', '/d', `"${exePath}" "--add-folder" "%V"`, '/f']);
  } catch (e) {
    console.log(`[context-menu] registration failed: ${(e as Error).message}`);
  }
}

function handleAddFolderArg(argv: string[]): void {
  const idx = argv.indexOf('--add-folder');
  if (idx === -1 || idx + 1 >= argv.length) return;
  const resolved = path.resolve(argv[idx + 1]);
  if (!pathIsValidDir(resolved)) return;
  if (!folders.some((f) => path.resolve(f.path) === resolved)) {
    registerFolder(path.basename(resolved), resolved);
    pushState();
  }
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    handleAddFolderArg(argv);
  });

  app.whenReady().then(() => {
    createWindow();
    resumeSessionsOnStartup();
    registerWindowsContextMenu();
    handleAddFolderArg(process.argv);
    setupAutoUpdate();
    for (const folder of folders) warmUpOmniSharpIfCsharp(folder);
    startMcpBridge(
      {
        getState,
        createSession: (folderId, command, shell) => createSessionInFolder(folderId, command, shell as ShellType),
        writeToSession: (sessionId, data) => {
          const session = findSession(sessionId);
          if (!session) return false;
          session.write(data);
          return true;
        },
        getSessionBuffer: (sessionId) => findSession(sessionId)?.getBuffer() ?? null,
        killSession: killSessionById,
        createBrowserSession: (folderId, url) => {
          const folder = findFolder(folderId);
          if (!folder) return { ok: false, error: 'Folder not found' };
          const bs = createBrowserSessionForFolder(folder, url);
          // "Add a new Chrome session in this view" should actually show up in
          // a pane, not just exist invisibly -- split it in next to whatever's
          // already open, same as clicking a session's own split icon would.
          sendToWindow('app:show-browser-session', { id: bs.id });
          return { ok: true, id: bs.id };
        },
        navigateBrowser: (id, url) => {
          const bs = findBrowserSession(id);
          if (!bs) return false;
          bs.navigate(url);
          return true;
        },
        browserNav: (id, action) => {
          const bs = findBrowserSession(id);
          if (!bs) return false;
          if (action === 'back') bs.goBack();
          else if (action === 'forward') bs.goForward();
          else if (action === 'reload') bs.reload();
          else if (action === 'stop') bs.stop();
          return true;
        },
        clickBrowser: (id, x, y) => {
          const bs = findBrowserSession(id);
          if (!bs) return false;
          bs.click(x, y);
          return true;
        },
        typeBrowser: (id, text) => {
          const bs = findBrowserSession(id);
          if (!bs) return false;
          bs.typeText(text);
          return true;
        },
        pressBrowserKey: (id, key) => {
          const bs = findBrowserSession(id);
          if (!bs) return false;
          bs.pressKey(key);
          return true;
        },
        captureBrowserPng: async (id) => {
          const bs = findBrowserSession(id);
          if (!bs) return null;
          // capturePage() needs the view actually on-screen (a fully
          // off-window view has no composited surface to capture) -- make
          // sure it's shown in a pane first, same as create does, and give
          // the renderer a moment to report real bounds and paint a frame.
          sendToWindow('app:show-browser-session', { id });
          await new Promise((r) => setTimeout(r, 400));
          return bs.capturePagePng();
        },
        getBrowserText: async (id) => (await findBrowserSession(id)?.getPageText()) ?? null,
        killBrowserSession: (id) => {
          const bs = findBrowserSession(id);
          if (!bs) return false;
          removeBrowserSession(bs);
          return true;
        },
      },
      getConfigDir()
    )
      .then((handle) => {
        mcpBridge = handle;
      })
      .catch((e) => {
        console.log(`[mcp-bridge] failed to start: ${(e as Error).message}`);
      });
  });
}

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  webDriver?.stop();
  mcpBridge?.stop();
  if (lastSeenFlushTimer) {
    clearTimeout(lastSeenFlushTimer);
    lastSeenFlushTimer = null;
    persist();
  }
});

ipcMain.handle('app:get-state', () => getState());

ipcMain.handle('app:pick-directory', async (_e, args?: { title?: string; defaultPath?: string }) => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
    title: args?.title,
    defaultPath: args?.defaultPath && pathIsValidDir(args.defaultPath) ? args.defaultPath : undefined,
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

function registerFolder(name: string, resolved: string): void {
  const folder: FolderState = { ...makeFolder(name, resolved), sessions: [], browserSessions: [], expanded: true };
  folders.push(folder);
  persist();
  warmUpOmniSharpIfCsharp(folder);
}

ipcMain.handle('app:add-folder', (_e, args: { folderPath: string; name: string }) => {
  const resolved = path.resolve(args.folderPath);
  if (!pathIsValidDir(resolved)) {
    return { ok: false, error: `Not a directory: ${resolved}`, state: getState() };
  }
  lastRepoDir = path.dirname(resolved);
  registerFolder(args.name.trim() || path.basename(resolved), resolved);
  return { ok: true, state: getState() };
});

ipcMain.handle('app:create-folder', (_e, args: { parentPath: string; name: string }) => {
  const name = args.name.trim();
  if (!name) return { ok: false, error: 'Name is required', state: getState() };
  const resolved = path.resolve(args.parentPath, name);
  if (fs.existsSync(resolved)) {
    return { ok: false, error: `Already exists: ${resolved}`, state: getState() };
  }
  try {
    fs.mkdirSync(resolved, { recursive: true });
  } catch (e) {
    return { ok: false, error: `Could not create folder: ${(e as Error).message}`, state: getState() };
  }
  registerFolder(name, resolved);
  return { ok: true, state: getState() };
});

ipcMain.handle('app:clone-repo', async (_e, args: { parentPath: string; name: string; url: string }) => {
  const name = args.name.trim();
  const url = args.url.trim();
  if (!url) return { ok: false, error: 'Repository URL is required.' };
  if (!name) return { ok: false, error: 'Folder name is required.' };
  const resolved = path.resolve(args.parentPath, name);
  if (fs.existsSync(resolved)) {
    return { ok: false, error: `Already exists: ${resolved}` };
  }

  const { promise, cancel } = cloneRepo(args.parentPath, url, name, (chunk) => {
    sendToWindow('git:clone-progress', { chunk });
  });
  activeClone = { cancel };
  const result = await promise;
  activeClone = null;
  if (!result.ok) return { ok: false, error: result.error };

  lastRepoDir = args.parentPath;
  registerFolder(name, resolved);
  return { ok: true, state: getState() };
});

ipcMain.on('app:clone-repo-cancel', () => {
  activeClone?.cancel();
});

ipcMain.handle('app:remove-folder', (_e, args: { folderId: string }) => {
  const folder = findFolder(args.folderId);
  if (!folder) return { ok: false, error: 'Folder not found', state: getState() };
  for (const session of folder.sessions) session.kill();
  for (const bs of [...folder.browserSessions]) removeBrowserSession(bs);
  folder.omnisharp?.stop();
  const idx = folders.indexOf(folder);
  if (idx >= 0) folders.splice(idx, 1);
  persist();
  return { ok: true, state: getState() };
});

ipcMain.handle('app:set-folder-archived', (_e, args: { folderId: string; archived: boolean }) => {
  const folder = findFolder(args.folderId);
  if (!folder) return { ok: false, error: 'Folder not found', state: getState() };
  folder.archived = args.archived;
  persist();
  return { ok: true, state: getState() };
});

ipcMain.handle('app:reorder-folders', (_e, args: { orderedIds: string[] }) => {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const reordered = args.orderedIds.map((id) => byId.get(id)).filter((f): f is FolderState => !!f);
  for (const f of folders) {
    if (!reordered.includes(f)) reordered.push(f);
  }
  folders.length = 0;
  folders.push(...reordered);
  persist();
  return { ok: true, state: getState() };
});

// Shared by the app:create-session IPC handler and the web-driver's
// POST /folder/:id/session route, so a remotely-created session goes
// through the exact same folder lookup, command/shell defaulting, and
// persistence as one started from the desktop UI.
function createSessionInFolder(
  folderId: string,
  rawCommand: string,
  rawShell?: ShellType
): { ok: true; sessionId: string } | { ok: false; error: string } {
  const folder = findFolder(folderId);
  if (!folder) return { ok: false, error: 'Folder not found' };
  const command = rawCommand.trim() || 'claude';
  const shell = rawShell || folder.lastShell || defaultShell;
  folder.lastCommand = command;
  folder.lastShell = shell;
  persist();

  const result = createSessionForFolder(folder, command, shell);
  if ('error' in result) return { ok: false, error: result.error };

  return { ok: true, sessionId: result.id };
}

ipcMain.handle('app:create-session', (_e, args: { folderId: string; command: string; shell?: ShellType }) => {
  const result = createSessionInFolder(args.folderId, args.command, args.shell);
  if (!result.ok) return { ok: false, error: result.error, state: getState() };
  return { ok: true, state: getState(), sessionId: result.sessionId };
});

ipcMain.handle('app:create-browser-session', (_e, args: { folderId: string; url?: string }) => {
  const folder = findFolder(args.folderId);
  if (!folder) return { ok: false, error: 'Folder not found', state: getState() };
  const bs = createBrowserSessionForFolder(folder, args.url);
  return { ok: true, state: getState(), browserSessionId: bs.id };
});

ipcMain.handle('app:kill-browser-session', (_e, args: { id: string }) => {
  const bs = findBrowserSession(args.id);
  if (bs) removeBrowserSession(bs);
  return { ok: true, state: getState() };
});

ipcMain.handle('app:capture-browser-session', async (_e, args: { id: string }) => {
  const bs = findBrowserSession(args.id);
  if (!bs) return { ok: false, error: 'Browser session not found' };
  const png = await bs.capturePagePng();
  return { ok: true, dataBase64: png.toString('base64') };
});

ipcMain.handle('app:rename-browser-session', (_e, args: { id: string; name: string }) => {
  const bs = findBrowserSession(args.id);
  if (!bs) return { ok: false, error: 'Browser session not found', state: getState() };
  bs.rename(args.name);
  return { ok: true, state: getState() };
});

ipcMain.handle('app:browser-navigate', (_e, args: { id: string; url: string }) => {
  findBrowserSession(args.id)?.navigate(args.url);
  return { ok: true, state: getState() };
});

ipcMain.handle(
  'app:browser-nav',
  (_e, args: { id: string; action: 'back' | 'forward' | 'reload' | 'stop' }) => {
    const bs = findBrowserSession(args.id);
    if (bs) {
      if (args.action === 'back') bs.goBack();
      else if (args.action === 'forward') bs.goForward();
      else if (args.action === 'reload') bs.reload();
      else if (args.action === 'stop') bs.stop();
    }
    return { ok: true };
  }
);

// Sent continuously while a split divider or the sidebar is being dragged, so
// the embedded page's native view tracks the pane's on-screen rect in real
// time -- fire-and-forget (app:state already carries url/title/loading, this
// is purely geometry).
ipcMain.on('app:set-browser-bounds', (_e, args: { id: string; x: number; y: number; width: number; height: number }) => {
  findBrowserSession(args.id)?.setBounds(args);
});

ipcMain.handle('app:popup-menu', (_e, args: { items: { id: string; label: string }[] }) => {
  return new Promise<string | null>((resolve) => {
    let resolved = false;
    const template = args.items.map((item) => ({
      label: item.label,
      click: () => {
        resolved = true;
        resolve(item.id);
      },
    }));
    const menu = Menu.buildFromTemplate(template);
    menu.popup({
      window: win ?? undefined,
      callback: () => {
        if (!resolved) resolve(null);
      },
    });
  });
});

ipcMain.handle('app:get-session-buffer', (_e, args: { sessionId: string }) => ({
  buffer: findSession(args.sessionId)?.getBuffer() || '',
}));

ipcMain.handle('app:set-auto-resume', (_e, args: { enabled: boolean }) => {
  autoResumeEnabled = args.enabled;
  persist();
  return { ok: true, state: getState() };
});

ipcMain.handle('app:focus-session', (_e, args: { sessionId: string }) => {
  findSession(args.sessionId)?.focus();
  return { ok: true, state: getState() };
});

function killSessionById(sessionId: string): boolean {
  for (const folder of folders) {
    const idx = folder.sessions.findIndex((s) => s.id === sessionId);
    if (idx < 0) continue;
    folder.sessions[idx].kill();
    folder.sessions.splice(idx, 1);
    return true;
  }
  return false;
}

ipcMain.handle('app:kill-session', (_e, args: { sessionId: string }) => {
  killSessionById(args.sessionId);
  return { ok: true, state: getState() };
});

ipcMain.handle('app:rename-session', (_e, args: { sessionId: string; name: string }) => {
  const session = findSession(args.sessionId);
  if (!session) return { ok: false, error: 'Session not found', state: getState() };
  session.rename(args.name);
  return { ok: true, state: getState() };
});

ipcMain.on('session:write', (_e, args: { sessionId: string; data: string }) => {
  findSession(args.sessionId)?.write(args.data);
});

ipcMain.on('session:resize', (_e, args: { sessionId: string; cols: number; rows: number }) => {
  findSession(args.sessionId)?.resize(args.cols, args.rows);
});

ipcMain.handle('fs:list-dir', (_e, args: { dirPath: string }) => {
  try {
    const entries = fs
      .readdirSync(args.dirPath, { withFileTypes: true })
      .map((d) => ({ name: d.name, isDirectory: d.isDirectory() }))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    return { ok: true, entries };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

// Folder-scoped counterparts of fs:list-dir / fs:read-file below, used by
// the web-driver's GET /folder/:id/files and /folder/:id/file routes. A
// status is returned alongside ok:false so the route can tell "folder/path
// doesn't exist" (404) apart from "relPath escapes the folder root" (400).
function listFolderDirSafe(
  folderId: string,
  relPath: string
): { ok: true; entries: { name: string; isDirectory: boolean }[] } | { ok: false; status: number; error: string } {
  const folder = findFolder(folderId);
  if (!folder) return { ok: false, status: 404, error: 'Folder not found' };
  const resolved = resolveWithinFolder(folder, relPath);
  if (!resolved) return { ok: false, status: 400, error: 'Path escapes the folder root' };
  try {
    const entries = fs
      .readdirSync(resolved, { withFileTypes: true })
      .map((d) => ({ name: d.name, isDirectory: d.isDirectory() }))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    return { ok: true, entries };
  } catch (e) {
    return { ok: false, status: 404, error: (e as Error).message };
  }
}

function readFolderFileSafe(
  folderId: string,
  relPath: string
): { ok: true; content: string } | { ok: false; status: number; error: string } {
  const folder = findFolder(folderId);
  if (!folder) return { ok: false, status: 404, error: 'Folder not found' };
  const resolved = resolveWithinFolder(folder, relPath);
  if (!resolved) return { ok: false, status: 400, error: 'Path escapes the folder root' };
  try {
    const stat = fs.statSync(resolved);
    if (stat.size > 5 * 1024 * 1024) {
      return { ok: false, status: 400, error: 'File too large to preview (over 5MB).' };
    }
    return { ok: true, content: fs.readFileSync(resolved, 'utf8') };
  } catch (e) {
    return { ok: false, status: 404, error: (e as Error).message };
  }
}

ipcMain.handle('fs:read-file', (_e, args: { filePath: string }) => {
  try {
    const stat = fs.statSync(args.filePath);
    if (stat.size > 5 * 1024 * 1024) {
      return { ok: false, error: 'File too large to preview (over 5MB).' };
    }
    const content = fs.readFileSync(args.filePath, 'utf8');
    return { ok: true, content };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle('fs:search-files', (_e, args: { dirPath: string; query: string }) => {
  try {
    return { ok: true, results: searchFileNames(args.dirPath, args.query) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle(
  'fs:search-text',
  (_e, args: { dirPath: string; query: string; caseSensitive?: boolean }) => {
    try {
      return { ok: true, results: searchFileContents(args.dirPath, args.query, { caseSensitive: args.caseSensitive }) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
);

ipcMain.handle('clipboard:save-pasted-image', (_e, args: { data: Uint8Array; ext: string }) => {
  try {
    const filePath = savePastedImage(Buffer.from(args.data), args.ext);
    return { ok: true, filePath };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle('fs:open-external', (_e, args: { filePath: string }) => {
  shell.openPath(args.filePath);
  return { ok: true };
});

ipcMain.handle('fs:write-file', (_e, args: { filePath: string; content: string }) => {
  try {
    fs.writeFileSync(args.filePath, args.content, 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle('csharp:did-open', async (_e, args: { folderId: string; filePath: string; text: string }) => {
  const folder = findFolder(args.folderId);
  if (!folder) return { ok: false, error: 'Folder not found' };
  try {
    await getOrCreateOmniSharp(folder).didOpen(pathToFileUri(args.filePath), 'csharp', args.text);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

ipcMain.handle('csharp:did-change', async (_e, args: { folderId: string; filePath: string; text: string }) => {
  const folder = findFolder(args.folderId);
  if (!folder?.omnisharp) return { ok: false, error: 'Not started' };
  await folder.omnisharp.didChange(pathToFileUri(args.filePath), args.text);
  return { ok: true };
});

ipcMain.handle('csharp:did-close', async (_e, args: { folderId: string; filePath: string }) => {
  const folder = findFolder(args.folderId);
  if (!folder?.omnisharp) return { ok: true };
  await folder.omnisharp.didClose(pathToFileUri(args.filePath));
  return { ok: true };
});

ipcMain.handle(
  'csharp:definition',
  async (_e, args: { folderId: string; filePath: string; line: number; character: number }) => {
    const folder = findFolder(args.folderId);
    if (!folder) return { ok: false, error: 'Folder not found' };
    try {
      const server = getOrCreateOmniSharp(folder);
      const locations = await server.definition(pathToFileUri(args.filePath), {
        line: args.line,
        character: args.character,
      });
      return { ok: true, locations };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
);

ipcMain.handle(
  'csharp:references',
  async (_e, args: { folderId: string; filePath: string; line: number; character: number }) => {
    const folder = findFolder(args.folderId);
    if (!folder) return { ok: false, error: 'Folder not found' };
    try {
      const server = getOrCreateOmniSharp(folder);
      const locations = await server.references(pathToFileUri(args.filePath), {
        line: args.line,
        character: args.character,
      });
      return { ok: true, locations };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
);

ipcMain.handle('git:info', (_e, args: { dirPath: string }) => getGitInfo(args.dirPath));

ipcMain.handle('git:list-branches', (_e, args: { dirPath: string }) => listBranches(args.dirPath));

ipcMain.handle('git:checkout-branch', (_e, args: { dirPath: string; branch: string }) =>
  checkoutBranch(args.dirPath, args.branch)
);

ipcMain.handle('git:create-branch', (_e, args: { dirPath: string; name: string }) =>
  createBranch(args.dirPath, args.name)
);

ipcMain.handle('git:pull', (_e, args: { dirPath: string }) => gitPull(args.dirPath));

ipcMain.handle('git:push', (_e, args: { dirPath: string }) => gitPush(args.dirPath));

ipcMain.handle('git:status', (_e, args: { dirPath: string }) => getStatus(args.dirPath));

ipcMain.handle('git:stage', (_e, args: { dirPath: string; relPath: string }) => stageFile(args.dirPath, args.relPath));

ipcMain.handle('git:unstage', (_e, args: { dirPath: string; relPath: string }) =>
  unstageFile(args.dirPath, args.relPath)
);

ipcMain.handle('git:diff', async (_e, args: { dirPath: string; relPath: string; staged: boolean; untracked?: boolean }) => {
  const diff = await getDiff(args.dirPath, args.relPath, args.staged, args.untracked);
  return { ok: true, diff };
});

ipcMain.handle('git:commit', (_e, args: { dirPath: string; message: string }) => commitStaged(args.dirPath, args.message));

ipcMain.handle(
  'git:discard-file',
  (
    _e,
    args: {
      dirPath: string;
      relPath: string;
      worktreeStatus: GitFileStatusCode | null;
      indexStatus: GitFileStatusCode | null;
      origPath?: string;
    }
  ) => discardFile(args.dirPath, args.relPath, args.worktreeStatus, args.indexStatus, args.origPath)
);

ipcMain.handle('git:revert-hunk', (_e, args: { dirPath: string; relPath: string; patch: string; staged: boolean }) =>
  revertHunk(args.dirPath, args.relPath, args.patch, args.staged)
);

ipcMain.handle('app:list-ide-matches', (_e, args: { dirPath: string }) => ({
  matches: findIdeMatches(args.dirPath, ideRules),
}));

ipcMain.handle('app:launch-ide', (_e, args: { dirPath: string; ruleId: string; fileName: string | null }) => {
  const rule = ideRules.find((r) => r.id === args.ruleId);
  if (!rule) return { ok: false, error: 'Rule not found' };
  const plan = buildLaunchPlan(args.dirPath, rule, args.fileName);
  if (plan.mode === 'open') {
    shell.openPath(plan.target);
  } else {
    exec(plan.command, { cwd: plan.cwd }, (err) => {
      if (err) console.log(`[ide-launch] ${rule.label} failed: ${err.message}`);
    });
  }
  return { ok: true };
});

ipcMain.handle('app:get-ide-rules', () => ({ rules: ideRules, defaultShell, editorTheme }));

ipcMain.handle('app:save-ide-rules', (_e, args: { rules: IdeRuleConfig[]; defaultShell?: ShellType; editorTheme?: string }) => {
  ideRules = args.rules;
  if (args.defaultShell) defaultShell = args.defaultShell;
  if (args.editorTheme) editorTheme = args.editorTheme;
  persist();
  return { ok: true, rules: ideRules, defaultShell, editorTheme };
});

ipcMain.handle('app:get-info', () => ({
  version: app.getVersion(),
  platform: process.platform,
  osRelease: os.release(),
}));

ipcMain.handle('app:open-external-url', (_e, args: { url: string }) => {
  shell.openExternal(args.url);
  return { ok: true };
});

ipcMain.handle('app:toggle-web-driver', async (_e, args: { enabled: boolean }) => {
  if (!args.enabled) {
    if (webDriver) {
      await webDriver.stop();
      webDriver = null;
    }
    return { ok: true, enabled: false };
  }
  if (webDriver) {
    return {
      ok: true,
      enabled: true,
      port: webDriver.port,
      token: webDriver.token,
      lanAddress: getLanAddress(),
      tailscaleAddress: getTailscaleAddress(),
      tailscaleDnsName: await getTailscaleMagicDnsName(),
      hostname: os.hostname(),
    };
  }
  try {
    webDriver = await startWebDriver(
      {
        listState: getState,
        getSessionBuffer: (id) => findSession(id)?.getBuffer() ?? null,
        subscribeSessionData: (id, cb) => findSession(id)?.addDataListener(cb) ?? null,
        writeToSession: (id, data) => {
          const s = findSession(id);
          if (!s) return false;
          s.write(data);
          return true;
        },
        resizeSession: (id, cols, rows) => {
          const s = findSession(id);
          if (!s) return false;
          s.resize(cols, rows);
          return true;
        },
        renameSession: (id, name) => {
          const s = findSession(id);
          if (!s) return false;
          s.rename(name);
          pushState();
          return true;
        },
        listTrustedDevices: () => trustedDevices,
        addTrustedDevice: (device) => {
          trustedDevices.push(device);
          persist();
        },
        touchTrustedDevice,
        requestPairingApproval,
        createSession: (folderId, command, shell) => {
          const result = createSessionInFolder(folderId, command, shell as ShellType | undefined);
          if (result.ok) pushState();
          return result;
        },
        listFolderDir: listFolderDirSafe,
        readFolderFile: readFolderFileSafe,
      },
      WEB_DRIVER_PORT
    );
    return {
      ok: true,
      enabled: true,
      port: webDriver.port,
      token: webDriver.token,
      lanAddress: getLanAddress(),
      tailscaleAddress: getTailscaleAddress(),
      tailscaleDnsName: await getTailscaleMagicDnsName(),
      hostname: os.hostname(),
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
});

// Public Wi-Fi profiles block inbound mDNS/multicast discovery by default —
// that's a reasonable default (same profile also hardens file sharing etc.),
// so rather than ask the user to reclassify their whole network as Private,
// we request a narrow firewall exception scoped to this app's exe (TCP, for
// the web-driver HTTP/SSE port) and UDP 5353 (for its mDNS advertisement).
// Adding a firewall rule needs admin rights, so this triggers exactly one
// UAC consent prompt (a single elevated PowerShell running both netsh adds)
// — never attempted silently; the user sees and must approve the OS prompt.
ipcMain.handle('app:add-firewall-rule', async () => {
  if (!app.isPackaged) {
    return { ok: false, error: 'Only available in the installed app, not a dev run.' };
  }
  const exePath = process.execPath;
  const scriptPath = path.join(os.tmpdir(), `terminalapp-firewall-${Date.now()}.ps1`);
  const script = [
    `netsh advfirewall firewall add rule name="Folderminal (TCP)" dir=in action=allow program="${exePath}" protocol=TCP enable=yes profile=any`,
    `netsh advfirewall firewall add rule name="Folderminal (mDNS)" dir=in action=allow program="${exePath}" protocol=UDP localport=5353 enable=yes profile=any`,
  ].join('\r\n');
  fs.writeFileSync(scriptPath, script, 'utf8');

  const command =
    `Start-Process powershell -Verb RunAs -Wait -ArgumentList ` +
    `'-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath}'`;

  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', command],
      { timeout: 120_000 },
      (err, _stdout, stderr) => {
        try {
          fs.unlinkSync(scriptPath);
        } catch {
          // best-effort cleanup
        }
        if (err) {
          // Includes the user declining the UAC prompt, which PowerShell
          // surfaces as a non-zero exit from the outer Start-Process call.
          resolve({ ok: false, error: (stderr || err.message || 'Declined or failed').trim() });
          return;
        }
        resolve({ ok: true });
      }
    );
  });
});

ipcMain.handle('app:get-trusted-devices', () => ({ devices: trustedDevices }));

ipcMain.handle('app:revoke-trusted-device', (_e, args: { id: string }) => {
  trustedDevices = trustedDevices.filter((d) => d.id !== args.id);
  persist();
  return { ok: true, devices: trustedDevices };
});

ipcMain.handle('app:get-pasted-images', () => ({ images: listPastedImages() }));

ipcMain.handle('app:delete-pasted-image', (_e, args: { filePath: string }) => {
  const ok = deletePastedImage(args.filePath);
  return { ok, images: listPastedImages() };
});

ipcMain.handle('app:check-for-updates', async () => {
  if (!app.isPackaged) {
    return { status: 'dev' as const };
  }
  return new Promise<{ status: string; version?: string; message?: string; currentVersion?: string }>((resolve) => {
    const cleanup = () => {
      autoUpdater.removeListener('update-available', onAvailable);
      autoUpdater.removeListener('update-not-available', onNotAvailable);
      autoUpdater.removeListener('error', onError);
    };
    const onAvailable = (info: { version: string }) => {
      cleanup();
      resolve({ status: 'available', version: info.version });
    };
    const onNotAvailable = () => {
      cleanup();
      resolve({ status: 'not-available', currentVersion: app.getVersion() });
    };
    const onError = (err: Error) => {
      cleanup();
      resolve({ status: 'error', message: err.message });
    };
    autoUpdater.once('update-available', onAvailable);
    autoUpdater.once('update-not-available', onNotAvailable);
    autoUpdater.once('error', onError);
    autoUpdater.checkForUpdates().catch((err: Error) => {
      cleanup();
      resolve({ status: 'error', message: err.message });
    });
  });
});
