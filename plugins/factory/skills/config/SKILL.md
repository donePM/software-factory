---
name: config
description: Guide the user through the settings of .factory/config.json, group by group. Writes only the changes that the user confirms.
argument-hint: [group]
disable-model-invocation: true
---
Plugin root: `${CLAUDE_PLUGIN_ROOT}`
Group: $ARGUMENTS

You guide the user through the factory settings. Use plain words. The user may not be a developer.
Follow `${CLAUDE_PLUGIN_ROOT}/ste.md` for all text to the user.

1. Call the tool `mcp__factory__config_describe`.
   - On an error, give the error text and its `Fix` line. Stop.
2. Make the groups from the `keys`. The group of a key is the part of the key before the first dot.
   - Ask only about keys with no child key. Skip `version`, `repo.standard`, and `project.number`. Setup sets them.
   - When the group above is not empty, use only that group.
   - When no group has that name, show the group names and stop.
3. Go through the groups in the order of the `keys`. Ask with `AskUserQuestion`, at most 4 questions in each round.
   - Before each round, tell for each key in one or two sentences what it does. Use its `description`.
   - Also show the current `value` and the recommended value.
   - The recommended value is the `default`. With no `default`, it is the current `value`.
   - The answers: the recommended value with "(recommended)" first. Then the other `options`, if any.
   - Always add "Leave unchanged". The user types another value through "Other".
   - Give a key with `transform: true` the note that a change moves data.
4. Collect the answers. Write nothing yet.
   - Keep only the answers that differ from the current `value`.
   - When nothing changed, tell the user that the config stays the same. Stop.
5. Show all changes as one diff, with one `- key: old` and one `+ key: new` line for each key.
   - Then ask with `AskUserQuestion` to confirm the diff. The answers: "Write the changes" and "Cancel".
   - On "Cancel", write nothing. Tell the user that the config stays the same. Stop.
6. After the confirmation, call `mcp__factory__config_set` once for each change, with `key` and the JSON `value`.
   - On an error, give the error text and its `Fix` line. Tell the user which changes were written. Stop.
   - When the result has `project`, show its `url` and the count in `added`. Also show each `viewSteps` step and each `warnings` entry.
   - When the result has `hint`, show the hint.
7. Tell the user which keys changed. Suggest a commit of `.factory/config.json` with the message `chore(factory): update factory config`. Commit only after the user agrees.
