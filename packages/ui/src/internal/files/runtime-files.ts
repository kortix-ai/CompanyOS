/**
 * Runtime file API — re-export of the SDK's workspace file client.
 *
 * The daemon `/file` + `/find` data operations now live in `@kortix/sdk`
 * (one owner, shared by every host). This module only adds the browser-only
 * download helpers (DOM + JSZip), which consume the SDK's data ops.
 */
import {
  readSessionDriveBlob,
  readSessionDriveContent,
  sessionDriveFileFor,
} from './session-drive-files';
import {
  computerStarted,
  pathTaken,
  type SessionWorkspaceVolume,
  deleteVolumeFile,
  listVolumeFolder,
  makeVolumeFolder,
  moveVolumeFile,
  readVolumeBlob,
  readVolumeContent,
  saveVolumeFile,
  uploadVolumeFile,
  volumeForRead,
  volumeForWrite,
  WorkspaceVolumeBusyError,
  WorkspaceVolumeTooLargeError,
  writeVolumeFile,
} from './session-workspace-volume';
import {
  ApiError,
  copyFile as copySandboxFile,
  createFile as createSandboxFile,
  deleteFile as deleteSandboxFile,
  FileExistsError,
  type FileNode,
  listFiles as listSandboxFiles,
  mkdir as mkdirSandbox,
  readBlob as readSandboxBlob,
  readFile as readSandboxFile,
  renameFile as renameSandboxFile,
  toSandboxAbsolutePath,
  type UploadFileOptions,
  type UploadResult,
  uploadFile as uploadSandboxFile,
  type WriteFileResult,
  writeFile as writeSandboxFile,
} from '@kortix/sdk';
import { readRuntimeFileWithRetry } from './runtime-file-read';
import type { FileContent } from './types';

// Data operations — single source of truth in the SDK. Aliased to the names the
// file panel components already import.
export {
  findFiles,
  findText,
  getCurrentProject,
  getFileStatus,
  getServerHealth,
  isServerReachable,
  isUnderSandboxRoot,
  SANDBOX_FS_ROOTS,
  toDaemonPath,
  toSandboxAbsolutePath,
  toWorkspaceRelative,
} from '@kortix/sdk';
export type { UploadResult } from '@kortix/sdk';

// A file under one of the open session's drive mounts (`/drives/me/…`) is read
// through the drive API: the box daemon serves only the workspace. See
// `packages/ui/src/internal/files/session-drive-files`. An explicit `baseUrl` names one
// session's runtime, so it reads from that box as asked.
//
// A /workspace file of the open session goes through its Workspace Volume
// for all reads and for writes while its computer does not run. While it
// runs, writes go through the box (`session-workspace-volume`).

/** The largest file one volume write carries (the API's request cap); a larger one goes through the box. */
const VOLUME_WRITE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * `write` through the volume while the computer does not run, `box` while it
 * runs. A stopped computer whose volume takes no writes yet refuses
 * ({@link WorkspaceVolumeBusyError}): a write through the box would wake it.
 * A volume write the API refuses because the computer started meanwhile goes
 * through the box; one it refuses for any other state refuses the same way.
 * `write` null: the volume cannot carry this write (over 64 MiB): the box
 * while it runs, else refused ({@link WorkspaceVolumeTooLargeError}).
 */
async function viaVolumeOrBox<T>(path: string, write: ((volume: SessionWorkspaceVolume) => Promise<T>) | null, box: (() => Promise<T>) | null): Promise<T> {
  const target = await volumeForWrite(path);
  if (target === 'box') return boxOrReload(box);
  if (target === 'busy') throw new WorkspaceVolumeBusyError();
  if (!write) throw new WorkspaceVolumeTooLargeError();
  try {
    return await write(target);
  } catch (error) {
    if (!computerStarted(error)) throw error;
    if ((await volumeForWrite(path)) === 'box') return boxOrReload(box);
    throw new WorkspaceVolumeBusyError();
  }
}

/** The box write, or, for a write the box cannot carry (`null`: a conditional save on a version read from the volume), a refusal to reload. */
function boxOrReload<T>(box: (() => Promise<T>) | null): Promise<T> {
  if (box) return box();
  throw new ApiError('The computer started since you opened this file, and it may have changed. Reload the file, then save again.', {
    status: 409,
    code: 'file_changed',
  });
}

/**
 * Read through the session's Workspace Volume, whatever its computer does: the
 * API commits a running computer's writes before the read. Through the box only
 * for a path outside /workspace or a session confirmed to have no volume.
 * An explicit `baseUrl` reads that box.
 */
async function readVia<T>(path: string, baseUrl: string | undefined, fromVolume: (volume: SessionWorkspaceVolume) => Promise<T>, fromBox: () => Promise<T>): Promise<T> {
  if (baseUrl) return fromBox();
  const volume = await volumeForRead(path);
  return volume ? fromVolume(volume) : fromBox();
}

