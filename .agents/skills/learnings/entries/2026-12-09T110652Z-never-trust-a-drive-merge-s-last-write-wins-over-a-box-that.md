---
recorded: 2026-12-09T11:06:52Z
incident_date: 2026-12-09
---
# Never trust a drive merge's last-write-wins over a box that slept: check a conflict copy against the path's history before you show it

**Rule:** A drive conflict copy is not proof that both sides edited the file. Before the scanner records one, it reads the path's history on the head line (`drives/stale-conflict.ts`). When the merge kept a text that was at the path before the copy's text, the newer text goes back to the path and the copy goes. Everything else stays a conflict for a person, also an old copy beside a text an API write put there: an editor that loaded the stale text and saved it again makes that shape, and the copy is then the only visible trace of the lost save.

**Trigger surface:** Changing the conflict scanner (`drives/conflicts.ts`), a Platinum volume release that changes the drive merge, or any feature that saves a drive file through the API while a session that mounts the drive can sleep (artifact editors, memory pages, uploads).

**Incident:** 2026-12-09, local stack, branch `artifact`. A deck saved 12 times through the API went back to its creation text 14 minutes later, when a session box that had synced the deck woke from sleep. The wake merge carried the box's old copy as the box's own write. Platinum's drive merge orders the two writes by mtime raised to the box's previous side commit (`merge.go` `writeTime` / `writeLo`), so the old text was dated at the wake and won. The newest save became `index (conflict …).html`. The editor showed the old deck with no notice. Storage cause: Platinum drive merge (needs a fix there: an ancestor check, or no `writeLo` raise for a file whose bytes equal the version the mount was given).

**Enforcement:** `apps/api/src/drives/stale-conflict.test.ts` (the wake case, a real edit on either side, an old copy beside an API save, a byte-equal copy).
