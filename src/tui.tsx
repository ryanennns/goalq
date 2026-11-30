import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { registerGoalEditor } from "./edit-tui.ts"
import { jumpToFinish } from "./jump.ts"
import { checkbox, decodeQueue, type GoalItem, type GoalQueue } from "./queue.ts"
import { QueueRpc } from "./rpc.ts"

function SidebarQueue(props: { context: Plugin.Context; sessionID: string }) {
  const context = props.context
  const theme = context.theme
  const rpc = context.client.rpc(QueueRpc)
  const [snapshot, setSnapshot] = createSignal<{ sessionID: string; queue?: GoalQueue; failed?: true }>()
  const [revision, refresh] = createSignal(0)
  const [view, updateView] = context.storage.store("view", { initial: { open: true } })

  const directory = () =>
    (context.data.session.get(props.sessionID)?.location ?? context.location ?? context.data.location.default()).directory
  createEffect(
    on([() => props.sessionID, directory, revision], ([sessionID, directory]) => {
      const request = new AbortController()
      onCleanup(() => request.abort())
      void context.client.rpc(QueueRpc).get({ sessionID }, { location: { directory }, signal: request.signal }).then(
        (value) => {
          if (!request.signal.aborted) setSnapshot({ sessionID, queue: decodeQueue(value) })
        },
        () => {
          if (!request.signal.aborted) setSnapshot({ sessionID, failed: true })
        },
      )
    }),
  )
  onCleanup(
    rpc.events.on("changed", (event) => {
      if (event.data.sessionID === props.sessionID) refresh((value) => value + 1)
    }),
  )
  onCleanup(context.data.on("server.connected", () => refresh((value) => value + 1)))

  const current = () => {
    const value = snapshot()
    return value?.sessionID === props.sessionID ? value : undefined
  }
  const queue = () => current()?.queue
  const items = createMemo(() => queue()?.items ?? [])
  const complete = createMemo(() => items().filter((item) => item.status === "complete").length)
  const total = createMemo(() => items().length)

  const [hovered, setHovered] = createSignal<string>()
  let jumping = false
  const finished = (item: GoalItem) =>
    (item.status === "complete" || item.status === "failed") && item.finishedAt !== undefined

  const jump = async (item: GoalItem, position: number) => {
    if (jumping) return
    const route = context.ui.router.current()
    if (route.type !== "session" || route.sessionID !== props.sessionID) return
    jumping = true
    try {
      const result = await jumpToFinish(item, {
        root: () => context.renderer.root,
        messages: () => context.data.session.message.list(props.sessionID) ?? [],
        pageUp: () => context.keymap.dispatch("session.page.up"),
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      })
      if (result === "jumped") return
      context.ui.toast.show({
        variant: result === "not-found" ? "warning" : "info",
        message:
          result === "never-ran"
            ? `Goal #${position} was skipped, so it never ran.`
            : result === "not-finished"
              ? `Goal #${position} has not finished yet.`
              : `Could not find the message where goal #${position} finished.`,
      })
    } catch (error) {
      console.error("Failed to jump to the goal's message", error)
    } finally {
      jumping = false
    }
  }

  const highlight = theme.background.raised.high

  const color = (status: GoalItem["status"]) => {
    if (status === "complete") return theme.text.feedback.success.base
    if (status === "failed") return theme.text.feedback.error.base
    if (status === "active") return theme.text.feedback.warning.base
    return theme.text.muted
  }

  return (
    <box>
      <box
        flexDirection="row"
        gap={1}
        onMouseDown={() => {
          if (total() <= 2) return
          void updateView((draft) => {
            draft.open = !draft.open
          }).catch((error) => console.error("Failed to persist goal queue sidebar state", error))
        }}
      >
        <Show when={total() > 2}>
          <text fg={theme.text.base}>{view.open ? "▼" : "▶"}</text>
        </Show>
        <text fg={theme.text.base}>
          <b>Goal queue</b>
          <Show when={total() > 0}>
            <span style={{ fg: theme.text.muted }}>
              {" "}
              ({complete()}/{total()})
            </span>
          </Show>
        </text>
      </box>
      <Show when={total() === 0}>
        <text fg={theme.text.muted}>
          {!current() ? "Loading…" : current()?.failed ? "Queue unavailable" : "No queued goals"}
        </text>
      </Show>
      <Show when={total() <= 2 || view.open}>
        <For each={items()}>
          {(item, index) => (
            <box
              flexDirection="row"
              gap={1}
              minWidth={0}
              backgroundColor={hovered() === item.id && finished(item) ? highlight : undefined}
              onMouseOver={() => setHovered(item.id)}
              onMouseOut={() => setHovered((current) => (current === item.id ? undefined : current))}
              onMouseUp={() => {
                if (context.renderer.getSelection()?.getSelectedText()) return
                void jump(item, index() + 1)
              }}
            >
              <text flexShrink={0} style={{ fg: color(item.status) }}>
                {checkbox(item.status)}
              </text>
              <text
                fg={
                  hovered() === item.id && finished(item)
                    ? theme.text.action.secondary.hovered
                    : item.status === "pending" || item.status === "skipped"
                      ? theme.text.muted
                      : theme.text.base
                }
                wrapMode="word"
                flexGrow={1}
                flexShrink={1}
                minWidth={0}
              >
                {index() + 1}. {item.objective}
              </text>
            </box>
          )}
        </For>
        <Show when={queue()?.paused}>
          <text fg={theme.text.feedback.warning.base} wrapMode="none" truncate>
            Paused — /goalq resume
          </text>
        </Show>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "goalq.sidebar",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarQueue context={context} sessionID={props.sessionID} />,
    })
    return registerGoalEditor(context)
  },
})
