/**
 * The one place that picks a project's config store. Every project uses git
 * today; the `config_volume` flag switch lands here and nowhere else.
 */
import type { GitBackedProject } from '../git/types';
import { gitConfigSource, gitConfigWriter } from './git';
import type { ConfigSource, ConfigWriter } from './types';

export type {
  ConfigManifestAtOptions,
  ConfigManifestFile,
  ConfigManifestReadOptions,
  ConfigSource,
  ConfigWrite,
  ConfigWriteResult,
  ConfigWriter,
} from './types';

/** The reader of this project's config store. */
export function configSourceFor(project: GitBackedProject): ConfigSource {
  return gitConfigSource(project);
}

/** The writer of this project's config store. */
export function configWriterFor(project: GitBackedProject): ConfigWriter {
  return gitConfigWriter(project);
}
