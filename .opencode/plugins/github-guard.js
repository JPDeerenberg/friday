// OpenCode v2 plugin — requires explicit user approval for outward GitHub actions
// (git push, gh writes, curl/wget writes to GitHub). AGENTS.md §8.
//
// Flow: the AI runs the normal command → blocked with instructions to ask the user
// in chat → after an explicit yes, rerun the same command with ` -accepted-by-user`.
// The plugin strips that marker before execution and exports
// FRIDAY_PUSH_ACCEPTED_BY_USER=1 so `.githooks/pre-push` allows the push.

// A separate arg token; shell delimiters count as boundaries so chained forms
// still get the clear "single simple command" error instead of a missing-token one.
const ACCEPTED_TOKEN = /(^|\s)-accepted-by-user(?=\s|$|[;&|)`])/;
const ACCEPTED_TOKEN_GLOBAL = /(^|\s)-accepted-by-user(?=\s|$|[;&|)`])/g;
// Guarded commands must be a single simple command so OpenCode's `ask` permission
// rule sees exactly what the user approved; reject shell chaining and substitutions.
const SHELL_CHAIN = /&&|\|\||[;\n|`]|\$\(/;

// Git global options that consume the following argument (before the subcommand).
const GIT_OPTS_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config-env",
]);

const GH_WRITES = {
  pr: new Set(["create", "merge", "close", "edit", "comment", "review"]),
  issue: new Set(["create", "comment", "close", "edit", "delete"]),
  release: new Set(["create", "edit", "delete", "upload"]),
  workflow: new Set(["run", "enable", "disable"]),
  repo: new Set(["create", "delete", "edit"]),
  secret: new Set(["set", "delete"]),
  variable: new Set(["set", "delete"]),
};

// `gh api` is read-only only for GET; `-f/-F/--field/--raw-field` and write
// methods (or `--input`) make it an outward write.
const GH_API_METHOD =
  /(?:^|\s)(?:-X|--method)(?:\s+|=)?(?:POST|PUT|PATCH|DELETE)(?=\s|$)/i;
const GH_API_FIELD = /(?:^|\s)(?:-f|-F|--field|--raw-field)(?=\s|=|$)/;
const GH_API_INPUT = /(?:^|\s)--input(?=\s|=|$)/;

const CURL_REQUEST =
  /(?:^|\s)(?:-X|--request)(?:\s+|=)?(?:POST|PUT|PATCH|DELETE)(?=\s|$)/i;
const CURL_BODY =
  /(?:^|\s)(?:-[dFT]|--(?:data(?:-[a-z-]+)?|form(?:-string)?|json|upload-file))(?=\s|=|['"]|$)/i;
const WGET_BODY =
  /(?:^|\s)--(?:post-data|post-file|body-data|body-file)(?=\s|=|$)/i;
const WGET_METHOD =
  /(?:^|\s)--method(?:=|\s+)(?:POST|PUT|PATCH|DELETE)(?=\s|$)/i;

function splitSegments(command) {
  return command
    .split(/&&|\|\||[;\n|`]|\$\(/)
    .map((s) => s.trim().replace(/^[()\s]+|[()\s]+$/g, ""))
    .filter(Boolean);
}

function commandTokens(segment) {
  const tokens = segment.split(/\s+/).filter(Boolean);
  let i = 0;
  // Skip leading env assignments (FOO=bar gh ...).
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
  return { tokens, i };
}

function baseName(token) {
  return token.split("/").pop();
}

function isGitPush(segment) {
  const { tokens, i: start } = commandTokens(segment);
  if (start >= tokens.length || baseName(tokens[start]) !== "git") return false;
  let i = start + 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "push") return true;
    if (!t.startsWith("-")) return false; // first non-option is another subcommand
    i += GIT_OPTS_WITH_ARG.has(t) ? 2 : 1;
  }
  return false;
}

