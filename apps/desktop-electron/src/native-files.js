// Files the person takes out of Kortix: downloads, and copies made for the
// system (open in another app, copy, drag out, Quick Look, share).
//
// An agent's file lives in its cloud computer or in Drive, not on this disk.
// So the page names a file it made local, by an id only this module resolves:
//   - a download (`will-download`) gets an id when it starts;
//   - a staged copy (`stage`) gets one when the page hands over the bytes.
// The page never names a path. A page that could would open or reveal any
// file on this computer.

const { randomUUID } = require('node:crypto');
const path = require('node:path');

/** One staged copy, at most this large: it crosses IPC in one message. */
const MAX_STAGE_BYTES = 200 * 1024 * 1024;
/** Downloads the menus can still act on. The oldest leaves first. */
const MAX_RECORDS = 200;
/** What the page said about its next download is dropped after this long. */
const EXPECT_TTL_MS = 2 * 60_000;
/** The red taskbar bar of a failed download (Windows) stays this long. */
const ERROR_BAR_MS = 4_000;

/**
 * Types the system runs instead of showing. Kortix never opens one: an agent
 * wrote the file, and one click must not run it. It is shown in its folder.
 */
const RUNNABLE = new Set(
  (
    'app action appimage appref-ms bash bat bin cmd com command cpl csh deb desktop dmg exe fish gadget hta inetloc fileloc ' +
    'inf iso jar js jse ksh lnk mobileconfig mpkg msc msi msix msp osx out pif pkg prefpane ps1 psm1 py rb reg rpm run scf scpt scptd ' +
    'scr sh terminal tool url vb vbe vbs webloc wflow workflow wsf wsh zsh'
  ).split(' '),
);

/** Whether opening this file runs something. A file with no extension may be a program. */
function runsWhenOpened(fileName) {
  const extension = path.extname(fileName).slice(1).toLowerCase();
  return extension === '' || RUNNABLE.has(extension);
}

