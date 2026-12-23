---
title: One tree — the workspace repository is one tree on the config volume, Google Drive style, no /Project
status: in progress (started 2026-12-23); P0 measured, P1, P3, P5, P6 and the API half of P7 built behind `config_one_tree` (off everywhere)
owner: Dimitrije; canonical branch `one-tree-config`
updated: 2026-12-23
---

# One tree

## Problem

- On the config volume, the workspace repository is split in two: config paths on the
  config volume (`/Config`), every other path copied to a Drive folder (`/Project`;
  Config Volume Plan P6.1). People do not understand what `/Project` is for.
- `/Project` reaches a session as a mount. A mount shows a whole folder, so an agent's
  access to repository files outside config is per folder, never per file. Platinum has
  no single-file or filtered mounts (drive-access AD23) and a box has at most 8 mounts
  (AD25).
- With `path_access` off, nobody can share `/Project`, and the Member role has no
  `project.file.read`, so members see nothing in it.

## Decisions (owner, 2026-12-23)

- **One tree.** Every file of the repository lives on the config volume at its
  repository path, as in git. There is no `/Project`.
- **Access as Google Drive.** Share a file or a folder with a person, a team or an agent
  at Can view, Can edit or Can manage. Access inherits down the tree and only adds. No
  deny rule. This is the model config already has (`pathLevel`, drive-access plan); it
  now covers every file.
- **Memory, for now,** stays a mounted Drive folder, moved from `/Project/Memory` to
  `/Memory`. Later it may join the tree, once a memory-only change reloads no session
  and agents may save memory without review.
- **Behind one flag,** `config_one_tree` (operator only, hidden, requires
  `path_access`, which requires `config_volume`). Off, nothing changes.

## P0: measured (prod, the internal company workspace, 2026-12-23)

| | Files | Raw | gzip |
|---|---|---|---|
| Config paths | 1,169 | ~16 MB | 6.5 MiB |
| `/Project` | 6,835 | 58 MB (90 % text) | ~10–14 MiB (estimate) |
| `/Project/Memory` | 20 | 0.4 MB | |

- `kortix config pull` of the 1,169 config files took 5 min 4 s (paced reads).
- A release is verified file by file at boot: 812 ms at 1,303 files (2026-10-30), so a
  full tree (~8,000 files) in the release would add seconds to every boot and a reload
  to every app edit.

Consequence: **repository files enter the volume, but not the config release.** The
release keeps the runtime's config paths only. The other files reach a session by a
separate path (P2).

## Design

### Path classes (`config-source/config-paths.ts`)

Today a path is config (`manifest`, `convention`, `reference`, `closure`), content
(`memory/`, `apps/<slug>/`), or neither (goes to `/Project`). With `config_one_tree`:

- `memory/…` is the only content (it moves to `/Memory`, P3).
- Every other path is on the volume. A path with no config class gets the class
  `tree`: stored, versioned, shared and synced like config, but no config reader reads
  it and the release does not ship it.
- `isRuntimeConfigPath` (the four old classes) decides what the release and the
  compiled config read. `isConfigPath` (any class) decides what the volume holds.

### P2: how a session gets the tree

- The runtime still loads config from the release (`/opt/kortix/config/<release_id>`).
- New: the daemon keeps a **writable copy** of the session's view at `/workspace`:
  every file of the tree its agent may read (per file, `pathLevel`), config included.
  - Boot: one archive of the view at the release's version (API route, cached in the
    store by view key and version), unpacked in the background; session readiness does
    not wait for it.
  - Turn start: when the head moved, the daemon applies the changes in its view to every
    file it has not changed itself.
  - Turn end, and `kortix config push` with no folder: the files changed since the
    baseline go through `POST /config/changes` on the baseline version. 200: new
    baseline. 409 `config_conflict`: the server's copy is written, the agent's kept as
    `<path>.mine`, the agent is told. 202 held: kept locally, the agent and the person
    are told.
  - Never saved: paths `.gitignore` ignores, `node_modules/`, and anything over the
    per-change bounds (500 paths, 25 MiB): the agent is told.
- Memory: `/Memory` mounted and bound at `/workspace/memory`, as today.

### P1 rules worth knowing

- The import leaves a `tree` file in git, and names it in `skipped`, when the volume
  cannot hold it: over 5 MiB, a symlink that leads to no file, a refused path. A file a
  config reader reads still refuses the import.
- The export takes up to 20,000 files a version with one tree (5,000 without). The
  100 MB cap stays.
- A change request that changes app source a tool or an extension imports configures
  every agent, as any other module does.

### The switch (P5, built)

Turning `config_one_tree` on moves the workspace first, on every path that writes the
flag (`feature-flags/write.ts` → `projects/one-tree/move.ts`). A refusal leaves the flag
off and every file and row as it was.

| From | To |
|---|---|
| `/Project/Memory/…` | `/Memory/…` in Files |
| `/Project/Apps/<x>/…` | `apps/<x>/…` on the config volume (`/Config/apps/<x>/…` in Files) |
| `/Project/<path>` | `<path>` on the config volume |

