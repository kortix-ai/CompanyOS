// Renderer recovery policy for the desktop shell — pure, no Electron.
//
// When the main window's renderer process dies, the window keeps its
// background colour and nothing else: no page, no script, no in-app exit.
// main.js asks this module whether to offer Reload.

/**
 * Whether a `render-process-gone` event left the window without a page.
 * Everything except a clean exit does: crashed, killed, oom, abnormal-exit,
 * launch-failed, integrity-failure. Missing details recover too — an empty
 * window is the worse mistake.
 *
 * @param {{ reason?: string } | undefined} details
 */
function rendererGoneNeedsRecovery(details) {
  return details?.reason !== 'clean-exit';
}

/**
 * What the crash report says. Electron gives a page that ran out of JavaScript
 * memory `crashed (exit 5)`, the same pair as a fatal engine check, so the
 * page's last heap reading (0 to 1, sent by preload.js) tells them apart.
 *
 * @param {{ reason?: string, exitCode?: number } | undefined} details
 * @param {unknown} heapUse
 */
function rendererGoneDetail(details, heapUse) {
  const exit = `${details?.reason || 'unknown'} (exit ${details?.exitCode ?? 'unknown'})`;
  return Number.isFinite(heapUse) ? `${exit}, JS heap ${Math.round(heapUse * 100)}% full` : exit;
}

module.exports = { rendererGoneDetail, rendererGoneNeedsRecovery };
