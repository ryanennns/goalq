import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { finishCandidates, jumpToFinish, rowMessageID, type MessageLike, type TreeNode } from "../src/jump.ts"
import type { GoalItem } from "../src/queue.ts"

class Node implements TreeNode {
  parent: Node | null = null
  isDestroyed = false
  readonly children: Node[] = []
  readonly id: string
  constructor(id: string) {
    this.id = id
  }
  add(...children: Node[]) {
    for (const child of children) {
      child.parent = this
      this.children.push(child)
    }
    return this
  }
  getChildren() {
    return this.children
  }
}

class Scroll extends Node {
  stickyScroll = true
  readonly calls: Array<{ kind: "into-view"; id: string; options: unknown } | { kind: "to"; position: number }> = []
  scrollTo(position: number) {
    this.calls.push({ kind: "to", position })
  }
  scrollChildIntoView(child: TreeNode, options?: unknown) {
    this.calls.push({ kind: "into-view", id: child.id ?? "", options })
  }
}

function host(rowIDs: string[]) {
  const scroll = new Scroll("")
  const content = new Node("")
  scroll.add(content)
  content.add(...rowIDs.map((id) => new Node(id).add(new Node(""))))
  const sidebar = new Node("sidebar").add(new Node("msg_sidebar_lookalike"))
  const root = new Node("root").add(new Node("").add(scroll), sidebar)
  return { root, scroll, content }
}

const message = (id: string, type: string, created: number): MessageLike => ({ id, type, time: { created } })

const item = (patch: Partial<GoalItem> = {}): GoalItem => ({
  id: "item_1",
  objective: "do the thing",
  status: "complete",
  addedAt: 0,
  startedAt: 100,
  finishedAt: 500,
  ...patch,
})

const messages = [
  message("msg_before", "assistant", 50),
  message("msg_kickoff", "synthetic", 100),
  message("msg_a1", "assistant", 200),
  message("msg_a2", "assistant", 400),
  message("msg_notice", "synthetic", 600),
]

const deps = (root: () => Node, list: () => MessageLike[], pageUp = () => {}) => ({
  root,
  messages: list,
  pageUp,
  wait: async () => {},
})

describe("finishCandidates", () => {
  test("prefers the goal's newest assistant reply before it finished, then other messages in the run", () => {
    assert.deepEqual(finishCandidates(messages, item()), ["msg_a2", "msg_a1", "msg_kickoff"])
  })

  test("ignores messages outside the goal's run", () => {
    assert.deepEqual(finishCandidates(messages, item({ startedAt: 300, finishedAt: 450 })), ["msg_a2"])
  })

  test("without startedAt, everything up to the finish is in range", () => {
    assert.deepEqual(finishCandidates(messages, item({ startedAt: undefined })), [
      "msg_a2",
      "msg_a1",
      "msg_before",
      "msg_kickoff",
    ])
  })

  test("an unfinished item has no candidates", () => {
    assert.deepEqual(finishCandidates(messages, item({ status: "active", finishedAt: undefined })), [])
  })
})

describe("rowMessageID", () => {
  test("reads boundary ids and part row ids", () => {
    assert.equal(rowMessageID("msg_a2"), "msg_a2")
    assert.equal(rowMessageID("session-part:msg_a2:prt_1"), "msg_a2")
    assert.equal(rowMessageID(""), undefined)
    assert.equal(rowMessageID("session-part:"), undefined)
  })
})

