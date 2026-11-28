import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { createGoalQ } from "../src/index.ts"
import { parseAchievability } from "../src/judge.ts"
import { checkbox, decodeQueue, formatQueue, newQueue, addItem, setItemActive, settleItem, skipPending } from "../src/queue.ts"

const DIRECTORY = "/tmp/goalq-test"
const SESSION = "ses_test"
const KEY = `goalq:queue:${SESSION}`

interface GoalState {
  id: string
  objective: string
  status: "active" | "paused" | "complete"
  reason?: string
  rounds: number
  maxRounds: number
  updatedAt: number
}

interface GoalEvent {
  type: string
  location: { directory: string }
  data: { sessionID: string; goal: GoalState | null }
}

class MemoryStorage {
  readonly values = new Map<string, unknown>()

  async get(key: string) {
    const value = this.values.get(key)
    return value === undefined ? undefined : structuredClone(value)
  }
  async set(key: string, value: unknown) {
    this.values.set(key, structuredClone(value))
  }
  async remove(key: string) {
    this.values.delete(key)
  }
  async scan(input: { prefix: string; after?: string; limit?: number }) {
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(input.prefix) && (input.after === undefined || key > input.after))
      .sort()
    const limit = input.limit ?? 100
    const selected = keys.slice(0, limit)
    return {
      entries: selected.map((key) => ({ key, value: structuredClone(this.values.get(key)) })),
      next: keys.length > limit ? selected.at(-1) : undefined,
    }
  }
}

class FakeGoals {
  readonly states = new Map<string, GoalState | null>()
  readonly listeners = new Set<(event: GoalEvent) => void>()
  nextID = 0

  readonly client = {
    get: async (input: { sessionID: string }) => this.states.get(input.sessionID) ?? null,
    events: {
      on: (_name: "changed", handler: (event: GoalEvent) => void) => {
        this.listeners.add(handler)
        return () => this.listeners.delete(handler)
      },
    },
  }

  create(sessionID: string, objective: string) {
    const state: GoalState = {
      id: `g${++this.nextID}`,
      objective,
      status: "active",
      rounds: 0,
      maxRounds: 50,
      updatedAt: Date.now(),
    }
    this.set(sessionID, state)
    return state
  }

  set(sessionID: string, state: GoalState) {
    this.states.set(sessionID, state)
    const event: GoalEvent = {
      type: "rpc.opencode.goal.changed",
      location: { directory: DIRECTORY },
      data: { sessionID, goal: state },
    }
    for (const listener of this.listeners) listener(event)
  }

  update(sessionID: string, update: Partial<GoalState>) {
    const current = this.states.get(sessionID)
    assert.ok(current, "a goal should exist")
    this.set(sessionID, { ...current, ...update, updatedAt: Date.now() })
  }
}

interface Harness {
  readonly runtime: ReturnType<typeof createGoalQ>
  readonly storage: MemoryStorage
  readonly goals: FakeGoals
  readonly commands: { sessionID: string; name: string; text: string }[]
  readonly notices: string[]
  readonly generations: string[]
  readonly command: { execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void> }
  rpcGet(sessionID: string): Promise<unknown>
  readonly rpcEvents: { name: string; data: unknown }[]
  setAchievable(value: "yes" | "no" | "garbage"): void
}

