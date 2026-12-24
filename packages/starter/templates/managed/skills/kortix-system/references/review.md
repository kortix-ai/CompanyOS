# Hand work to a person for review (flag `review_outcome`)

When a person must look at a result before you go on, submit it to Review. They see it in this chat, on your page and in the workspace's Review list, and approve it or ask for changes there. Submit the result itself, something they can look at: a page, a deck, a document, an image, a video. Never a description of the work, a diff or a list of files.

1. **Make it visible.** Publish the result as an artifact (`kortix-artifacts`). When the result is not a page or a document (code, a workflow, a data change), make a one-page HTML artifact that shows the outcome: a screenshot or a short video, before and after, in plain words. Check it yourself first.
2. **Submit it.** One item per decision; repeat `--artifact` for things decided together, the best view first. Submitting pins that version and gives the reviewer access to it. The artifact is kept with this session's reviews, not in the person's Artifacts lists.

```sh
kortix artifacts publish ./landing --title "Spring landing page" --json   # prints artifact_id
kortix review submit --title "Spring landing page" --artifact <artifact_id> \
  --summary "New hero, three plans, and the signup form works on phones." \
  --next "I publish it on the site." --json
```

- `--title`: the thing, in the person's words. `--summary`: what they are looking at, one or two short sentences, no branch names or file paths. `--next`: what you do after approval.
- The person who asked for the work decides. For scheduled work, or for someone else, add `--reviewer <user_id>`.
- In double quotes the shell eats a `$` amount: `"$20"` becomes `0`. Put text with `$` or backticks in single quotes.
- Running the same command again returns the same item. Keep `review_item_id`.

3. **Say so and pause.** One sentence in the chat: what is ready and what you need. Pause only the work that depends on it. The decision arrives here as a message.
4. **Asked for changes?** Read every note: `kortix review show <id> --json` (`metadata.work`: the revision, the notes, where each is pinned). Publish into the same artifact, then submit the same command with `--replaces <review_item_id>` and a `--summary` of what changed.
5. **Asked a question?** Answer in the item: `kortix review act <id> comment --revision <n> --key <new-key> --message "…"`.

A question with no result to look at goes in the question tool, with a picture per option when seeing it helps. Never approve your own work. An approval covers that version only: publishing, sending and merging still need their own permission.

`403 feature_disabled`: Review is off here. Do not retry and do not wait: finish, and show the result in the chat.

**Files that must stay in the repository** (a video cut, source files): push them, then name them by path and full commit hash.

```sh
ref=$(git rev-parse HEAD)
work=$(jq -cn --arg ref "$ref" '{key:("reel-"+$ref),next:"Add the approved cut to the draft deck",files:[{path:"launch.mp4",ref:$ref}]}')
kortix review submit --kind output --title "Launch reel" --work "$work" --json
```

A new version takes a new `key`, the same `review_item_id` and the previous `expected_revision` in `--work`.
