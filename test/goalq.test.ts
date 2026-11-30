import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { registerGoalEditor } from "../src/edit-tui.ts"
import { createGoalQ } from "../src/index.ts"
import { parseAchievability } from "../src/judge.ts"
import { checkbox, decodeQueue, formatQueue, newQueue, addItem, setItemActive, settleItem, skipPending } from "../src/queue.ts"
import type { EditRequest, SaveEditInput, SaveEditResult } from "../src/rpc.ts"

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
  rpcSaveEdit(input: SaveEditInput): Promise<SaveEditResult>
  readonly rpcEvents: { name: string; data: unknown }[]
  setAchievable(value: "yes" | "no" | "garbage"): void
}

async function harness(evaluate?: (prompt: string) => Promise<"yes" | "no">): Promise<Harness> {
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
        const verdict = evaluate ? await evaluate(input.prompt) : achievable
        if (verdict === "garbage") return { text: "I could not decide." }
        return {
          text:
            verdict === "yes"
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
    rpcSaveEdit: async (input) => {
      const saveEdit = queueHandlers.get("saveEdit")
      assert.ok(saveEdit)
      return (await saveEdit(input)) as SaveEditResult
    },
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

async function openEdit(test: Harness, position: number) {
  await run(test.command, `edit ${position}`)
  const event = test.rpcEvents.at(-1)
  assert.equal(event?.name, "editRequested")
  const request = event?.data as EditRequest
  assert.equal(request.sessionID, SESSION)
  assert.equal(request.position, position)
  return request
}

function saveInput(request: EditRequest, objective: string): SaveEditInput {
  return { sessionID: request.sessionID, itemID: request.itemID, original: request.objective, objective }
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

  test("shunt uses sidebar numbers to move waiting goals without moving history or the current goal", async () => {
    const test = await harness()
    for (const objective of ["Done", "Current", "A", "B", "C"]) await run(test.command, objective)
    test.goals.update(SESSION, { status: "complete" })
    await waitFor(async () => (await queueOf(test.storage))?.items[1]?.goalID === "g2", "Current to start")
    const before = await queueOf(test.storage)
    assert.ok(before)

    await run(test.command, "shunt")
    assert.equal(test.notices.at(-1), "Waiting goals — sidebar numbers:\n3. A\n4. B\n5. C")
    assert.deepEqual(await queueOf(test.storage), before)

    const events = test.rpcEvents.length
    await run(test.command, "shunt 4 +1")
    assert.match(test.notices.at(-1) ?? "", /shunted "B" from #4 to #3/)
    const moved = await queueOf(test.storage)
    assert.deepEqual(moved?.items, [before.items[0], before.items[1], before.items[3], before.items[2], before.items[4]])
    assert.deepEqual(await test.rpcGet(SESSION), moved)
    assert.deepEqual(test.rpcEvents.slice(events), [{ name: "changed", data: { sessionID: SESSION } }])

    await run(test.command, "shunt 4 -1")
    assert.match(test.notices.at(-1) ?? "", /shunted "A" from #4 to #5/)
    await run(test.command, "shunt 5 +2")
    const reordered = await queueOf(test.storage)
    assert.deepEqual(reordered?.items.map((item) => item.objective), ["Done", "Current", "A", "B", "C"])
    assert.deepEqual(test.commands.map((entry) => entry.text), ["Done", "Current"])

    await run(test.command, "shunt 4 +1")
    test.goals.update(SESSION, { status: "complete" })
    await waitFor(() => test.commands.length === 3, "the promoted goal to start")
    assert.equal(test.commands.at(-1)?.text, "B")
  })

  test("shunt rejects malformed or out-of-range moves without writing or starting a goal", async () => {
    const test = await harness()
    await run(test.command, "shunt")
    assert.match(test.notices.at(-1) ?? "", /no goals waiting/)
    for (const objective of ["Current", "A", "B"]) await run(test.command, objective)
    const before = await queueOf(test.storage)
    const events = test.rpcEvents.length

    for (const input of ["shunt 2", "shunt 0 +1", "shunt 2 1", "shunt 2 +0", "shunt 2 +1 extra", "shunt 1 +9007199254740992"]) {
      await run(test.command, input)
      assert.match(test.notices.at(-1) ?? "", /Usage: \/goalq shunt/)
    }
    await run(test.command, "shunt 4 +1")
    assert.match(test.notices.at(-1) ?? "", /no goal #4 in the queue/)
    await run(test.command, "shunt 1 -1")
    assert.match(test.notices.at(-1) ?? "", /goal #1 is not an unstarted waiting goal/)
    for (const input of ["shunt 2 +1", "shunt 3 -1"]) {
      await run(test.command, input)
      assert.match(test.notices.at(-1) ?? "", /Queue unchanged/)
    }
    assert.deepEqual(await queueOf(test.storage), before)
    assert.equal(test.rpcEvents.length, events)
    assert.equal(test.commands.length, 1)

    await run(test.command, '"shunt a train at the yard"')
    assert.equal((await queueOf(test.storage))?.items.at(-1)?.objective, "shunt a train at the yard")
  })

  test("shunt reorders skipped goals without unpausing the queue or changing failed history", async () => {
    const test = await harness()
    test.setAchievable("no")
    for (const objective of ["Fails", "A", "B"]) await run(test.command, objective)
    test.goals.update(SESSION, { status: "paused", reason: "the setup failed" })
    await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the dependency pause")
    const before = await queueOf(test.storage)
    assert.ok(before)

    await run(test.command, "shunt 3 +1")
    const moved = await queueOf(test.storage)
    assert.deepEqual(moved?.items, [before.items[0], before.items[2], before.items[1]])
    assert.equal(moved?.paused, true)
    assert.equal(moved?.pauseReason, before.pauseReason)
    assert.equal(test.commands.length, 1)

    await run(test.command, "resume")
    assert.equal(test.commands.at(-1)?.text, "B")
  })

  for (const original of ["yes", "no"] as const) {
    test(`shunt invalidates a stale ${original} dependency verdict when the next goal changes`, async () => {
      let release: (() => void) | undefined
      const gate = new Promise<void>((resolve) => (release = resolve))
      const test = await harness(async (prompt) => {
        if (prompt.includes("<next_goal>\nOriginally next\n</next_goal>")) {
          await gate
          return original
        }
        return original === "yes" ? "no" : "yes"
      })
      for (const objective of ["Fails", "Originally next", "Promoted"]) await run(test.command, objective)
      test.goals.update(SESSION, { status: "paused", reason: "the setup failed" })
      await waitFor(() => test.generations.length === 1, "the first dependency check")

      await run(test.command, "shunt 3 +1")
      assert.equal(test.commands.length, 1)
      release?.()
      await waitFor(() => test.generations.length === 2, "the promoted goal to be evaluated")
      assert.match(test.generations[1] ?? "", /<next_goal>\s*Promoted\s*<\/next_goal>/)
      if (original === "yes") {
        await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the queue to pause")
        assert.equal(test.commands.length, 1)
      } else {
        await waitFor(() => test.commands.length === 2, "the promoted goal to start")
        assert.equal(test.commands.at(-1)?.text, "Promoted")
      }
    })
  }

  test("edit opens a prefilled terminal dialog by sidebar number, Escape cancels, and Enter saves in place", async () => {
    const test = await harness()
    for (const objective of ["Current", "First waiting", "Original\nsecond line"]) await run(test.command, objective)
    const before = await queueOf(test.storage)
    assert.ok(before)
    const request = await openEdit(test, 3)
    assert.equal(request.itemID, before.items[2]?.id)
    assert.equal(request.objective, "Original\nsecond line")
    assert.deepEqual(await queueOf(test.storage), before)

    let listener: ((event: { data: EditRequest; location: { directory: string } }) => Promise<void>) | undefined
    let result: string | undefined
    let visibleSession = "ses_other"
    const dialogs: { title: string; value: string }[] = []
    const toasts: string[] = []
    const saves: SaveEditInput[] = []
    const context = {
      client: {
        rpc: () => ({
          events: {
            on: (name: string, handle: typeof listener) => {
              assert.equal(name, "editRequested")
              listener = handle
              return () => (listener = undefined)
            },
          },
          saveEdit: (input: SaveEditInput, options: { location: { directory: string } }) => {
            assert.equal(options.location.directory, DIRECTORY)
            saves.push(input)
            return test.rpcSaveEdit(input)
          },
        }),
      },
      ui: {
        router: { current: () => ({ type: "session", sessionID: visibleSession }) },
        toast: { show: (toast: { message: string }) => toasts.push(toast.message) },
        dialog: {
          prompt: async (options: { title: string; value: string }) => {
            dialogs.push({ title: options.title, value: options.value })
            return result
          },
        },
      },
    }
    const dispose = registerGoalEditor(context as unknown as Parameters<typeof registerGoalEditor>[0])
    const event = { data: request, location: { directory: DIRECTORY } }
    assert.ok(listener)
    await listener(event)
    assert.deepEqual(dialogs, [], "don't open a dialog in another session")

    visibleSession = SESSION
    await listener(event)
    assert.deepEqual(dialogs, [{ title: "Edit goal #3", value: "Original\nsecond line" }])
    assert.deepEqual(saves, [], "canceling the dialog doesn't submit an edit")
    assert.deepEqual(await queueOf(test.storage), before)

    result = "  Revised\nsecond line  "
    await listener(event)
    assert.deepEqual(saves, [saveInput(request, result)])
    assert.deepEqual(toasts, ["Goal prompt updated."])
    const updated = await queueOf(test.storage)
    assert.deepEqual(updated?.items, [before.items[0], before.items[1], { ...before.items[2], objective: "Revised\nsecond line" }])
    assert.deepEqual(await test.rpcGet(SESSION), updated)
    assert.deepEqual(test.rpcEvents.at(-1), { name: "changed", data: { sessionID: SESSION } })
    assert.equal(test.commands.length, 1, "editing doesn't start a goal")

    test.goals.update(SESSION, { status: "complete" })
    await waitFor(() => test.commands.length === 2, "the first waiting goal to start")
    test.goals.update(SESSION, { status: "complete" })
    await waitFor(() => test.commands.length === 3, "the edited goal to start")
    assert.equal(test.commands.at(-1)?.text, "Revised\nsecond line")
    dispose()
    assert.equal(listener, undefined)
  })

  test("edit follows a shunted goal by ID, but rejects stale edits and goals that have started", async () => {
    const test = await harness()
    for (const objective of ["Current", "Other", "Target"]) await run(test.command, objective)
    const request = await openEdit(test, 3)
    await run(test.command, "shunt 3 +1")
    assert.equal((await test.rpcSaveEdit(saveInput(request, "Revised"))).ok, true)
    assert.deepEqual((await queueOf(test.storage))?.items.map((item) => item.objective), ["Current", "Revised", "Other"])
    assert.match((await test.rpcSaveEdit(saveInput(request, "Conflict"))).message, /edited elsewhere/)

    const pending = await openEdit(test, 2)
    test.goals.update(SESSION, { status: "complete" })
    await waitFor(async () => (await queueOf(test.storage))?.items[1]?.goalID === "g2", "the selected goal to start")
    const before = await queueOf(test.storage)
    assert.match((await test.rpcSaveEdit(saveInput(pending, "Cannot replace it"))).message, /no longer waiting/)
    assert.deepEqual(await queueOf(test.storage), before)
    assert.equal(test.commands.at(-1)?.text, "Revised")

    const cleared = await openEdit(test, 3)
    await run(test.command, "clear")
    assert.match((await test.rpcSaveEdit(saveInput(cleared, "Cannot restore it"))).message, /no longer waiting/)
    assert.equal(await queueOf(test.storage), undefined)
  })

  test("edit rejects bad positions and invalid prompts without changing the queue", async () => {
    const test = await harness()
    for (const objective of ["Current", "Waiting"]) await run(test.command, objective)
    const before = await queueOf(test.storage)
    const events = test.rpcEvents.length
    for (const input of ["edit", "edit 0", "edit -1", "edit 1 extra", "edit 9007199254740992"]) {
      await run(test.command, input)
      assert.match(test.notices.at(-1) ?? "", /Usage: \/goalq edit/)
    }
    await run(test.command, "edit 1")
    assert.match(test.notices.at(-1) ?? "", /goal #1 is not an unstarted waiting goal/)
    await run(test.command, "edit 3")
    assert.match(test.notices.at(-1) ?? "", /no goal #3 in the queue/)
    assert.equal(test.rpcEvents.length, events)
    const request = await openEdit(test, 2)
    assert.equal((await test.rpcSaveEdit(saveInput(request, "   "))).ok, false)
    assert.equal((await test.rpcSaveEdit(saveInput(request, "a".repeat(4001)))).ok, false)
    assert.equal((await test.rpcSaveEdit(saveInput(request, request.objective))).message, "Goal prompt unchanged.")
    assert.deepEqual(await queueOf(test.storage), before)
    assert.equal(test.rpcEvents.length, events + 1)
  })

  test("edit rechecks dependencies when the next goal's prompt changes mid-review", async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const test = await harness(async (prompt) => {
      if (prompt.includes("<next_goal>\nOriginal\n</next_goal>")) {
        await gate
        return "yes"
      }
      return "no"
    })
    await run(test.command, "Fails")
    await run(test.command, "Original")
    const request = await openEdit(test, 2)
    test.goals.update(SESSION, { status: "paused", reason: "setup failed" })
    await waitFor(() => test.generations.length === 1, "the first dependency check")
    assert.equal((await test.rpcSaveEdit(saveInput(request, "Revised"))).ok, true)
    release?.()
    await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the edited prompt to fail the dependency check")
    assert.equal(test.generations.length, 2)
    assert.match(test.generations[1] ?? "", /<next_goal>\s*Revised\s*<\/next_goal>/)
    assert.equal(test.commands.length, 1)
  })

  test("delete uses the sidebar number and closes the gap without touching the current goal or history", async () => {
    const test = await harness()
    for (const objective of ["Done", "Current", "First waiting", "Remove me", "Last waiting"]) {
      await run(test.command, objective)
    }
    test.goals.update(SESSION, { status: "complete" })
    await waitFor(async () => (await queueOf(test.storage))?.items[1]?.goalID === "g2", "Current to start")
    const before = await queueOf(test.storage)
    assert.ok(before)
    const edit = await openEdit(test, 4)
    const events = test.rpcEvents.length

    await run(test.command, "delete 4")
    assert.equal(test.notices.at(-1), "goalq: deleted waiting goal #4: Remove me")
    const updated = await queueOf(test.storage)
    assert.deepEqual(updated?.items, [before.items[0], before.items[1], before.items[2], before.items[4]])
    assert.deepEqual(await test.rpcGet(SESSION), updated)
    assert.deepEqual(test.rpcEvents.slice(events), [{ name: "changed", data: { sessionID: SESSION } }])
    assert.match((await test.rpcSaveEdit(saveInput(edit, "Cannot restore it"))).message, /no longer waiting/)

    await run(test.command, "shunt")
    assert.equal(test.notices.at(-1), "Waiting goals — sidebar numbers:\n3. First waiting\n4. Last waiting")
    await run(test.command, "list")
    assert.equal(test.notices.at(-1), "Goal queue - 1/4 complete\n[✓] 1. Done\n[>] 2. Current\n[ ] 3. First waiting\n[ ] 4. Last waiting")
    assert.deepEqual(test.commands.map((entry) => entry.text), ["Done", "Current"])

    test.goals.update(SESSION, { status: "complete" })
    await waitFor(async () => (await queueOf(test.storage))?.items[2]?.goalID === "g3", "the first waiting goal to start")
    test.goals.update(SESSION, { status: "complete" })
    await waitFor(() => test.commands.length === 4, "the remaining goal to start")
    assert.deepEqual(test.commands.map((entry) => entry.text), ["Done", "Current", "First waiting", "Last waiting"])
  })

  test("delete rejects invalid positions and cannot remove the only running or completed goal", async () => {
    const test = await harness()
    await run(test.command, "delete 1")
    assert.match(test.notices.at(-1) ?? "", /no goal #1 in the queue/)
    await run(test.command, "Current")
    const before = await queueOf(test.storage)
    const events = test.rpcEvents.length
    for (const input of ["delete", "delete 0", "delete -1", "delete 1.5", "delete 1 extra", "delete 9007199254740992"]) {
      await run(test.command, input)
      assert.match(test.notices.at(-1) ?? "", /Usage: \/goalq delete/)
    }
    await run(test.command, "delete 1")
    assert.match(test.notices.at(-1) ?? "", /goal #1 is not an unstarted waiting goal/)
    assert.deepEqual(await queueOf(test.storage), before)
    assert.equal(test.rpcEvents.length, events)

    test.goals.update(SESSION, { status: "complete" })
    await waitFor(() => test.notices.some((notice) => notice.startsWith("Goal queue finished")), "the finish notice")
    await run(test.command, "delete 1")
    assert.match(test.notices.at(-1) ?? "", /goal #1 is not an unstarted waiting goal/)
    assert.equal((await queueOf(test.storage))?.items[0]?.status, "complete")
    assert.equal(test.commands.length, 1)

    await run(test.command, '"delete obsolete files"')
    assert.equal(test.commands.at(-1)?.text, "delete obsolete files")
  })

  test("delete removes an unstarted skipped goal without resuming a paused queue", async () => {
    const test = await harness()
    test.setAchievable("no")
    for (const objective of ["Fails", "Remove me", "Keep me"]) await run(test.command, objective)
    test.goals.update(SESSION, { status: "paused", reason: "the setup failed" })
    await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the dependency pause")
    const before = await queueOf(test.storage)
    assert.ok(before)

    await run(test.command, "delete 2")
    const updated = await queueOf(test.storage)
    assert.deepEqual(updated?.items, [before.items[0], before.items[2]])
    assert.equal(updated?.paused, true)
    assert.equal(test.commands.length, 1)
    await run(test.command, "resume")
    assert.equal(test.commands.at(-1)?.text, "Keep me")
  })

  test("delete rechecks dependencies when it removes the next goal during review", async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const test = await harness(async (prompt) => {
      if (prompt.includes("<next_goal>\nRemove me\n</next_goal>")) {
        await gate
        return "yes"
      }
      return "no"
    })
    for (const objective of ["Fails", "Remove me", "Keep me"]) await run(test.command, objective)
    test.goals.update(SESSION, { status: "paused", reason: "the setup failed" })
    await waitFor(() => test.generations.length === 1, "the first dependency check")

    await run(test.command, "delete 2")
    release?.()
    await waitFor(async () => (await queueOf(test.storage))?.paused === true, "the new next goal to fail dependency review")
    assert.equal(test.generations.length, 2)
    assert.match(test.generations[1] ?? "", /<next_goal>\s*Keep me\s*<\/next_goal>/)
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
