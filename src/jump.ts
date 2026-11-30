import type { GoalItem } from "./queue.ts"

export interface TreeNode {
  readonly id?: string
  readonly parent: TreeNode | null
  readonly isDestroyed?: boolean
  getChildren?(): readonly TreeNode[]
}

function childrenOf(node: TreeNode): readonly TreeNode[] {
  return typeof node.getChildren === "function" ? (node.getChildren() ?? []) : []
}

export interface ScrollNode extends TreeNode {
  stickyScroll: boolean
  scrollTo(position: number): void
  scrollChildIntoView(child: TreeNode, options?: { align?: "nearest" | "start" | "end"; inset?: number }): void
}

export interface MessageLike {
  readonly id: string
  readonly type: string
  readonly time: { readonly created: number }
}

export type JumpResult = "jumped" | "not-finished" | "never-ran" | "not-found"

export interface JumpDeps {
  root(): TreeNode
  messages(): readonly MessageLike[]
  pageUp(): void
  wait(ms: number): Promise<void>
}

const PART_PREFIX = "session-part:"

export function finishCandidates(messages: readonly MessageLike[], item: GoalItem): string[] {
  const finishedAt = item.finishedAt
  if (finishedAt === undefined) return []
  const startedAt = item.startedAt ?? Number.NEGATIVE_INFINITY
  const run = [...messages]
    .reverse()
    .filter((message) => message.time.created <= finishedAt && message.time.created >= startedAt)
    .sort((a, b) => b.time.created - a.time.created)
  return [
    ...run.filter((message) => message.type === "assistant"),
    ...run.filter((message) => message.type !== "assistant"),
  ].map((message) => message.id)
}

export function rowMessageID(id: unknown): string | undefined {
  if (typeof id !== "string") return undefined
  if (id.startsWith(PART_PREFIX)) {
    const rest = id.slice(PART_PREFIX.length)
    const end = rest.indexOf(":")
    return end > 0 ? rest.slice(0, end) : undefined
  }
  return id === "" ? undefined : id
}

export function isScrollNode(node: TreeNode | null | undefined): node is ScrollNode {
  const candidate = node as Partial<ScrollNode> | null | undefined
  return (
    typeof candidate?.scrollChildIntoView === "function" &&
    typeof candidate.scrollTo === "function" &&
    "stickyScroll" in candidate
  )
}

export function scrollAncestor(node: TreeNode): ScrollNode | undefined {
  for (let current = node.parent; current; current = current.parent) if (isScrollNode(current)) return current
  return undefined
}

export function findRows(root: TreeNode, wanted: ReadonlySet<string>): Map<string, TreeNode> {
  const found = new Map<string, TreeNode>()
  if (wanted.size === 0) return found
  const stack: TreeNode[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.isDestroyed) continue
    const messageID = rowMessageID(node.id)
    if (messageID !== undefined && wanted.has(messageID) && !found.has(messageID) && scrollAncestor(node)) {
      found.set(messageID, node)
      continue
    }
    const children = childrenOf(node)
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]!)
  }
  return found
}

export function findTarget(root: TreeNode, candidates: readonly string[]): TreeNode | undefined {
  const rows = findRows(root, new Set(candidates))
  for (const id of candidates) {
    const row = rows.get(id)
    if (row) return row
  }
  return undefined
}

function transcript(root: TreeNode, messages: readonly MessageLike[]): ScrollNode | undefined {
  const rows = findRows(root, new Set(messages.map((message) => message.id)))
  for (const row of rows.values()) {
    const scroll = scrollAncestor(row)
    if (scroll) return scroll
  }
  return undefined
}

function firstRowID(scroll: ScrollNode | undefined) {
  const stack: TreeNode[] = scroll ? [scroll] : []
  while (stack.length > 0) {
    const node = stack.shift()!
    if (rowMessageID(node.id) !== undefined && node !== scroll) return node.id
    stack.push(...childrenOf(node))
  }
  return undefined
}

export async function jumpToFinish(
  item: GoalItem,
  deps: JumpDeps,
  options: { attempts?: number; delay?: number } = {},
): Promise<JumpResult> {
  if (item.status === "skipped") return "never-ran"
  if ((item.status !== "complete" && item.status !== "failed") || item.finishedAt === undefined) return "not-finished"

  const attempts = options.attempts ?? 25
  const delay = options.delay ?? 80
  let previousTop: string | undefined
  let unchanged = 0
  for (let attempt = 0; ; attempt++) {
    const root = deps.root()
    const messages = deps.messages()
    const target = findTarget(root, finishCandidates(messages, item))
    const scroll = target && scrollAncestor(target)
    if (target && scroll) {
      scroll.stickyScroll = false
      scroll.scrollChildIntoView(target, { align: "start", inset: 1 })
      return "jumped"
    }
    if (attempt >= attempts) return "not-found"

    const box = transcript(root, messages)
    const top = firstRowID(box)
    if (top !== undefined && top === previousTop) unchanged++
    else unchanged = 0
    if (unchanged >= 6) return "not-found"
    previousTop = top
    if (box) {
      box.stickyScroll = false
      box.scrollTo(0)
    }
    deps.pageUp()
    await deps.wait(delay)
  }
}
