/**
 * Turbopack settings of `next dev` alone; `next build` gets none of them.
 *
 * `next dev` compiled every client `import()` target together with the page that names it, and the root layout
 * reaches most of the app: `/auth` needs 1,525 client modules and compiled 9,892. With the lazy flags a target
 * compiles when the browser first asks for it. `workerThreads` runs the PostCSS and webpack loaders inside the
 * server instead of in a pool of ~8 Node processes.
 *
 * Measured on a 24 GB Mac (2026-12-22, cold cache, four signed-in pages, `footprint` of the whole process tree),
 * together with TURBO_TASKS_AVAILABLE_PARALLELISM=4 from the `dev` script:
 *   before  8.6 GB peak, 217 s until the four pages were ready
 *   after   5.4 GB peak, 97 s
 *
 * `KORTIX_TURBOPACK_LAZY=off` restores the upstream defaults.
 */
export function turbopackDevSettings(isDevServer: boolean, raw = process.env.KORTIX_TURBOPACK_LAZY) {
  if (!isDevServer || raw === 'off' || raw === 'false') return {};
  if (raw && raw !== 'on' && raw !== 'true') {
    console.warn(`[next.config.ts] Ignoring KORTIX_TURBOPACK_LAZY=${JSON.stringify(raw)}: expected 'on' or 'off'. Using 'on'.`);
  }
  return {
    turbopackLazyDynamicImports: true,
    turbopackLazyDynamicImportsSSR: true,
    turbopackPluginRuntimeStrategy: 'workerThreads',
  } as const;
}
