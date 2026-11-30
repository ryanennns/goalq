import { Plugin } from "@opencode/plugin"
import { achievabilityPrompt, parseAchievability, type Achievability } from "./judge.ts"
import { QueueRpc, type EditRequest, type SaveEditInput, type SaveEditResult } from "./rpc.ts"
import {
  activeItem,
  addItem,
  decodeQueue,
  formatQueue,
  isTerminal,
  newQueue,
  nextPending,
  pauseQueue,
  reopenSkipped,
  setItemActive,
  setItemGoal,
  settleItem,
  skipPending,
  summary,
  unpauseQueue,
  waitingSlots,
  type GoalItem,
  type GoalQueue,
} from "./queue.ts"

/** The built-in `/goal` plugin's RPC (`@opencode/schema/goal`), declared with portable JSON schemas. */
const GoalRpc = {
  id: "opencode.goal",
  methods: { get: { input: { type: "object" }, output: {} } },
  events: { changed: { schema: { type: "object" } } },
} as const

interface GoalState {
  readonly id: string
  readonly objective: string
  readonly status: "active" | "paused" | "complete"
  readonly reason?: string
  readonly rounds: number
  readonly maxRounds: number
  readonly updatedAt: number
}

interface GoalEvent {
  readonly type: string
  readonly location?: { readonly directory?: string }
  readonly data: { readonly sessionID: string; readonly goal: GoalState | null }
}

interface GoalClient {
  get(input: { readonly sessionID: string }): Promise<GoalState | null>
  readonly events: {
    on(name: "changed", handler: (event: GoalEvent) => Promise<void> | void): () => void
  }
}

interface CommandInvocation {
  readonly sessionID: string
  readonly prompt: { readonly text: string }
  readonly delivery: "steer" | "queue"
}

type Ctx = Parameters<Plugin.Plugin["setup"]>[0]

const PREFIX = "goalq:queue:"
const MAX_OBJECTIVE = 4_000
const SHUNT_USAGE = "Usage: /goalq shunt <sidebar goal number> <+N|-N> (+N earlier, -N later)."

const USAGE = [
  "Usage: /goalq <objective> | status | list | shunt | edit | delete | resume | clear",
  "  /goalq <objective>  append a goal and start it when the queue is free",
  "  /goalq status       show the queue; ✓ succeeded, × failed, ~ skipped, > running",
  "  /goalq list         alias for status",
  "  /goalq shunt        show waiting goals with their sidebar numbers",
  "  /goalq shunt 4 +1   move goal #4 to #3 if both are waiting; use -1 to move it later",
  "  /goalq edit 4       edit waiting goal #4 in the terminal",
  "  /goalq delete 4     remove waiting goal #4",
  "  /goalq resume       continue after a pause, reopening goals marked ~",
  "  /goalq clear        remove the queue (an already-running /goal keeps going)",
].join("\n")

