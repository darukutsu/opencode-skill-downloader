import { test } from "node:test";
import assert from "node:assert/strict";

const plugin = (await import("../dist/tui.js")).default;

function makeCtx(refreshImpl) {
  const captured = { toasts: [], layers: [], rpcCalls: [] };
  const ctx = {
    // No `session`, `data`, or `ui.router`: /skills-refresh must not need one.
    client: {
      rpc: (definition) => {
        assert.equal(definition.id, "skill-downloader");
        return {
          refresh: async (input) => {
            captured.rpcCalls.push(input);
            return refreshImpl(input);
          },
        };
      },
    },
    keymap: { layer: (factory) => captured.layers.push(factory()) },
    ui: { toast: { show: (options) => captured.toasts.push(options) } },
  };
  return { ctx, captured };
}

async function refreshCommand(ctx) {
  await plugin.setup(ctx);
  assert.equal(ctxCaptured.layers.length, 1);
  const layer = ctxCaptured.layers[0];
  assert.equal(layer.mode, "global");
  assert.equal(layer.commands.length, 1);
  const command = layer.commands[0];
  assert.equal(command.slash.name, "skills-refresh");
  assert.equal(command.palette, true);
  assert.equal(command.bind, false);
  return command;
}
let ctxCaptured;

test("TUI /skills-refresh toasts info then success via RPC", async () => {
  const { ctx, captured } = makeCtx(async () => ({
    ok: true,
    message: "Skills refresh complete (1 repositories).",
  }));
  ctxCaptured = captured;
  const command = await refreshCommand(ctx);
  await command.run();
  assert.equal(captured.rpcCalls.length, 1);
  assert.deepEqual(captured.toasts, [
    { message: "Refreshing skills...", variant: "info" },
    { message: "Skills refresh complete (1 repositories).", variant: "success" },
  ]);
});

test("TUI /skills-refresh toasts errors instead of throwing", async () => {
  const { ctx, captured } = makeCtx(async () => {
    throw new Error("server gone");
  });
  ctxCaptured = captured;
  const command = await refreshCommand(ctx);
  await command.run();
  assert.equal(captured.toasts[0].variant, "info");
  assert.match(captured.toasts[1].message, /Skills refresh failed: server gone/);
  assert.equal(captured.toasts[1].variant, "error");
});