/** One folder level. */
export async function listFiles(dirPath: string, baseUrl?: string): Promise<FileNode[]> {
  return readVia(dirPath, baseUrl, (v) => listVolumeFolder(v, dirPath), () => listSandboxFiles(dirPath, baseUrl));
}

/** Read a file's content (text, or base64 for binaries). */
export async function readFile(filePath: string, baseUrl?: string): Promise<FileContent> {
  const drive = baseUrl ? null : await sessionDriveFileFor(filePath);
  if (drive) return readSessionDriveContent(drive);
  return readVia(filePath, baseUrl, (v) => readVolumeContent(v, filePath), () => readSandboxFile(filePath, baseUrl));
}

/** Read a file as a Blob. `signal` aborts the download. */
export async function readFileAsBlob(filePath: string, baseUrl?: string, signal?: AbortSignal): Promise<Blob> {
  const drive = baseUrl ? null : await sessionDriveFileFor(filePath);
  if (drive) return readSessionDriveBlob(drive, signal);
  return readVia(filePath, baseUrl, (v) => readVolumeBlob(v, filePath, signal), () => readSandboxBlob(filePath, baseUrl, signal));
}

/** Upload into `targetPath` (/workspace by default), never over an existing file. */
export async function uploadFile(file: File | Blob, targetPath?: string, filename?: string, options?: UploadFileOptions): Promise<UploadResult[]> {
  const dir = targetPath || '/workspace';
  const name = filename || (file instanceof File ? file.name : '');
  const viaVolume = name && file.size <= VOLUME_WRITE_MAX_BYTES ? async (v: SessionWorkspaceVolume) => {
    const landed = await uploadVolumeFile(v, dir, name, file);
    try {
      options?.onProgress?.({ loadedBytes: file.size, totalBytes: file.size });
    } catch {
      // A host's progress callback never turns a landed upload into a failure (the SDK's rule).
    }
    return [landed];
  } : null;
  return viaVolumeOrBox(dir, viaVolume, () => uploadSandboxFile(file, targetPath, filename, options));
}

/** Write `content` to the exact `filePath`, replacing a file there. */
export async function writeFile(filePath: string, content: Blob | File): Promise<WriteFileResult> {
  const viaVolume = content.size <= VOLUME_WRITE_MAX_BYTES ? async (v: SessionWorkspaceVolume) => {
    const written = await writeVolumeFile(v, filePath, content, true);
    return { path: written.path, bytes: written.size };
  } : null;
  return viaVolumeOrBox(filePath, viaVolume, () => writeSandboxFile(filePath, content));
}

/**
 * Save an edit over the exact `filePath`. Through the volume, only while the
 * file is still at `revision` (the version the text was read at, or the one of
 * the Blob a binary editor's draft was made from, `volumeBlobVersion`): a file
 * changed since answers 409 `file_changed` and nothing is overwritten. A save
 * with a `revision` never falls back to the box, whose write cannot carry the
 * condition: a computer that started since the read answers 409 `file_changed`
 * (reload, then save). Without one, through the box while it runs, as
 * `writeFile` does. `overwriteOnBox`: a draft opened while the computer ran
 * (its editor always wrote over the box's file) still overwrites through the
 * box while it runs; through the volume it keeps its condition. A volume save
 * answers the version it wrote (`revision`).
 */
export async function saveFile(filePath: string, content: Blob | File, revision?: string, opts: { overwriteOnBox?: boolean } = {}): Promise<WriteFileResult & { revision?: string }> {
  const viaVolume = content.size <= VOLUME_WRITE_MAX_BYTES ? async (v: SessionWorkspaceVolume) => {
    const saved = await saveVolumeFile(v, filePath, content, revision);
    return { path: saved.path, bytes: saved.size, ...(saved.revision ? { revision: saved.revision } : {}) };
  } : null;
  return viaVolumeOrBox(filePath, viaVolume, revision && !opts.overwriteOnBox ? null : () => writeSandboxFile(filePath, content));
}

/** Create an empty file; throws `FileExistsError` when anything is at the path. */
export async function createFile(filePath: string): Promise<UploadResult[]> {
  return viaVolumeOrBox(filePath, async (v) => {
    try {
      return [await writeVolumeFile(v, filePath, new Blob([]), false)];
    } catch (error) {
      if (pathTaken(error)) throw new FileExistsError(toSandboxAbsolutePath(filePath));
      throw error;
    }
  }, () => createSandboxFile(filePath));
}

