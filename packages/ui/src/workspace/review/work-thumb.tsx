'use client';

import type { ApiReviewFile } from '@kortix/sdk';
import { FileThumbnail } from '../../files/project/components/file-thumbnail';
import { ProjectFilesProvider } from '../../files/project/context';
import { FileExplorerSourceProvider } from '../../files/project/explorer-source';
import { gitRefExplorerSource } from '../../files/project/git-ref-explorer-source';

/** A small picture of one reviewed file at its exact version. Fills its positioned parent and takes no input. */
export function WorkThumb({ projectId, file }: { projectId: string; file: ApiReviewFile }) {
  return (
    <span inert className="absolute inset-0 block text-left">
      <ProjectFilesProvider value={{ projectId, ref: file.ref }}>
        <FileExplorerSourceProvider value={gitRefExplorerSource}>
          <FileThumbnail
            filePath={file.path}
            fileName={file.path.slice(file.path.lastIndexOf('/') + 1)}
            className="size-full rounded-none"
          />
        </FileExplorerSourceProvider>
      </ProjectFilesProvider>
    </span>
  );
}
