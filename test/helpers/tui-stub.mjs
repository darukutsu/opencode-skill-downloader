// Stand-in for "@opencode/plugin/tui" in tests: the real entry re-exports
// solid.js, and solid-js/@opentui are host-provided at runtime, not
// installed in this repo. Plugin.define is an identity function.
export const Plugin = { define: (plugin) => plugin };
