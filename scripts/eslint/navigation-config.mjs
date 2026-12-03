// The navigation contract runs only its two rules, not the unrelated web lint
// rules (including React Compiler and import-graph checks).
import { sharedConfig } from './shared-config.mjs';

export default sharedConfig.map((config) => ({
  ...config,
  rules: Object.fromEntries(
    Object.entries(config.rules ?? {}).filter(([name]) =>
      [
        'nav-contract/no-router-push-for-static-href',
        '@next/next/no-location-assign-relative-destination',
      ].includes(name),
    ),
  ),
}));
