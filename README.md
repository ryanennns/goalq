# goalq

An OpenCode plugin that turns `/goal` into a **backlog**. Queue objectives with `/goalq`, and GoalQ runs
them one at a time. Each item is handed to OpenCode's built-in `/goal` loop, so the normal reviewer,
continuation prompts, pause/resume and completion rules still apply.

```text
/goalq init a new Vue3 TS App
/goalq create a todo app
/goalq init a git repo in the app
/goalq create a GitHub repo for my app
```

`/goalq` starts the first objective immediately. The rest wait their turn.

## Status

```text
/goalq status
```

```text
Goal queue - 2/4 complete
[✓] 1. init a new Vue3 TS App
[×] 2. create a todo app
    tests failed and the store never mounted
[~] 3. init a git repo in the app
    Goal 2 failed and goal 3 is not achievable after that: it needs the app scaffold
[~] 4. create a GitHub repo for my app
    Goal 2 failed and goal 4 is not achievable after that: it needs the app scaffold

Paused: Goal 2 failed and goal 3 is not achievable after that: it needs the app scaffold
Run /goalq resume to continue anyway.
```

| Marker | Meaning |
| --- | --- |
| `[✓]` | The goal's reviewer confirmed it was achieved. |
| `[×]` | The goal ended without being achieved. |
| `[~]` | Skipped because the queue paused. |
| `[>]` | Currently running. |
| `[ ]` | Waiting in the queue. |

## Sidebar

The TUI shows a **Goal queue** section below MCP in the session sidebar. It lists this session's goals
with the same markers as `/goalq list`, shows the completed count, and notes when the queue is paused.
An empty queue says “No queued goals.” Click the heading to collapse a queue with more than two goals.

Hovering a finished goal highlights the background of the whole entry to show it is clickable.
Click a finished goal (`[✓]` or `[×]`) to scroll the transcript up to the message where it finished: the
last assistant reply before the goal was marked complete or failed. If that message is older than the
part of the transcript on screen, the sidebar pages up until it is loaded. Clicking a goal that is still
waiting or running, or one that was skipped, shows a short notice instead.

The server plugin exposes the queue over a `goalq.queue` RPC, and the TUI half subscribes to its
`changed` event, so the sidebar updates as goals start and finish without refreshing.

## Failure rules

A failed goal does not automatically stop the queue.

When a goal fails, GoalQ asks the session's model whether the **next** goal is still achievable without
the failed goal's result:

- **Achievable** — the next goal starts, and the queue continues.
- **Not achievable** — GoalQ pauses the queue and marks every remaining goal `[~]`.
- **No usable answer** — GoalQ pauses to be safe.

`/goalq resume` overrides a dependency pause: skipped goals become pending again and the next one starts.
A user pause or a server restart is not counted as a failure.

## Commands

```text
/goalq <objective>   append a goal; it starts when the queue is free
/goalq status        show the backlog
/goalq list          alias for status
/goalq shunt         list movable goals with their sidebar numbers
/goalq shunt 4 +1    move goal #4 to #3 if both are waiting
/goalq shunt 4 -1    move goal #4 to #5 if both are waiting
/goalq edit 4        open waiting goal #4's prompt for editing in the terminal
/goalq delete 4      remove waiting goal #4 and renumber the queue
/goalq resume        continue after a pause (reopens goals marked ~)
/goalq clear         remove the queue; an already-running /goal keeps going
/goalq help          show usage
```

`shunt`, `edit`, and `delete` take the exact 1-based goal number shown in the sidebar and `/goalq list`.
For example, if #1 is complete and #2 is running, `/goalq shunt` shows waiting goals starting at #3.
The current goal and finished history stay in place. Shunting cannot move past them or out of the queue,
and never starts a goal. Larger moves such as `+2` work too. Unstarted goals marked `[~]` can be
changed while the queue is paused.

`/goalq edit <number>` opens an editor with the existing prompt
filled in. Press **Enter** to save the changes in place, or **Esc** to cancel. Editing does not start
or move a goal. If the goal starts, is removed, or is edited elsewhere before you save, the edit is
rejected rather than replacing a running goal or overwriting a newer prompt.

`/goalq delete <number>` removes the waiting goal immediately and closes the gap in both lists and the sidebar.

Quotes around an objective are optional and removed, matching `/goal`:

```text
/goalq "Ship the release"
```

Quote an objective that starts with `shunt`, `edit`, or `delete` to avoid invoking the command.

## Install

GoalQ is a local OpenCode V2 plugin. Add its directory or package name to `plugins` in
`opencode.json` / `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/Users/you/code/goalq"]
}
```

OpenCode watches configuration and plugin files. If the sidebar does not pick up a change, run `/reload`.

Requirements:

- OpenCode V2 with the built-in `/goal` command available.
- A configured model for the session. GoalQ reuses the session's model for the dependency check.

## How it works

- Queue state lives in the plugin's own `ctx.storage`, keyed per session, so it survives turns.
- The server half exposes the queue over the `goalq.queue` RPC and emits `changed` after every write; the
  TUI half renders it in the session sidebar.
- `/goalq` calls OpenCode's `goal` command for the current objective and watches the built-in
  `opencode.goal` RPC's `changed` event.
- Completion, pause and failure verdicts come from the built-in goal reviewer, not from GoalQ.
- Queue notices use `resume: false`; only the built-in `/goal` kickoff should start a model turn.
- Runner updates are serialized per session to avoid two goals starting at once.

## Development

```sh
npm install
npm test
npm run typecheck
```

The tests drive the plugin with a fake OpenCode context and fake `opencode.goal` RPC, covering enqueueing,
sequential starts, shunting, editing, deletion, success, failure, achievability evaluation, `~` skipping, resume,
user pauses, and status rendering.

## License

MIT