function isGhWrite(segment) {
  const { tokens, i: start } = commandTokens(segment);
  if (start >= tokens.length || baseName(tokens[start]) !== "gh") return false;
  let i = start + 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    const t = tokens[i];
    i += t === "-R" || t === "--repo" || t === "--hostname" ? 2 : 1;
  }
  if (i >= tokens.length) return false;
  const group = tokens[i++];
  if (group === "api") {
    const rest = tokens.slice(i).join(" ");
    return (
      GH_API_METHOD.test(rest) ||
      GH_API_FIELD.test(rest) ||
      GH_API_INPUT.test(rest)
    );
  }
  const actions = GH_WRITES[group];
  return Boolean(actions && actions.has(tokens[i]));
}

function isCurlOrWgetWrite(segment) {
  const { tokens, i: start } = commandTokens(segment);
  if (start >= tokens.length) return false;
  const tool = baseName(tokens[start]);
  if (tool !== "curl" && tool !== "wget") return false;
  if (!/\b(?:api\.)?github\.com\b/i.test(segment)) return false;
  if (tool === "curl") {
    return CURL_REQUEST.test(segment) || CURL_BODY.test(segment);
  }
  return WGET_BODY.test(segment) || WGET_METHOD.test(segment);
}

function isGuardedSegment(segment) {
  return isGitPush(segment) || isGhWrite(segment) || isCurlOrWgetWrite(segment);
}

function hasGuardedAction(command) {
  return splitSegments(command).some(isGuardedSegment);
}

function stripAcceptedToken(command) {
  return command.replace(ACCEPTED_TOKEN_GLOBAL, "").trim();
}

function guardCommand(command) {
  if (!hasGuardedAction(command)) return command;

  const display = command.trim();
  if (!ACCEPTED_TOKEN.test(command)) {
    throw new Error(
      `BLOCKED: "${display}" is a guarded outward GitHub action. STOP and ask the user for explicit permission in chat, then wait for an explicit yes. Only after the user says yes, rerun the exact same command with " -accepted-by-user" appended: ${display} -accepted-by-user`,
    );
  }

  if (SHELL_CHAIN.test(command)) {
    throw new Error(
      `BLOCKED: "${display}" chains shell commands around a guarded GitHub action. Rerun it as a single simple command (use the shell tool's working directory instead of "cd ... &&") so the user can see and approve the permission prompt, with " -accepted-by-user" appended after the user's explicit yes.`,
    );
  }

  return stripAcceptedToken(command);
}

export default {
  id: "friday.github-guard",
  async setup(ctx) {
    const seen = new WeakSet();
    const guard = (event, command) => {
      if (!event || typeof event !== "object" || seen.has(event))
        return command;
      if (event.env?.FRIDAY_PUSH_ACCEPTED_BY_USER === "1") return command;
      seen.add(event);
      return guardCommand(command);
    };

    const markAccepted = (event) => {
      if (!event || typeof event !== "object") return;
      if (!event.env || typeof event.env !== "object") event.env = {};
      event.env.FRIDAY_PUSH_ACCEPTED_BY_USER = "1";
    };

    if (ctx?.shell && typeof ctx.shell.hook === "function") {
      await ctx.shell.hook("create.before", (event) => {
        if (!event || typeof event.command !== "string") return;
        const next = guard(event, event.command);
        if (next !== event.command) {
          event.command = next;
          markAccepted(event);
        }
      });
      return;
    }

    // Graceful fallback for OpenCode versions without the shell hook.
    if (ctx?.tool && typeof ctx.tool.hook === "function") {
      await ctx.tool.hook("execute.before", (event) => {
        if (event?.tool !== "bash" && event?.tool !== "shell") return;
        const input = event.input ?? {};
        if (typeof input.command !== "string") return;
        const next = guard(event, input.command);
        if (next !== input.command) {
          input.command = next;
          if (input.env && typeof input.env === "object") {
            input.env.FRIDAY_PUSH_ACCEPTED_BY_USER = "1";
          }
          markAccepted(event);
        }
      });
    }
  },
};
