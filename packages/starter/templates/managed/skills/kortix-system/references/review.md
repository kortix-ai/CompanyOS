# Review a deliverable (flag `review_outcome`)

This needs the workspace flag `review_outcome`. When `kortix review submit --work` answers 403 `feature_disabled`, the flag is off: do not retry and do not wait for a review, finish the work and tell the person where the files are. When work needs review, self-check it and push the exact files to the workspace branch. Pick the most useful preview first, such as a video, image, document, or HTML demo. Keep simple questions in the question tool. Include a visual when it clarifies a choice.

```sh
ref=$(git rev-parse HEAD)
work=$(jq -cn --arg ref "$ref" '{key:("reel-"+$ref),next:"Add the approved cut to the draft deck",files:[{path:"launch.mp4",ref:$ref}]}')
kortix review submit --kind output --title "Is the launch reel ready?" --work "$work" --json
```

Use workspace-relative paths and full commit hashes. Submit from the originating session. The requester reviews by default. For scheduled work, include the assigned person's `reviewer_id` in `--work`. Retry with the same key and payload. Keep the returned `review_item_id`. Pause only dependent work. Inspect `kortix review show <id> --json` for the current revision, feedback and file locations. Answer questions with `kortix review act <id> comment --revision <n> --key <new-key> --message "…"`. After a change request, push the revision and submit again with a new key, the same `review_item_id` and the previous `expected_revision` in `--work`. Explain what changed in `--summary`. Never approve your own mandatory review. Acceptance applies to that version alone. Publishing, sending and merging require separate authorization.
