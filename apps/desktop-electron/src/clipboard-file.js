// Put a file itself on the clipboard, so a paste in Finder, Explorer or an
// email takes the file and not its name. Electron turns `text/uri-list` into
// the file list of each system. The older GTK file managers on Linux (Xfce,
// Cinnamon, MATE) read their own format, so a copy there carries both.

const { pathToFileURL } = require('node:url');

async function copyFileToClipboard(file, { platform, clipboard, ClipboardItem }) {
  const { href } = pathToFileURL(file);
  const formats = { 'text/uri-list': href };
  if (platform === 'linux') {
    formats['electron application/osclipboard;format="x-special/gnome-copied-files"'] = `copy\n${href}`;
  }
  await clipboard.write([new ClipboardItem(formats)]);
}

module.exports = { copyFileToClipboard };