export function createGoalQ(ctx: Ctx) {
  const goal = ctx.rpc(GoalRpc) as unknown as GoalClient
  const locks = new Map<string, Promise<unknown>>()
  let goalCommandAvailable: boolean | undefined
  let disposed = false
  let publish: ((sessionID: string) => void) | undefined
  let requestEdit: ((request: EditRequest) => Promise<void>) | undefined

  const readQueue = async (sessionID: string) =>
    decodeQueue(await ctx.storage.get(PREFIX + sessionID).catch(() => undefined))

  const writeQueue = async (queue: GoalQueue) => {
    await ctx.storage.set(PREFIX + queue.sessionID, queue as never)
    publish?.(queue.sessionID)
  }

  const notice = async (sessionID: string, text: string) => {
    try {
      // The timeline renders the description, not the synthetic prompt text.
      // Only the built-in /goal kickoff should start a turn.
      await ctx.session.synthetic({ sessionID, text, description: text, resume: false, metadata: { source: "goalq" } })
    } catch (error) {
      log("could not post a notice", error)
    }
  }

  const withLock = <T>(sessionID: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(sessionID) ?? Promise.resolve()
    const current = previous.then(work, work)
    const tail = current.then(
      () => undefined,
      () => undefined,
    )
    locks.set(sessionID, tail)
    void tail.then(() => {
      if (locks.get(sessionID) === tail) locks.delete(sessionID)
    })
    return current
  }

  const hasGoalCommand = async () => {
    if (goalCommandAvailable !== undefined) return goalCommandAvailable
    try {
      goalCommandAvailable = (await ctx.command.list()).data.some((command) => command.name === "goal")
    } catch (error) {
      log("could not list commands", error)
      goalCommandAvailable = false
    }
    return goalCommandAvailable
  }

  const requireGoalCommand = async () => {
    if (await hasGoalCommand()) return
    throw new Error(
      "GoalQ needs the built-in /goal command, but it is not available in this location. Enable the goal plugin and try again.",
    )
  }

  const showStatus = async (sessionID: string) => {
    const queue = await readQueue(sessionID)
    await notice(sessionID, queue ? formatQueue(queue) : "Goal queue is empty. Add a goal with /goalq <objective>.")
  }

  const shunt = async (sessionID: string, args: string) => {
    const match = /^([1-9]\d*)\s+([+-][1-9]\d*)$/.exec(args)
    const position = Number(match?.[1])
    const offset = Number(match?.[2])
    if (args && (!Number.isSafeInteger(position) || !Number.isSafeInteger(offset))) {
      await notice(sessionID, SHUNT_USAGE)
      return
    }

    const message = await withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      const slots = queue ? waitingSlots(queue) : []
      if (!args) {
        if (slots.length === 0) return "goalq: no goals waiting to be shunted."
        return [
          "Waiting goals — sidebar numbers:",
          ...slots.map(({ item, index }) => `${index + 1}. ${oneLine(item.objective)}`),
        ].join("\n")
      }

      const from = position - 1
      const to = from - offset
      const first = slots.findIndex(({ index }) => index === from)
      const source = slots[first]
      if (!queue || !source) return unavailableGoal(queue, position)
      const last = slots.findIndex(({ index }) => index === to)
      // Every position from the source through the destination must be movable.
      if (last === -1 || last - first !== -offset) {
        return `goalq: cannot shunt goal #${position} to #${to + 1}. The move must stay within waiting goals. Queue unchanged.`
      }

      const items = queue.items.slice()
      items.splice(from, 1)
      items.splice(to, 0, source.item)
      await writeQueue({ ...queue, items, updatedAt: Date.now() })
      return `goalq: shunted "${oneLine(source.item.objective)}" from #${position} to #${to + 1}.`
    })
    await notice(sessionID, message)
  }

  const openEditor = async (sessionID: string, args: string) => {
    const position = parseGoalNumber(args)
    if (position === undefined) {
      await notice(sessionID, "Usage: /goalq edit <sidebar goal number>.")
      return
    }

    const queue = await readQueue(sessionID)
    const slot = queue && waitingSlots(queue).find(({ index }) => index === position - 1)
    if (!slot) {
      await notice(sessionID, unavailableGoal(queue, position))
      return
    }

    await requestEdit?.({ sessionID, itemID: slot.item.id, position, objective: slot.item.objective })
  }

  const deleteWaiting = async (sessionID: string, args: string) => {
    const position = parseGoalNumber(args)
    if (position === undefined) {
      await notice(sessionID, "Usage: /goalq delete <sidebar goal number>.")
      return
    }

    const message = await withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      const slot = queue && waitingSlots(queue).find(({ index }) => index === position - 1)
      if (!queue || !slot) return unavailableGoal(queue, position)

      const items = queue.items.slice()
      items.splice(slot.index, 1)
      await writeQueue({ ...queue, items, updatedAt: Date.now() })
      return `goalq: deleted waiting goal #${position}: ${oneLine(slot.item.objective)}`
    })
    await notice(sessionID, message)
  }

  const saveEdit = async (input: SaveEditInput): Promise<SaveEditResult> => {
    const { sessionID, itemID, original } = input
    const objective = input.objective.trim()
    if (!objective) return { ok: false, message: "A goal prompt cannot be empty." }
    if (objective.length > MAX_OBJECTIVE)
      return { ok: false, message: `A goal objective is limited to ${MAX_OBJECTIVE} characters (got ${objective.length}).` }

    return withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      const slot = queue && waitingSlots(queue).find(({ item }) => item.id === itemID)
      if (!queue || !slot)
        return { ok: false, message: "That goal is no longer waiting. It may have started or been removed." }
      if (slot.item.objective !== original)
        return { ok: false, message: "That goal was edited elsewhere. Run /goalq edit again to open the latest prompt." }
      if (objective === original) return { ok: true, message: "Goal prompt unchanged." }

      const items = queue.items.slice()
      items[slot.index] = { ...slot.item, objective }
      await writeQueue({ ...queue, items, updatedAt: Date.now() })
      return { ok: true, message: "Goal prompt updated." }
    })
  }

  const enqueue = async (sessionID: string, objective: string) => {
    if (objective.length > MAX_OBJECTIVE)
      throw new Error(`A goal objective is limited to ${MAX_OBJECTIVE} characters (got ${objective.length}).`)
    await requireGoalCommand()

    const now = Date.now()
    const result = await withLock(sessionID, async () => {
      const existing = (await readQueue(sessionID)) ?? newQueue(sessionID, ctx.location.directory, now)
      const queue = addItem(existing, objective, crypto.randomUUID(), now)
      await writeQueue(queue)
      return {
        position: queue.items.length,
        paused: queue.paused,
        running: activeItem(queue) !== undefined,
      }
    })

    if (result.paused) {
      await notice(
        sessionID,
        `goalq: added goal ${result.position} to the paused queue. Run /goalq resume to continue.`,
      )
      return
    }
    if (result.running) {
      await notice(
        sessionID,
        `goalq: queued goal ${result.position}. It starts when the active goal finishes.`,
      )
      return
    }
    await startNext(sessionID)
  }

  interface StartReady {
    readonly queue: GoalQueue
    readonly item: GoalItem
  }

  interface StartPaused {
    readonly paused: GoalQueue
    readonly external: true
  }

  /**
   * Start the first pending goal. The built-in /goal command owns the actual loop, its reviewer and its
   * continuation prompts; GoalQ only decides which objective runs next.
   */
  const startNext = async (sessionID: string, approval?: { item: GoalItem; notice: string }) => {
    if (disposed) return

    const prepared = await withLock<StartReady | StartPaused | { finished: GoalQueue } | "changed" | undefined>(
      sessionID,
      async () => {
        const queue = await readQueue(sessionID)
        if (!queue || queue.paused || activeItem(queue)) return undefined
        if (queue.items.length > 0 && isTerminal(queue)) return { finished: queue }

        const item = nextPending(queue)
        if (approval && !samePending(item, approval.item)) return "changed"
        if (!item) return undefined

        // `/goal` may already be running without GoalQ starting it. Do not hijack it.
        const live = await goal.get({ sessionID }).catch(() => undefined)
        if (live?.status === "active") {
          const paused = pauseQueue(
            queue,
            "A /goal is already active in this session. Finish or clear it, then /goalq resume.",
            Date.now(),
          )
          await writeQueue(paused)
          return { paused, external: true }
        }

        const started = setItemActive(queue, item.id, Date.now())
        await writeQueue(started)
        return { queue: started, item }
      },
    )

    if (!prepared || prepared === "changed") return prepared
    if ("finished" in prepared) {
      await notice(sessionID, summary(prepared.finished))
      return
    }
    if ("external" in prepared) {
      await notice(sessionID, `goalq: ${prepared.paused.pauseReason ?? "the queue is paused."}`)
      return
    }

    if (approval) await notice(sessionID, approval.notice)
    const position = prepared.queue.items.findIndex((item) => item.id === prepared.item.id) + 1
    await notice(
      sessionID,
      `goalq: goal ${position}/${prepared.queue.items.length}: ${oneLine(prepared.item.objective)}`,
    )

    try {
      await ctx.session.command({ sessionID, name: "goal", text: prepared.item.objective })
    } catch (error) {
      await failItem(sessionID, prepared.item.id, `Could not start /goal: ${errorMessage(error)}`)
      return
    }

    // Usually the changed event arrives first, but read once so a fast start is recorded even if it does not.
    const live = await goal.get({ sessionID }).catch(() => undefined)
    if (!live) return

    const recorded = await withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      const item = queue?.items.find((candidate) => candidate.id === prepared.item.id)
      if (!queue || !item || item.status !== "active" || item.goalID !== undefined) return false
      await writeQueue(setItemGoal(queue, item.id, live.id, Date.now()))
      return true
    })

    if (recorded && live.status !== "active") await onGoalChanged(sessionID, live)
  }

  const failItem = async (sessionID: string, itemID: string, reason: string) => {
    const failed = await withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      const item = queue?.items.find((candidate) => candidate.id === itemID)
      if (!queue || !item || item.status !== "active") return undefined
      const settled = settleItem(queue, itemID, "failed", reason, Date.now())
      await writeQueue(settled)
      return settled.items.find((candidate) => candidate.id === itemID)
    })
    if (failed) await afterFailure(sessionID, failed)
  }

  const afterFailure = async (sessionID: string, failed: GoalItem) => {
    while (!disposed) {
      const queue = await readQueue(sessionID)
      if (!queue || queue.paused || activeItem(queue)) return
      const index = queue.items.findIndex((item) => item.id === failed.id)
      if (index === -1) return

      const next = nextPending(queue)
      if (!next) {
        // Nothing left to evaluate. startNext posts the final summary.
        await startNext(sessionID)
        return
      }

      const nextPosition = queue.items.indexOf(next) + 1
      const verdict = await evaluateNext(sessionID, failed, next)
      // A shunt or edit can invalidate the check. Make sure the same prompt is still next.
      if (verdict.achievable) {
        const result = await startNext(sessionID, {
          item: next,
          notice: [
            `goalq: goal ${index + 1} failed: ${oneLine(failed.reason ?? "no reason given")}`,
            `Goal ${nextPosition} is still achievable: ${oneLine(verdict.reason)}`,
            "Continuing with the queue.",
          ].join("\n"),
        })
        if (result === "changed") continue
        return
      }

      const paused = await withLock(sessionID, async () => {
        const current = await readQueue(sessionID)
        if (!current || current.paused || activeItem(current)) return undefined
        if (!samePending(nextPending(current), next)) return "changed" as const

        const reason = `Goal ${index + 1} failed and goal ${nextPosition} is not achievable after that: ${verdict.reason}`
        const updated = skipPending(pauseQueue(current, reason, Date.now()), reason, Date.now())
        await writeQueue(updated)
        return updated
      })
      if (paused === "changed") continue
      if (paused) await notice(sessionID, formatQueue(paused))
      return
    }
  }

  const evaluateNext = async (sessionID: string, failed: GoalItem, next: GoalItem): Promise<Achievability> => {
    try {
      const result = await ctx.session.generate({ sessionID, prompt: achievabilityPrompt(failed, next) })
      return (
        parseAchievability(result.text) ?? {
          achievable: false,
          reason: "the evaluator gave no usable answer, so the queue paused to be safe",
        }
      )
    } catch (error) {
      return {
        achievable: false,
        reason: `could not evaluate the next goal (${errorMessage(error)}), so the queue paused to be safe`,
      }
    }
  }

  /** Re-read the built-in goal so a missed event cannot leave the queue showing stale state. */
  const sync = async (sessionID: string) => {
    const queue = await readQueue(sessionID)
    if (!queue || queue.paused || !activeItem(queue)) return
    try {
      const live = await goal.get({ sessionID })
      if (live) await onGoalChanged(sessionID, live)
    } catch (error) {
      log("could not read the goal", error)
    }
  }

  const onGoalChanged = async (sessionID: string, state: GoalState | null) => {
    if (!state || disposed) return

    const outcome = await withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      if (!queue || queue.paused) return undefined
      const item = activeItem(queue)
      if (!item) return undefined

      if (item.goalID !== undefined) {
        if (item.goalID !== state.id) return undefined
      } else {
        // Before the new goal id is recorded, ignore late events from the previous goal.
        if (!sameObjective(item.objective, state.objective)) return undefined
        if (state.updatedAt < (item.startedAt ?? 0)) return undefined
      }

      if (state.status === "active") {
        if (item.goalID === state.id) return undefined
        await writeQueue(setItemGoal(queue, item.id, state.id, Date.now()))
        return undefined
      }

      const reason =
        state.reason ??
        (state.status === "complete" ? "The reviewer approved the goal." : "The goal paused.")

      if (state.status === "complete") {
        const settled = settleItem(queue, item.id, "complete", reason, Date.now(), state.id)
        await writeQueue(settled)
        return { kind: "complete" as const }
      }

      if (isInterruption(reason)) {
        const paused = pauseQueue(setItemGoal(queue, item.id, state.id, Date.now()), reason, Date.now())
        await writeQueue(paused)
        return { kind: "interrupted" as const, queue: paused }
      }

      const settled = settleItem(queue, item.id, "failed", reason, Date.now(), state.id)
      await writeQueue(settled)
      const failed = settled.items.find((candidate) => candidate.id === item.id)
      return failed ? { kind: "failed" as const, item: failed } : undefined
    })

    if (!outcome) return
    if (outcome.kind === "complete") await startNext(sessionID)
    else if (outcome.kind === "failed") await afterFailure(sessionID, outcome.item)
    else await notice(sessionID, formatQueue(outcome.queue))
  }

  const resume = async (sessionID: string) => {
    await requireGoalCommand()

    const action = await withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      if (!queue) return "none" as const

      const active = activeItem(queue)
      if (queue.paused && active) {
        await writeQueue(unpauseQueue(queue, Date.now()))
        return "resume-active" as const
      }
      if (queue.paused || queue.items.some((item) => item.status === "skipped")) {
        await writeQueue(unpauseQueue(reopenSkipped(queue, Date.now()), Date.now()))
        return "restart" as const
      }
      if (!active && nextPending(queue)) return "start" as const
      return active ? ("running" as const) : ("idle" as const)
    })

    if (action === "resume-active") {
      await notice(sessionID, "goalq: resuming the paused goal.")
      try {
        await ctx.session.command({ sessionID, name: "goal", text: "resume" })
      } catch (error) {
        const queue = await readQueue(sessionID)
        if (queue && !queue.paused) {
          await withLock(sessionID, async () => {
            const current = await readQueue(sessionID)
            if (current && activeItem(current)) {
              await writeQueue(pauseQueue(current, `Could not resume /goal: ${errorMessage(error)}`, Date.now()))
            }
          })
        }
        await notice(sessionID, `goalq: could not resume the goal: ${errorMessage(error)}`)
      }
      return
    }
    if (action === "restart" || action === "start") {
      await notice(sessionID, "goalq: resuming the queue.")
      await startNext(sessionID)
      return
    }
    if (action === "running") {
      await notice(sessionID, "goalq: the queue is already running.")
      return
    }
    if (action === "idle") {
      await notice(sessionID, "goalq: nothing to resume.")
      return
    }
    await notice(sessionID, "No goals are queued.")
  }

  const clear = async (sessionID: string) => {
    const removed = await withLock(sessionID, async () => {
      const queue = await readQueue(sessionID)
      await ctx.storage.remove(PREFIX + sessionID)
      publish?.(sessionID)
      return queue?.items.length ?? 0
    })
    if (removed === 0) {
      await notice(sessionID, "No goals are queued.")
      return
    }
    await notice(
      sessionID,
      `goalq: cleared ${removed} queued goal${removed === 1 ? "" : "s"}. An active /goal keeps running.`,
    )
  }

  const handleCommand = async (input: CommandInvocation) => {
    const sessionID = input.sessionID
    const raw = input.prompt.text.trim()
    const shuntCommand = /^shunt(?:\s+([\s\S]*))?$/i.exec(raw)
    if (shuntCommand) return shunt(sessionID, shuntCommand[1] ?? "")
    const editCommand = /^edit(?:\s+([\s\S]*))?$/i.exec(raw)
    if (editCommand) return openEditor(sessionID, editCommand[1] ?? "")
    const deleteCommand = /^delete(?:\s+([\s\S]*))?$/i.exec(raw)
    if (deleteCommand) return deleteWaiting(sessionID, deleteCommand[1] ?? "")
    const text = unquote(raw)
    const control = text.toLowerCase()

    if (text === "" || control === "status" || control === "list") return showStatus(sessionID)
    if (control === "help" || control === "-h" || control === "--help") throw new Error(USAGE)
    if (control === "resume") return resume(sessionID)
    if (control === "clear") return clear(sessionID)
    return enqueue(sessionID, text)
  }

  /** After a restart, pick up queues this location owns: finish reconciliation, then start the next pending goal. */
  const reconcileAll = async () => {
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix: PREFIX, after, limit: 100 })
      for (const entry of page.entries) {
        const queue = decodeQueue(entry.value)
        if (!queue || queue.directory !== ctx.location.directory || queue.paused) continue
        if (activeItem(queue)) await sync(queue.sessionID)
        else if (nextPending(queue)) await startNext(queue.sessionID)
      }
      after = page.next
    } while (after !== undefined)
  }

  const setup = async (): Promise<() => Promise<void>> => {
    await ctx.command.transform((editor) => {
      editor.add({
        name: "goalq",
        description: "queue /goal objectives and run them in order [status|list|shunt|edit|delete|resume|clear]",
        execute: (input) => handleCommand(input),
      })
    })

    const queueRpc = await ctx.rpc.register(QueueRpc, {
      get: async (input) => {
        const sessionID = (input as { sessionID?: unknown } | undefined)?.sessionID
        if (typeof sessionID !== "string") return null
        return (await readQueue(sessionID)) ?? null
      },
      saveEdit: (input) => saveEdit(input as SaveEditInput),
    })
    publish = (sessionID) => {
      void queueRpc.events.emit("changed", { sessionID }).catch((error) => log("could not publish the queue", error))
    }
    requestEdit = (request) => queueRpc.events.emit("editRequested", request)

    const unsubscribe = goal.events.on("changed", (event) => {
      const data = event.data
      if (!data?.sessionID || !data.goal) return
      if (event.location?.directory && event.location.directory !== ctx.location.directory) return
      void onGoalChanged(data.sessionID, data.goal).catch((error) => log("goal change handling failed", error))
    })

    void reconcileAll().catch((error) => log("queue reconciliation failed", error))

    return async () => {
      disposed = true
      publish = undefined
      requestEdit = undefined
      unsubscribe()
      await queueRpc.dispose()
    }
  }

  return { setup, handleCommand, onGoalChanged, sync, startNext, resume, clear }
}

