/**
 * GoalQ's own RPC: the server plugin publishes the queue and the TUI sidebar reads it.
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
  },
  events: {
    changed: { schema: { type: "object" } },
  },
} as const
