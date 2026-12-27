export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@opencode/plugin/tui") {
    return { url: new URL("./tui-stub.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
