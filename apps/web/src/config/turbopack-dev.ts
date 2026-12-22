/**
 * Turbopack settings of `next dev` alone; `next build` gets none of them.
 *
 * Server rendering compiled every `import()` target together with the page that names it. With
 * `turbopackLazyDynamicImportsSSR` a target compiles when the server first reaches it. `workerThreads` runs the
 * PostCSS and webpack loaders inside the server instead of in a pool of ~8 Node processes
 * (Next falls back to processes on Node 24.13.1 and later). The `dev` script also
 * caps the compiler at 4 threads, because the peak grows with the thread count.
 *
 * Do not add the client flag `turbopackLazyDynamicImports` before Next fixes it: on 16.5.3 two routes that share a
 * lazy target write the same chunk and Turbopack panics ("gave up applying effects after 4 retries", 9 log lines in
 * 6 restarts; none without the flag). It did not lower the peak further.
 *
 * `KORTIX_TURBOPACK_LAZY=off` restores the upstream defaults.
 */
export function turbopackDevSettings(isDevServer: boolean, raw = process.env.KORTIX_TURBOPACK_LAZY) {
  if (!isDevServer || raw === 'off' || raw === 'false') return {};
  if (raw && raw !== 'on' && raw !== 'true') {
    console.warn(`[next.config.ts] Ignoring KORTIX_TURBOPACK_LAZY=${JSON.stringify(raw)}: expected 'on' or 'off'. Using 'on'.`);
  }
  return { turbopackLazyDynamicImportsSSR: true, turbopackPluginRuntimeStrategy: 'workerThreads' } as const;
}
