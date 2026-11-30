export type ItemStatus = "pending" | "active" | "complete" | "failed" | "skipped"

export interface GoalItem {
  readonly id: string
  readonly objective: string
  readonly status: ItemStatus
  /** The reviewer's evidence when complete, or why the item failed or was skipped. */
  readonly reason?: string
  /** The built-in `/goal` id this item is running as. */
  readonly goalID?: string
  readonly addedAt: number
  readonly startedAt?: number
  readonly finishedAt?: number
}

export interface GoalQueue {
  readonly version: 1
  readonly sessionID: string
  /** The location that owns this queue, so other locations ignore its events. */
  readonly directory: string
  items: GoalItem[]
  paused: boolean
  pauseReason?: string
  readonly createdAt: number
  updatedAt: number
}

export interface Counts {
  readonly complete: number
  readonly failed: number
  readonly skipped: number
  readonly pending: number
  readonly active: number
  readonly total: number
}

export function newQueue(sessionID: string, directory: string, now: number): GoalQueue {
  return {
    version: 1,
    sessionID,
    directory,
    items: [],
    paused: false,
    createdAt: now,
    updatedAt: now,
  }
}

export function addItem(queue: GoalQueue, objective: string, id: string, now: number): GoalQueue {
  return {
    ...queue,
    items: [...queue.items, { id, objective, status: "pending", addedAt: now }],
    updatedAt: now,
  }
}

export function setItemActive(queue: GoalQueue, id: string, now: number): GoalQueue {
  return updateItem(queue, id, (item) => ({ ...item, status: "active", startedAt: now }), now)
}

export function setItemGoal(queue: GoalQueue, id: string, goalID: string, now: number): GoalQueue {
  return updateItem(queue, id, (item) => ({ ...item, goalID }), now)
}

export function settleItem(
  queue: GoalQueue,
  id: string,
  status: Extract<ItemStatus, "complete" | "failed">,
  reason: string | undefined,
  now: number,
  goalID?: string,
): GoalQueue {
  return updateItem(
    queue,
    id,
    (item) => ({
      ...item,
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(goalID === undefined ? {} : { goalID }),
      finishedAt: now,
    }),
    now,
  )
}

/** A user pause or a server restart is not a failed goal. Keep it active so `/goal resume` can continue it. */
export function pauseQueue(queue: GoalQueue, reason: string, now: number): GoalQueue {
  return { ...queue, paused: true, pauseReason: reason, updatedAt: now }
}

export function unpauseQueue(queue: GoalQueue, now: number): GoalQueue {
  return { ...queue, paused: false, pauseReason: undefined, updatedAt: now }
}

/** Mark every pending item as skipped because the queue cannot safely continue. */
export function skipPending(queue: GoalQueue, reason: string, now: number): GoalQueue {
  return {
    ...queue,
    items: queue.items.map((item) =>
      item.status === "pending"
        ? { ...item, status: "skipped", reason, finishedAt: now }
        : item,
    ),
    updatedAt: now,
  }
}

/** `/goalq resume` overrides a dependency pause: skipped goals become pending again. */
export function reopenSkipped(queue: GoalQueue, now: number): GoalQueue {
  return {
    ...queue,
    items: queue.items.map((item) =>
      item.status === "skipped"
        ? { ...item, status: "pending", reason: undefined, finishedAt: undefined }
        : item,
    ),
    updatedAt: now,
  }
}

export function activeItem(queue: GoalQueue | undefined): GoalItem | undefined {
  return queue?.items.find((item) => item.status === "active")
}

export function nextPending(queue: GoalQueue | undefined): GoalItem | undefined {
  return queue?.items.find((item) => item.status === "pending")
}

export function waitingSlots(queue: GoalQueue) {
  const current = queue.items.findLastIndex((item) => item.status === "active")
  return queue.items.flatMap((item, index) =>
    index > current &&
    item.startedAt === undefined && item.goalID === undefined &&
    (item.status === "pending" || (queue.paused && item.status === "skipped"))
      ? [{ item, index }]
      : [],
  )
}

