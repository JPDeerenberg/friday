// OpenCode v2 plugin — blocks reading secret-bearing files into prompts.
// Secrets live in the OS keyring / browser IndexedDB, never in the model context (AGENTS.md §5).
export default {
  id: "friday.env-protection",
  async setup(ctx) {
    const blocked = [".env", "tokens.json", "token_refresh.lock", "sync_state.json"];

    await ctx.tool.hook("execute.before", (event) => {
      if (event.tool !== "read") return;

      const input = event.input ?? {};
      const fp =
        typeof input.filePath === "string"
          ? input.filePath
          : typeof input.path === "string"
            ? input.path
            : undefined;
      if (!fp) return;

      if (blocked.some((b) => fp.includes(b))) {
        throw new Error(
          `Blocked: do not read ${fp} — secrets stay in OS keyring / IndexedDB, never in prompts (AGENTS.md §5).`
        );
      }
    });
  },
};
