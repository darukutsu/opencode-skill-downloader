/**
 * RPC definition shared by the server plugin (handler) and the TUI plugin
 * (caller). Kept to a single method: the TUI command only triggers a
 * forced sync and reports the result as a toast, so no state sync or
 * events are needed.
 */
export const SkillDownloaderRpc = {
  id: "skill-downloader",
  methods: {
    /** Force a full sync of all configured repos, bypassing the freshness check. */
    refresh: {
      input: {
        type: "object",
        properties: {},
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" },
        },
        required: ["ok", "message"],
      },
    },
  },
  events: {},
} as const;