- **Nothing is deleted.** `/Project` stays in storage with its rows: hidden, unmounted,
  404. No cleanup is built.
- **Idempotent.** The files are saved as one version. A run that stopped is run again. A
  file edited during the copy is caught before the flag is written, and once more after.
- **Collisions.** Two files on one path move when their bytes are the same. Different
  bytes refuse.
- **Access.** `one-tree/access.ts` computes each audience's level per file before and
  after, narrows the rows that would lift a moved file, adds rows where one has less, and
  refuses when a level would grow.
- **GitHub sync.** The sync records change in the switch's transaction, so the next pass
  sees no delete and no new file.

#### Operator procedure

From `apps/api`, `src/scripts/config-volume-import.ts`, one environment at a time:

1. No option: the config import.
2. `--project-folder`: the other files of the repository to `/Project`. **Run it before
   `config_volume` and `path_access` go on:** `path_access` splits the agents into files, the
   config then differs from git, and this import refuses `config_import_stale`. A
   workspace past that point turns GitHub sync on instead: its first pass makes `/Project`.
3. `config_volume` and `path_access` on.
4. `--one-tree --dry-run`: counts, sizes, and every refusal at once.
5. `--one-tree`. Files that cannot move (over 5 MiB, a refused path) refuse the switch;
   `--accept-left-out` moves the rest and leaves those in the backup.

The operator route (`PUT /v1/admin/api/projects/:id/features`) does step 5 for at most
500 files and 25 MB, else 413 `one_tree_use_script`.

| Code | What to do |
|---|---|
| `one_tree_not_ready` | Import the config; turn `path_access` on |
| `one_tree_project_folder_missing` | Step 2 |
| `one_tree_path_collision` | Two files claim one path, or a person made `/Memory`: move or rename one |
| `one_tree_files_left_out` | Shrink or move the files, or `--accept-left-out` |
| `one_tree_files_moving`, `one_tree_sync_busy` | Run it again |
| `one_tree_access_changes` | Shares cannot express everybody's level. The message says why: a member who may do less than their role, two files with different levels on one path, or over 5,000 rows. Change those, then run it again |
| `one_tree_storage_full`, `one_tree_too_large` | Free space; the tree is over the script's bound |

#### Off

Off is refused: 409 `one_tree_off_refused`, for `config_one_tree`, `path_access` and
`config_volume`. `/Project` is as old as the switch, so off would bring old files back.
Fix the workspace forward, or restore an earlier config version. The kill switch
(`KORTIX_CONFIG_VOLUMES=off`) turns every config volume off, and with it one tree: the
workspace then runs from git and shows the old `/Project` until the switch is back.

`platformDefault` cannot become `true` alone: an existing workspace would have the flag
on without a move. Switch the existing workspaces first.

#### Rules worth knowing

- With one tree a person who reads a file and saves it makes a change request (202), as
  for config. `/Project` refused the save.
- An agent without `project.file.read` reads nothing outside `/Config/agents`. A
  `/Project` share to such an agent stops working.
- A new file takes the level of its folder. In a folder the switch narrowed, that is the
  lower level.
- A share on a `/Project` folder with no file is dropped: the volume has no empty folder.
- Files that `.gitignore` names, or that hold a secret, stay out of the repository.
- An artifact of the old project folder opens at its new place, read only.

#### Measured (local stack, real storage and a real GitHub repository, synthetic files, 2026-12-23)

| Step | 7,003 files, 61 MB |
|---|---|
| `--project-folder` | 413 s |
| `--one-tree --dry-run` | 64 s |
| `--one-tree` | 314 s (5,836 files to the volume, 1,167 to `/Memory`) |
| One save on the full tree | 1.5 s |

1,000 sampled files had git's bytes. On a small workspace with GitHub sync on, the switch
took 3.2 s; the passes after it made no delete, no duplicate and no echo commit, and an
edit went through in each direction.

### Phases

| Phase | Content |
|---|---|
| P0 | Measure (done) |
| P1 | The flag; path classes; saves, Files, access, versions, export and GitHub sync take every non-memory path; the release keeps runtime config only |
| P2 | The writable `/workspace` copy in the box; the archive route; the save at turn end |
| P3 | `/Project/Memory` → `/Memory` |
| P4 | Apps: `kortix apps source/stage` read `/workspace/apps/<slug>`; deploy source is the tree path |
| P5 | Migration of a workspace with `/Project`: dry run, files to the volume at their repository paths (in batches of the per-change bounds), memory to `/Memory` |
| P6 | GitHub sync: one mapping, repository ↔ tree, plus `memory/` ↔ `/Memory` |
| P7 | Delete `/Project`: project folder import and access, the `/drives/project` mount, labels, skills, docs |
| P8 | Verify: fresh workspace, a dev copy of the company workspace, then prod under the config watch alarms |

## Open

- D0: the split was designed to avoid reloads and rebuilds; P0 and the release rule
  above answer that. Show Marko before the flag goes on anywhere.
- Boot cost of the background archive for an agent that reads the whole tree (P2
  measures it).
