import type { Plugin } from "@opencode/plugin/tui"
import { QueueRpc, type EditRequest, type SaveEditResult } from "./rpc.ts"

export function registerGoalEditor(context: Pick<Plugin.Context, "client" | "ui">) {
  const rpc = context.client.rpc(QueueRpc)
  let editing = false
  let disposed = false

  const unsubscribe = rpc.events.on("editRequested", async (event) => {
    const { sessionID, itemID, position, objective: original } = event.data as EditRequest
    const route = context.ui.router.current()
    if (disposed || editing || route.type !== "session" || route.sessionID !== sessionID) return

    editing = true
    try {
      const objective = await context.ui.dialog.prompt({
        title: `Edit goal #${position}`,
        description: "Enter to save · Esc to cancel",
        value: original,
      })
      if (disposed || objective === undefined) return

      const result = (await rpc.saveEdit(
        { sessionID, itemID, original, objective },
        { location: event.location },
      )) as SaveEditResult
      if (!disposed) context.ui.toast.show({ message: result.message, variant: result.ok ? "success" : "warning" })
    } catch (error) {
      if (!disposed) {
        context.ui.toast.show({
          title: "Could not edit goal",
          message: error instanceof Error ? error.message : String(error),
          variant: "error",
        })
      }
    } finally {
      editing = false
    }
  })

  return () => {
    disposed = true
    unsubscribe()
  }
}
