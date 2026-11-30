/**
 * GoalQ's own RPC: the server publishes the queue and the TUI can read and edit it.
 * Kept in one module so both halves agree on the wire shape.
 */
export const QueueRpc = {
  id: "goalq.queue",
  methods: {
    get: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
      },
      output: {},
    },
    saveEdit: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          itemID: { type: "string" },
          original: { type: "string" },
          objective: { type: "string" },
        },
        required: ["sessionID", "itemID", "original", "objective"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, message: { type: "string" } },
        required: ["ok", "message"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: { schema: { type: "object" } },
    editRequested: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          itemID: { type: "string" },
          position: { type: "integer", minimum: 1 },
          objective: { type: "string" },
        },
        required: ["sessionID", "itemID", "position", "objective"],
      },
    },
  },
} as const

export type EditRequest = {
  sessionID: string
  itemID: string
  position: number
  objective: string
}

export interface SaveEditInput {
  sessionID: string
  itemID: string
  original: string
  objective: string
}

export interface SaveEditResult {
  ok: boolean
  message: string
}
