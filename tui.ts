import { Plugin } from "@opencode/plugin/tui";
import { SkillDownloaderRpc } from "./rpc.js";

/**
 * TUI entry for /skills-refresh — registered as a keymap slash command,
 * like the built-in /connect and /mcp, instead of a server plugin command.
 *
 * The sync itself stays server-side (it needs ctx.skill and plugin
 * storage), so this only asks the server to do it over RPC and reports
 * via toast. No session is created or started, and nothing goes through
 * the session inbox.
 */
export default Plugin.define({
  id: "skill-downloader:tui",
  async setup(ctx) {
    const rpc = ctx.client.rpc(SkillDownloaderRpc);

    ctx.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "skill-downloader.refresh",
          title: "Refresh skills",
          description: "Refresh and update skills from GitHub repositories",
          bind: false,
          palette: true,
          slash: { name: "skills-refresh" },
          run: async () => {
            ctx.ui.toast.show({ message: "Refreshing skills...", variant: "info" });
            try {
              const result = (await rpc.refresh({})) as { ok: boolean; message: string };
              ctx.ui.toast.show({
                message: result.message,
                variant: result.ok ? "success" : "error",
              });
            } catch (err) {
              ctx.ui.toast.show({
                message: `Skills refresh failed: ${err instanceof Error ? err.message : String(err)}`,
                variant: "error",
              });
            }
          },
        },
      ],
    }));

    console.log("[skill-downloader:tui] /skills-refresh command registered.");
  },
});
