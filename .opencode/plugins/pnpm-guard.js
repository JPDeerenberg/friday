// OpenCode v2 plugin — keeps the package manager on pnpm (AGENTS.md §1).
// Blocks npm/yarn, but allows `npx -y` so MCP servers that spawn via npx keep working.
export default {
  id: "friday.pnpm-guard",
  async setup(ctx) {
    await ctx.tool.hook("execute.before", (event) => {
      // OpenCode may expose the shell tool as "bash" or "shell" depending on version.
      if (event.tool !== "bash" && event.tool !== "shell") return;

      const input = event.input ?? {};
      const cmd = typeof input.command === "string" ? input.command : undefined;
      if (!cmd) return;

      // Block npm/yarn/pnpm dlx as the invoked package manager, allow npx.
      if (/(^|[\s;&|])(npm(\s|$)|yarn(\s|$)|pnpm dlx)/.test(cmd)) {
        throw new Error(
          "Blocked: use pnpm, never npm/yarn (AGENTS.md §1). npx -y is allowed for MCP servers only."
        );
      }
    });
  },
};