/** Copy a file beside `destPath`, never over an existing file. */
export async function copyFile(sourcePath: string, destPath: string): Promise<UploadResult[]> {
  const slash = destPath.lastIndexOf('/');
  return viaVolumeOrBox(destPath, async (v) => [await uploadVolumeFile(v, destPath.slice(0, slash) || '/workspace', destPath.slice(slash + 1), await readFileAsBlob(sourcePath))],
    () => copySandboxFile(sourcePath, destPath));
}

/** Delete a file, or a folder with everything in it. */
export async function deleteFile(filePath: string): Promise<boolean> {
  return viaVolumeOrBox(filePath, (v) => deleteVolumeFile(v, filePath), () => deleteSandboxFile(filePath));
}

/** Create a folder, with any missing parents. */
export async function mkdirFile(dirPath: string): Promise<boolean> {
  return viaVolumeOrBox(dirPath, (v) => makeVolumeFolder(v, dirPath), () => mkdirSandbox(dirPath));
}

/** Rename or move. Through the volume an existing destination is refused (409); through the box it is replaced. */
export async function renameFile(from: string, to: string): Promise<boolean> {
  return viaVolumeOrBox(from, (v) => moveVolumeFile(v, from, to), () => renameSandboxFile(from, to));
}

// ── browser-only helpers (DOM/JSZip) — not data-layer, stay in the host UI ──

// JSZip (~100 KB) loads only when a zip download starts. A static import put it
// in every route: session-browser-store → kortix-computer-store → this file.
async function createZip() {
  const { default: JSZip } = await import('jszip');
  return new JSZip();
}

/** Download a single file to the user's machine. */
export async function downloadFile(filePath: string, fileName?: string): Promise<void> {
  const blob = await readRuntimeFileWithRetry(filePath, () => readFileAsBlob(filePath));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName || filePath.split('/').pop() || 'download';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Recursively collect absolute file paths under a directory. */
async function listAllFilesRecursive(dirPath: string): Promise<string[]> {
  const entries = await listFiles(dirPath);
  const results = await Promise.all(
    entries.map(async (entry) => {
      if (entry.type === 'file') return [entry.path];
      if (entry.type === 'directory') return listAllFilesRecursive(entry.path);
      return [];
    }),
  );
  return results.flat();
}

/** Characters Windows Explorer's extractor (and NTFS itself) refuses in a
 * filename — most notably `:`, which turns "Pitch: intro.pptx" into a
 * silently-truncated or failed extraction on Windows even though macOS/Linux
 * accept it fine. Replaced with '-' before dedup so the zip is extractable
 * cross-platform, not just on the OS the agent happened to build it on. */
const UNSAFE_ZIP_NAME_CHARS = /[:\\/<>|?*"]/g;

/** Zip entry names must be unique; outputs often share basenames across dirs
 * (`report.md` from two different tool calls). Collisions get a `-2`, `-3`, …
 * suffix inserted before the extension, so the file stays recognizable. */
export function uniqueZipNames(names: string[]): string[] {
  const used = new Map<string, number>();
  return names.map((rawName) => {
    const name = rawName.replace(UNSAFE_ZIP_NAME_CHARS, '-');
    const count = (used.get(name) ?? 0) + 1;
    used.set(name, count);
    if (count === 1) return name;
    const dot = name.lastIndexOf('.');
    return dot > 0 ? `${name.slice(0, dot)}-${count}${name.slice(dot)}` : `${name}-${count}`;
  });
}

/** Download a specific set of files as one zip (W15) — outputs are scattered
 * paths across the sandbox, not one directory, so `downloadDirectory` doesn't
 * fit: there is no common root to walk. */
export async function downloadFilesAsZip(
  files: Array<{ path: string; name: string }>,
  zipName: string,
): Promise<void> {
  const zip = await createZip();
  const names = uniqueZipNames(files.map((f) => f.name));
  await Promise.all(
    files.map(async (f, i) =>
      zip.file(names[i], await readRuntimeFileWithRetry(f.path, () => readFileAsBlob(f.path))),
    ),
  );
  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${zipName || 'outputs'}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Download a directory as a zip (recursively bundled). */
export async function downloadDirectory(
  dirPath: string,
  dirName?: string,
  onProgress?: (progress: number) => void,
): Promise<void> {
  const zip = await createZip();
  const name = dirName || dirPath.split('/').filter(Boolean).pop() || 'directory';
  const allFiles = await listAllFilesRecursive(dirPath);

  if (allFiles.length === 0) {
    zip.file('.gitkeep', '');
  } else {
    let done = 0;
    await Promise.all(
      allFiles.map(async (filePath) => {
        const relativePath = filePath.startsWith(dirPath + '/')
          ? filePath.slice(dirPath.length + 1)
          : filePath.split('/').pop() || filePath;
        zip.file(relativePath, await readRuntimeFileWithRetry(filePath, () => readFileAsBlob(filePath)));
        done++;
        onProgress?.(done / allFiles.length);
      }),
    );
  }

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