/** A name that stays inside its folder on every system. */
function safeName(name) {
  const cleaned = String(name ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(-180);
  return cleaned || 'file';
}

/** `q3.pdf`, then `q3 (1).pdf`, as a browser names a second download. */
function freePath(dir, name, exists) {
  const { name: base, ext } = path.parse(name);
  for (let n = 0; ; n += 1) {
    const candidate = path.join(dir, n === 0 ? name : `${base} (${n})${ext}`);
    if (!exists(candidate)) return candidate;
  }
}

/** The app icon's bar for the running downloads: 0…1, above 1 = busy with no known end, -1 = none. */
function progressValue(active) {
  if (active.length === 0) return -1;
  if (active.some((item) => !(item.total > 0))) return 2;
  const total = active.reduce((sum, item) => sum + item.total, 0);
  const received = active.reduce((sum, item) => sum + item.received, 0);
  return Math.min(1, received / total);
}

/**
 * @param {{
 *   platform: NodeJS.Platform,
 *   app: Electron.App,
 *   shell: Electron.Shell,
 *   clipboard: Electron.Clipboard,
 *   fs: typeof import('node:fs'),
 *   fileIcon: (filePath: string) => Promise<Electron.NativeImage>,
 *   popupShare?: (filePath: string, window: Electron.BrowserWindow) => void,
 *   getWindow: () => Electron.BrowserWindow | null,
 *   now?: () => number,
 * }} deps
 */
function createNativeFiles({ platform, app, shell, clipboard, fs, fileIcon, popupShare, getWindow, now = Date.now }) {
  const mac = platform === 'darwin';
  /** @type {Map<string, { path: string, name: string }>} */
  const files = new Map();
  const active = new Set();
  /** What the page said about its next downloads, oldest first. */
  let expected = [];
  /** Page downloads still reading their bytes from Kortix: the bar shows before the file starts. */
  let reading = 0;
  const stageRoot = path.join(app.getPath('temp'), `kortix-files-${process.pid}`);

  function remember(id, record) {
    files.set(id, record);
    if (files.size <= MAX_RECORDS) return;
    const [oldest] = files.keys();
    files.delete(oldest);
  }

  /** The file behind an id, or an error the page shows. It can be gone: the person moved it. */
  function resolve(id) {
    const file = files.get(String(id ?? ''));
    if (!file) throw new Error('This file is not on this computer.');
    if (!fs.existsSync(file.path)) throw new Error(`${file.name} was moved or deleted.`);
    return file;
  }

  function window() {
    const win = getWindow();
    return win && !win.isDestroyed() ? win : null;
  }

  function showProgress() {
    const value = active.size ? progressValue([...active]) : reading > 0 ? 2 : -1;
    window()?.setProgressBar(value);
  }

  /** Windows: the taskbar button turns red for a moment, and says a download failed. */
  function showFailure() {
    const win = window();
    if (platform !== 'win32' || !win) return;
    win.setProgressBar(1, { mode: 'error' });
    setTimeout(showProgress, ERROR_BAR_MS).unref?.();
  }

  function emit(event) {
    window()?.webContents.send('kortix:download', event);
  }

  /** `session.on('will-download')`. */
  function onWillDownload(_event, item) {
    const id = randomUUID();
    const at = now();
    expected = expected.filter((entry) => at - entry.at < EXPECT_TTL_MS);
    const hint = expected.shift() ?? null;
    const name = safeName(item.getFilename());
    if (hint?.saveAs) {
      // No save path: Electron opens the system's save window.
      item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), name) });
    } else {
      item.setSavePath(freePath(app.getPath('downloads'), name, (file) => fs.existsSync(file)));
    }
    const progress = { received: 0, total: item.getTotalBytes() };
    active.add(progress);
    showProgress();
    item.on('updated', () => {
      progress.received = item.getReceivedBytes();
      progress.total = item.getTotalBytes();
      showProgress();
    });
    item.once('done', (_done, state) => {
      active.delete(progress);
      showProgress();
      const key = hint?.key ?? null;
      if (state === 'completed') {
        const savedPath = item.getSavePath();
        const savedName = path.basename(savedPath);
        remember(id, { path: savedPath, name: savedName });
        // The Downloads stack in the Dock bounces, as after a browser download.
        if (mac) app.dock?.downloadFinished(savedPath);
        emit({ id, key, name: savedName, state, canOpen: !runsWhenOpened(savedName) });
        return;
      }
      if (state !== 'cancelled') showFailure();
      emit({ id, key, name, state: state === 'cancelled' ? 'cancelled' : 'failed', canOpen: false });
    });
  }

  /** Say what the next download is: `key` names the file for the page, `saveAs` asks where to save it. */
  function expect({ key, saveAs } = {}) {
    expected.push({ key: typeof key === 'string' ? key.slice(0, 2_000) : null, saveAs: saveAs === true, at: now() });
    expected = expected.slice(-20);
    return null;
  }

  /** Keep a private copy of bytes the page read. Resolves `{ id, name, canOpen }`. */
  async function stage({ name, bytes } = {}) {
    if (!(bytes instanceof Uint8Array)) throw new Error('No file content.');
    if (bytes.byteLength > MAX_STAGE_BYTES) throw new Error('This file is too large. Download it instead.');
    const id = randomUUID();
    const fileName = safeName(name);
    const dir = path.join(stageRoot, id);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, fileName);
    await fs.promises.writeFile(filePath, bytes, { mode: 0o600 });
    remember(id, { path: filePath, name: fileName });
    return { id, name: fileName, canOpen: !runsWhenOpened(fileName) };
  }

  /** Open in the system's app for it. A runnable type is shown in its folder instead. */
  async function open(id) {
    const file = resolve(id);
    if (runsWhenOpened(file.name)) {
      shell.showItemInFolder(file.path);
      return { opened: false };
    }
    const error = await shell.openPath(file.path);
    if (error) throw new Error(error);
    return { opened: true };
  }

  const commands = {
    file_expect_download: expect,
    file_reading: ({ active: on } = {}) => {
      reading = Math.max(0, reading + (on === true ? 1 : -1));
      showProgress();
      return null;
    },
    file_stage: stage,
    file_open: ({ id } = {}) => open(id),
    file_reveal: ({ id } = {}) => {
      shell.showItemInFolder(resolve(id).path);
      return null;
    },
    file_copy_path: ({ id } = {}) => {
      clipboard.writeText(resolve(id).path);
      return null;
    },
    /** The file itself on the clipboard: paste it into Finder or an email. macOS only. */
    file_copy: ({ id } = {}) => {
      if (!mac) throw new Error('Copying a file is available on macOS only.');
      const { href } = require('node:url').pathToFileURL(resolve(id).path);
      clipboard.writeBuffer('public.file-url', Buffer.from(href, 'utf8'));
      return null;
    },
    file_quick_look: ({ id } = {}) => {
      if (!mac) throw new Error('Quick Look is available on macOS only.');
      const file = resolve(id);
      window()?.previewFile(file.path, file.name);
      return null;
    },
    file_share: ({ id } = {}) => {
      if (!mac || !popupShare) throw new Error('The Share menu is available on macOS only.');
      const win = window();
      if (win) popupShare(resolve(id).path, win);
      return null;
    },
    /** Hand the drag to the system, so the file drops on the desktop, a folder or an email. */
    file_drag: async ({ id } = {}, webContents) => {
      const file = resolve(id).path;
      const icon = await fileIcon(file);
      webContents.startDrag({ file, icon });
      return null;
    },
  };

  return {
    onWillDownload,
    handles: (cmd) => Object.hasOwn(commands, cmd),
    invoke: (cmd, args, webContents) => commands[cmd](args ?? {}, webContents),
    /** Remove this run's private copies. */
    dispose() {
      try {
        fs.rmSync(stageRoot, { recursive: true, force: true });
      } catch {
        /* the system clears its temp folder */
      }
    },
  };
}

module.exports = { createNativeFiles, freePath, progressValue, runsWhenOpened, safeName };