describe("jumpToFinish", () => {
  test("scrolls the transcript to the message where the goal finished", async () => {
    const { root, scroll } = host(["msg_before", "msg_kickoff", "msg_a1", "msg_a2", "msg_notice"])
    const result = await jumpToFinish(item(), deps(() => root, () => messages))
    assert.equal(result, "jumped")
    assert.equal(scroll.stickyScroll, false)
    assert.deepEqual(scroll.calls, [{ kind: "into-view", id: "msg_a2", options: { align: "start", inset: 1 } }])
  })

  test("finds a message whose rows are part rows", async () => {
    const { root, scroll } = host(["msg_a1", "session-part:msg_a2:prt_text", "session-part:msg_a2:prt_tool"])
    assert.equal(await jumpToFinish(item(), deps(() => root, () => messages)), "jumped")
    assert.deepEqual(scroll.calls.at(-1), {
      kind: "into-view",
      id: "session-part:msg_a2:prt_text",
      options: { align: "start", inset: 1 },
    })
  })

  test("falls back to an earlier message of the run when the final reply has no row", async () => {
    const { root, scroll } = host(["msg_kickoff", "msg_a1", "msg_notice"])
    assert.equal(await jumpToFinish(item(), deps(() => root, () => messages)), "jumped")
    assert.equal((scroll.calls.at(-1) as { id: string }).id, "msg_a1")
  })

  test("pages up to mount older rows when the message is not mounted yet", async () => {
    const { root, scroll, content } = host(["msg_notice"])
    let pages = 0
    const result = await jumpToFinish(
      item(),
      deps(
        () => root,
        () => messages,
        () => {
          pages++
          const older = ["msg_kickoff", "msg_a1", "msg_a2"].map((id) => new Node(id))
          for (const row of older) row.parent = content
          content.children.unshift(...older)
        },
      ),
    )
    assert.equal(result, "jumped")
    assert.equal(pages, 1)
    assert.deepEqual(scroll.calls, [
      { kind: "to", position: 0 },
      { kind: "into-view", id: "msg_a2", options: { align: "start", inset: 1 } },
    ])
  })

  test("pages up while older history loads into the message list", async () => {
    const { root, scroll, content } = host(["msg_notice"])
    let loaded = [messages[4]!]
    const result = await jumpToFinish(
      item(),
      deps(
        () => root,
        () => loaded,
        () => {
          loaded = messages
          const row = new Node("msg_a2")
          row.parent = content
          content.children.unshift(row)
        },
      ),
    )
    assert.equal(result, "jumped")
    assert.equal((scroll.calls.at(-1) as { id: string }).id, "msg_a2")
  })

  test("gives up at the start of the session", async () => {
    const { root } = host(["msg_notice"])
    let pages = 0
    const result = await jumpToFinish(item(), deps(() => root, () => messages, () => pages++))
    assert.equal(result, "not-found")
    assert.ok(pages > 0 && pages < 10, `paged ${pages} times`)
  })

  test("skips nodes with no id or no children, like the host's text spans", async () => {
    const { root, scroll, content } = host(["msg_a1", "msg_a2"])
    const span = { parent: content, isDestroyed: false } as unknown as Node
    content.children.unshift(span)
    content.children[1]!.children.push({ id: undefined, parent: content.children[1]!, getChildren: () => [] } as unknown as Node)
    assert.equal(await jumpToFinish(item(), deps(() => root, () => messages)), "jumped")
    assert.equal((scroll.calls.at(-1) as { id: string }).id, "msg_a2")
  })

  test("ignores look-alike ids outside the transcript", async () => {
    const { root } = host([])
    const result = await jumpToFinish(
      item({ startedAt: 0 }),
      deps(() => root, () => [message("msg_sidebar_lookalike", "assistant", 10)]),
      { attempts: 2 },
    )
    assert.equal(result, "not-found")
  })

  test("does not move for goals that have not finished or never ran", async () => {
    const { root, scroll } = host(["msg_a2"])
    const list = () => messages
    assert.equal(
      await jumpToFinish(item({ status: "active", finishedAt: undefined }), deps(() => root, list)),
      "not-finished",
    )
    assert.equal(await jumpToFinish(item({ status: "pending", startedAt: undefined, finishedAt: undefined }), deps(() => root, list)), "not-finished")
    assert.equal(await jumpToFinish(item({ status: "skipped" }), deps(() => root, list)), "never-ran")
    assert.deepEqual(scroll.calls, [])
    assert.equal(scroll.stickyScroll, true)
  })
})