async function harness(): Promise<Harness> {
  const storage = new MemoryStorage()
  const goals = new FakeGoals()
  const commands: { sessionID: string; name: string; text: string }[] = []
  const notices: string[] = []
  const generations: string[] = []
  const queueHandlers = new Map<string, (input: unknown) => Promise<unknown>>()
  const queueEvents: { name: string; data: unknown }[] = []
  let achievable: "yes" | "no" | "garbage" = "yes"
  let command: Harness["command"] | undefined

  const ctx = {
    location: { directory: DIRECTORY },
    storage,
    session: {
      command: async (input: { sessionID: string; name: string; text: string }) => {
        commands.push(input)
        if (input.name === "goal" && input.text.toLowerCase() === "resume") {
          const current = goals.states.get(input.sessionID)
          if (current) goals.update(input.sessionID, { status: "active", reason: undefined })
          return
        }
        goals.create(input.sessionID, input.text)
      },
      synthetic: async (input: { text: string; description: string; resume: boolean }) => {
        assert.equal(input.description, input.text, "the terminal displays the description")
        assert.equal(input.resume, false, "notices must not start a turn")
        notices.push(input.description)
        return {}
      },
      generate: async (input: { prompt: string }) => {
        generations.push(input.prompt)
        if (achievable === "garbage") return { text: "I could not decide." }
        return {
          text:
            achievable === "yes"
              ? '{"achievable":"yes","reason":"the next goal is independent"}'
              : '{"achievable":"no","reason":"the next goal needs the failed result"}',
        }
      },
    },
    command: {
      list: async () => ({ data: [{ name: "goal" }, { name: "goalq" }], location: { directory: DIRECTORY } }),
      transform: async (edit: (editor: { add: (definition: Harness["command"]) => void }) => void) => {
        edit({ add: (definition) => (command = definition) })
        return { dispose: async () => {} }
      },
      reload: async () => {},
    },
    rpc: Object.assign(() => goals.client, {
      register: async (
        _definition: unknown,
        handlers: Record<string, (input: unknown) => Promise<unknown>>,
      ) => {
        for (const [name, handler] of Object.entries(handlers)) queueHandlers.set(name, handler)
        return {
          dispose: async () => queueHandlers.clear(),
          events: {
            emit: async (name: string, data: unknown) => {
              queueEvents.push({ name, data })
            },
          },
        }
      },
    }),
  }

  const runtime = createGoalQ(ctx as unknown as Parameters<typeof createGoalQ>[0])
  await runtime.setup()
  assert.ok(command, "the goalq command should be registered")

  return {
    runtime,
    storage,
    goals,
    commands,
    notices,
    generations,
    command,
    rpcGet: async (sessionID) => (await queueHandlers.get("get")?.({ sessionID })) ?? null,
    rpcEvents: queueEvents,
    setAchievable(value) {
      achievable = value
    },
  }
}

async function run(command: Harness["command"], text: string) {
  await command.execute({ sessionID: SESSION, prompt: { text } })
}

