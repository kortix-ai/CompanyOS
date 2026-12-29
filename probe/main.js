// Throwaway: the shell's own copy command on a real desktop.
const { app, clipboard, ClipboardItem } = require('electron');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { copyFileToClipboard } = require('../apps/desktop-electron/src/clipboard-file.js');
app.whenReady().then(async () => {
  console.log('electron', process.versions.electron, 'chrome', process.versions.chrome, process.platform, os.release());
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kx ')), "q3 plan's ü.txt");
  fs.writeFileSync(file, 'copied');
  await copyFileToClipboard(file, { platform: process.platform, clipboard, ClipboardItem });
  fs.writeFileSync(path.join(__dirname, 'copied.txt'), file);
  console.log('copied', file);
  setTimeout(() => app.exit(0), 1500);
}).catch((e) => { console.log('FAILED', e); app.exit(1); });