export function counts(queue: GoalQueue): Counts {
  return {
    complete: queue.items.filter((item) => item.status === "complete").length,
    failed: queue.items.filter((item) => item.status === "failed").length,
    skipped: queue.items.filter((item) => item.status === "skipped").length,
    pending: queue.items.filter((item) => item.status === "pending").length,
    active: queue.items.filter((item) => item.status === "active").length,
    total: queue.items.length,
  }
}

export function isTerminal(queue: GoalQueue): boolean {
  return queue.items.every((item) => item.status === "complete" || item.status === "failed" || item.status === "skipped")
}

export function checkbox(status: ItemStatus): string {
  switch (status) {
    case "complete":
      return "[✓]"
    case "failed":
      return "[×]"
    case "skipped":
      return "[~]"
    case "active":
      return "[>]"
    case "pending":
      return "[ ]"
  }
}

export function formatQueue(queue: GoalQueue): string {
  const tally = counts(queue)
  const header = `Goal queue - ${tally.complete}/${tally.total} complete`
  const lines = queue.items.map((item, index) => {
    const line = `${checkbox(item.status)} ${index + 1}. ${oneLine(item.objective)}`
    if (item.status !== "failed" && item.status !== "skipped") return line
    return `${line}\n    ${oneLine(item.reason ?? (item.status === "failed" ? "failed" : "skipped"))}`
  })

  const footer: string[] = []
  if (queue.paused) {
    footer.push(`Paused: ${oneLine(queue.pauseReason ?? "paused")}`)
    footer.push(
      activeItem(queue)
        ? "Run /goal resume to continue the active goal, or /goalq resume to continue the queue."
        : "Run /goalq resume to continue anyway.",
    )
  } else if (tally.total > 0 && isTerminal(queue)) {
    footer.push(
      `Finished: ${tally.complete} succeeded, ${tally.failed} failed, ${tally.skipped} skipped.`,
    )
  }

  return [header, ...lines, ...(footer.length === 0 ? [] : ["", ...footer])].join("\n")
}

export function summary(queue: GoalQueue): string {
  const tally = counts(queue)
  return `Goal queue finished: ${tally.complete} succeeded, ${tally.failed} failed, ${tally.skipped} skipped.`
}

function updateItem(
  queue: GoalQueue,
  id: string,
  update: (item: GoalItem) => GoalItem,
  now: number,
): GoalQueue {
  return {
    ...queue,
    items: queue.items.map((item) => (item.id === id ? update(item) : item)),
    updatedAt: now,
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

/**
 * Storage is plugin-owned, but a plugin upgrade or a hand-edited value should not crash the command.
 * Keep this intentionally permissive: require the fields the runner reads, not every optional field.
 */
export function decodeQueue(value: unknown): GoalQueue | undefined {
  if (value === null || typeof value !== "object") return undefined
  const queue = value as Partial<GoalQueue>
  if (queue.version !== 1) return undefined
  if (typeof queue.sessionID !== "string" || typeof queue.directory !== "string") return undefined
  if (typeof queue.createdAt !== "number" || typeof queue.updatedAt !== "number") return undefined
  if (typeof queue.paused !== "boolean") return undefined
  if (!Array.isArray(queue.items)) return undefined
  for (const item of queue.items) {
    if (item === null || typeof item !== "object") return undefined
    const candidate = item as Partial<GoalItem>
    if (typeof candidate.id !== "string" || typeof candidate.objective !== "string") return undefined
    if (!isStatus(candidate.status) || typeof candidate.addedAt !== "number") return undefined
  }
  return queue as GoalQueue
}

function isStatus(value: unknown): value is ItemStatus {
  return value === "pending" || value === "active" || value === "complete" || value === "failed" || value === "skipped"
}