async function waitFor(condition: () => boolean | Promise<boolean>, label: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting for ${label}`)
}

async function queueOf(storage: MemoryStorage) {
  return decodeQueue(await storage.get(KEY))
}

describe("goalq command", () => {
  test("queues goals and starts the next one when the previous goal completes", async () => {
    const test = await harness()

    await run(test.command, "init a new Vue3 TS App")
    assert.deepEqual(
      test.commands.map((entry) => entry.text),
      ["init a new Vue3 TS App"],
    )

    await run(test.command, "create a todo app")
    assert.equal(test.commands.length, 1, "the second goal waits for the first")

    let queue = await queueOf(test.storage)
    assert.ok(queue)
    assert.equal(queue.items[0]?.status, "active")
    assert.equal(queue.items[1]?.status, "pending")

    test.goals.update(SESSION, { status: "complete", reason: "the app scaffold exists and builds" })
    await waitFor(() => test.commands.length === 2, "the second goal to start")
    assert.equal(test.commands[1]?.text, "create a todo app")

    test.goals.update(SESSION, { status: "complete", reason: "the todo app works" })
    await waitFor(() => test.notices.some((notice) => notice.startsWith("Goal queue finished")), "the finish notice")

    queue = await queueOf(test.storage)
    assert.ok(queue)
    assert.deepEqual(
      queue.items.map((item) => item.status),
      ["complete", "complete"],
    )

    await run(test.command, "status")
    const status = test.notices.at(-1)
    assert.ok(status)
    assert.match(status, /Goal queue - 2\/2 complete/)
    assert.match(status, /\[✓\] 1\. init a new Vue3 TS App/)
    assert.match(status, /\[✓\] 2\. create a todo app/)
  })

  test("a failed goal continues when the next goal is still achievable", async () => {
    const test = await harness()
    await run(test.command, "create the backend")
    await run(test.command, "create the frontend")
    await run(test.command, "document the API")

    test.goals.update(SESSION, { status: "paused", reason: "tests failed and the API does not build" })
    await waitFor(() => test.commands.length === 2, "the next goal to start")

    assert.equal(test.commands[1]?.text, "create the frontend")
    assert.equal(test.generations.length, 1)
    assert.match(test.generations[0] ?? "", /<failed_goal>\s*create the backend\s*<\/failed_goal>/)
    assert.match(test.generations[0] ?? "", /<next_goal>\s*create the frontend\s*<\/next_goal>/)

    const queue = await queueOf(test.storage)
    assert.ok(queue)
    assert.equal(queue.items[0]?.status, "failed")
    assert.equal(queue.items[1]?.status, "active")
    assert.equal(queue.items[2]?.status, "pending")

    await run(test.command, "status")
    const status = test.notices.at(-1)
    assert.ok(status)
    assert.match(status, /\[×\] 1\. create the backend/)
    assert.match(status, /\[>\] 2\. create the frontend/)
    assert.match(status, /\[ \] 3\. document the API/)
  })

  test("a failed goal pauses the queue and marks remaining goals ~ when the next goal is not achievable", async () => {
    const test = await harness()
    test.setAchievable("no")

    await run(test.command, "init a new Vue3 TS App")
    await run(test.command, "create a todo app")
    await run(test.command, "init a git repo in the app")
    await run(test.command, "create a GitHub repo for the app")

    test.goals.update(SESSION, { status: "paused", reason: "the scaffold could not be created" })
    await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the queue to pause")

    const queue = await queueOf(test.storage)
    assert.ok(queue)
    assert.equal(test.commands.length, 1, "no later goal may start")
    assert.equal(queue.paused, true)
    assert.deepEqual(
      queue.items.map((item) => item.status),
      ["failed", "skipped", "skipped", "skipped"],
    )
    assert.match(queue.pauseReason ?? "", /goal 2 is not achievable/)

    await run(test.command, "status")
    const status = test.notices.at(-1)
    assert.ok(status)
    assert.match(status, /\[×\] 1\. init a new Vue3 TS App/)
    assert.match(status, /\[~\] 2\. create a todo app/)
    assert.match(status, /\[~\] 3\. init a git repo in the app/)
    assert.match(status, /\[~\] 4\. create a GitHub repo for the app/)
    assert.match(status, /Run \/goalq resume to continue anyway\./)

    test.setAchievable("yes")
    await run(test.command, "resume")
    await waitFor(() => test.commands.length === 2, "the reopened goal to start")

    const resumed = await queueOf(test.storage)
    assert.ok(resumed)
    assert.deepEqual(
      resumed.items.map((item) => item.status),
      ["failed", "active", "pending", "pending"],
    )
  })

  test("pauses conservatively when the evaluator gives no usable answer", async () => {
    const test = await harness()
    test.setAchievable("garbage")
    await run(test.command, "build the parser")
    await run(test.command, "write parser tests")

    test.goals.update(SESSION, { status: "paused", reason: "parser failed" })
    await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the queue to pause")

    const queue = await queueOf(test.storage)
    assert.ok(queue)
    assert.equal(queue.paused, true)
    assert.equal(queue.items[1]?.status, "skipped")
    assert.match(queue.pauseReason ?? "", /no usable answer/)
    assert.equal(test.commands.length, 1)
  })

  test("a single failed goal finishes the queue without starting anything else", async () => {
    const test = await harness()
    await run(test.command, "write the report")
    test.goals.update(SESSION, { status: "paused", reason: "the report could not be built" })

    await waitFor(() => test.notices.some((notice) => notice.startsWith("Goal queue finished")), "the finish notice")
    const queue = await queueOf(test.storage)
    assert.ok(queue)
    assert.equal(queue.items[0]?.status, "failed")
    assert.equal(queue.paused, false)
    assert.match(test.notices.at(-1) ?? "", /0 succeeded, 1 failed/)
  })

  test("status works with no queue and clear removes the queue", async () => {
    const test = await harness()
    await run(test.command, "status")
    assert.match(test.notices.at(-1) ?? "", /Goal queue is empty/)

    await run(test.command, "goal one")
    await run(test.command, "clear")
    assert.match(test.notices.at(-1) ?? "", /cleared 1 queued goal/)
    assert.equal(await queueOf(test.storage), undefined)

    await run(test.command, "status")
    assert.match(test.notices.at(-1) ?? "", /Goal queue is empty/)
  })

  test("list is an alias for status and does not enqueue", async () => {
    const test = await harness()
    await run(test.command, "goal one")
    await run(test.command, "goal two")
    const before = await queueOf(test.storage)

    await run(test.command, "list")
    assert.equal(test.notices.at(-1), "Goal queue - 0/2 complete\n[>] 1. goal one\n[ ] 2. goal two")

    const after = await queueOf(test.storage)
    assert.deepEqual(after, before)
    assert.equal(test.commands.length, 1)
  })

  test("the queue rpc exposes the queue and publishes changes", async () => {
    const test = await harness()
    await run(test.command, "write the report")

    const queue = (await test.rpcGet(SESSION)) as { items: { objective: string; status: string }[] } | null
    assert.ok(queue)
    assert.equal(queue.items[0]?.objective, "write the report")
    assert.equal(queue.items[0]?.status, "active")
    assert.deepEqual(test.rpcEvents.at(-1), { name: "changed", data: { sessionID: SESSION } })

    await run(test.command, "clear")
    assert.equal(await test.rpcGet(SESSION), null)
    assert.deepEqual(test.rpcEvents.at(-1), { name: "changed", data: { sessionID: SESSION } })
  })

  test("a user pause is not counted as a failure", async () => {
    const test = await harness()
    await run(test.command, "do a long task")
    test.goals.update(SESSION, { status: "paused", reason: "Paused by the user" })
    await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the queue to pause")

    const queue = await queueOf(test.storage)
    assert.ok(queue)
    assert.equal(queue.items[0]?.status, "active")
    assert.equal(queue.paused, true)
    assert.equal(queue.pauseReason, "Paused by the user")

    await run(test.command, "resume")
    await waitFor(() => test.commands.at(-1)?.text === "resume", "the goal to resume")
    const resumed = await queueOf(test.storage)
    assert.ok(resumed)
    assert.equal(resumed.paused, false)
    assert.equal(resumed.items[0]?.status, "active")
  })
})

describe("achievability parsing", () => {
  test("accepts bare and fenced JSON, booleans and yes/no", () => {
    assert.deepEqual(parseAchievability('{"achievable":"yes","reason":"independent"}'), {
      achievable: true,
      reason: "independent",
    })
    assert.deepEqual(parseAchievability('```json\n{"achievable":"no","reason":"depends on the API"}\n```'), {
      achievable: false,
      reason: "depends on the API",
    })
    assert.equal(parseAchievability('{"achievable":true,"reason":"fine"}')?.achievable, true)
    assert.equal(parseAchievability('{"achievable":false,"reason":"blocked"}')?.achievable, false)
  })

  test("rejects an answer without a usable verdict", () => {
    assert.equal(parseAchievability("I could not decide."), undefined)
    assert.equal(parseAchievability('{"achievable":"maybe","reason":"unclear"}'), undefined)
    assert.equal(parseAchievability('{"achievable":"yes"}'), undefined)
  })
})

describe("queue formatting", () => {
  test("uses the requested checkboxes for every state", () => {
    assert.equal(checkbox("complete"), "[✓]")
    assert.equal(checkbox("failed"), "[×]")
    assert.equal(checkbox("skipped"), "[~]")
    assert.equal(checkbox("active"), "[>]")
    assert.equal(checkbox("pending"), "[ ]")
  })

  test("renders completed, failed, skipped, active and pending items in order", () => {
    let queue = newQueue(SESSION, DIRECTORY, 1)
    queue = addItem(queue, "one", "1", 1)
    queue = addItem(queue, "two", "2", 1)
    queue = addItem(queue, "three", "3", 1)
    queue = settleItem(setItemActive(queue, "1", 2), "1", "complete", "done", 3)
    queue = settleItem(setItemActive(queue, "2", 2), "2", "failed", "broke", 3)
    queue = skipPending(queue, "cannot continue", 4)
    queue = addItem(queue, "four", "4", 5)
    queue = setItemActive(queue, "3", 6)

    const text = formatQueue(queue)
    assert.match(text, /Goal queue - 1\/4 complete/)
    assert.match(text, /\[✓\] 1\. one/)
    assert.match(text, /\[×\] 2\. two\n    broke/)
    assert.match(text, /\[>\] 3\. three/)
    assert.match(text, /\[ \] 4\. four/)
  })
})