export default Plugin.define({
  id: "goalq",
  setup: (ctx) => createGoalQ(ctx).setup(),
})

function isInterruption(reason: string) {
  return /^(Paused by the user|Stopped by the user|The server restarted while the goal was active)/i.test(reason)
}

function sameObjective(a: string, b: string) {
  return a.trim() === b.trim()
}

function samePending(item: GoalItem | undefined, checked: GoalItem) {
  return item?.id === checked.id && item.objective === checked.objective
}

function parseGoalNumber(text: string) {
  const position = Number(text)
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(position) ? position : undefined
}

function unavailableGoal(queue: GoalQueue | undefined, position: number) {
  return queue?.items[position - 1]
    ? `goalq: goal #${position} is not an unstarted waiting goal. Queue unchanged.`
    : `goalq: no goal #${position} in the queue. Use the numbers in the sidebar or /goalq list.`
}

function oneLine(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message
  return String(error)
}

function log(message: string, detail?: unknown) {
  console.error(`[goalq] ${message}`, detail ?? "")
}

// `/goalq "Ship the release"` and `/goalq Ship the release` set the same objective.
function unquote(text: string) {
  const quoted = /^(["'“‘])([\s\S]*)(["'”’])$/.exec(text)
  if (!quoted) return text
  const pairs: Record<string, string> = { '"': '"', "'": "'", "“": "”", "‘": "’" }
  return pairs[quoted[1] ?? ""] === quoted[3] ? (quoted[2] ?? "").trim() : text
}
