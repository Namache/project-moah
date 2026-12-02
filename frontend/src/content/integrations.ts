/**
 * Everything vendor-specific about connecting an agent lives in this one file.
 * If Codex or Claude Code change how MCP servers or hooks are configured, update only this.
 *
 * Each agent connects once, for every project: the project is found from the folder the agent
 * works in, and the Global rules apply everywhere.
 *
 * Checked against the official documentation on 2026-10-11:
 *   Claude Code: https://code.claude.com/docs/en/mcp  (`claude mcp add --scope user ... -- command args`)
 *                https://code.claude.com/docs/en/hooks (SessionStart hook output is added as context)
 *   Codex:       https://developers.openai.com/codex/mcp  (`codex mcp add ... -- command args`, `~/.codex/config.toml`)
 * Stop, UserPromptSubmit and PostToolUse hooks (questions asked in the chat, and the person's answers
 * going back to it: backend/app/services/chat_questions.py, chat_wait.py) checked on 2026-11-07:
 * Claude Code's hooks page above, and https://developers.openai.com/codex/hooks (`~/.codex/hooks.json`,
 * the same shape, JSON on stdin, trusted once with /hooks). asyncRewake: Claude Code's hooks page,
 * "Run hooks in the background".
 * Claude Code's connection was confirmed by hand on 2026-10-11; Codex's has not been yet.
 */
import type { AgentLaunch } from "../api/system";
import { msg } from "../lib/i18n";

const APP_ID = "io.github.projectbrain.ProjectBrain";
export const INTEGRATIONS_CHECKED = "2026-10-11";
export type Agent = "claude" | "codex";

/**
 * The Flatpak's one-step connect. Its sandbox can't change agent settings, so the person runs
 * this once in a terminal; --filesystem=home lets that one run write them, and nothing after.
 */
export const FLATPAK_CONNECT = `flatpak run --filesystem=home --command=project-moah-mcp ${APP_ID} --connect`;

/** Until the app says how it was installed, show the Flatpak commands. */
export const FLATPAK_LAUNCH: AgentLaunch = { install: "flatpak", command: ["flatpak", "run", "--command=project-moah-mcp", APP_ID] };

/**
 * Quotes for a terminal. Windows paths get double quotes, which PowerShell, cmd and Git Bash
 * (where Claude Code runs hooks) all read the same way; elsewhere single quotes.
 */
function shell(parts: string[], windows: boolean): string {
  return parts.map((p) => (/^[\w./:=@%+-]+$/.test(p) ? p : windows ? `"${p}"` : `'${p.replace(/'/g, "'\\''")}'`)).join(" ");
}

/**
 * A Claude Code hook. On Windows Claude Code runs hooks in Git Bash, or in PowerShell when Git Bash
 * isn't installed, and PowerShell can't run a quoted program path followed by arguments. So there
 * the hook always runs in PowerShell, with `&` in front (agent_connect.py does the same).
 */
function claudeHook(parts: string[], windows: boolean): { type: string; command: string; shell?: string } {
  if (!windows) return { type: "command", command: shell(parts, false) };
  const quote = (p: string) => `'${p.replace(/'/g, "''")}'`;
  const [program, ...rest] = parts;
  return { type: "command", command: `& ${[quote(program), ...rest.map((p) => (/^[\w./:=@+-]+$/.test(p) ? p : quote(p)))].join(" ")}`, shell: "powershell" };
}

export interface Snippet { label: string; language: string; text: string }

export function snippetsFor(agent: Agent, launch: AgentLaunch = FLATPAK_LAUNCH): { setup: Snippet[]; verify: Snippet[]; sources: { label: string; url: string }[] } {
  const windows = launch.install === "windows";
  // The command an agent runs to start Project Moah's local MCP server.
  const command = [...launch.command, "--agent", agent];
  // Prints the session brief (rules and the unfinished task) for the folder Claude Code opened.
  // On Windows the brief reads CLAUDE_PROJECT_DIR itself.
  const hook = windows
    ? { ...claudeHook([...launch.command, "--brief"], windows), timeout: 20 }
    : { type: "command", command: `${shell([...launch.command, "--brief", "--cwd"], windows)} "$CLAUDE_PROJECT_DIR"`, timeout: 20 };
  // The hooks that keep the chat and Review in step (what Connect writes, agent_connect.py): a
  // question the turn ends on goes to Review (stop), the person's reply settles it (prompt), the chat
  // each Moah tool call came from is learned (tool), and the person's answer in Review goes back to
  // the chat that asked (wait; Codex starts that from its Stop hook). Claude Code runs a hook in the
  // background with async, or with asyncRewake, which also wakes the chat when the hook exits 2.
  // Codex waits for every hook, so its hooks have neither.
  const line = (hook: string, ...flags: string[]) => shell([...command, "--hook", hook, ...flags], windows);
  const claude = (hook: string, ...flags: string[]) => claudeHook([...command, "--hook", hook, ...flags], windows);
  const matcher = "mcp__project[-_](moah|brain)__brain_.*";
  const turnHooks = agent === "claude"
    ? {
        Stop: [{ hooks: [
          { ...claude("stop", "--settle"), async: true, timeout: 60 },
          { ...claude("wait"), asyncRewake: true, timeout: 86400 },
        ] }],
        UserPromptSubmit: [{ hooks: [{ ...claude("prompt", "--deliver"), asyncRewake: true, timeout: 60 }] }],
        PostToolUse: [{ matcher, hooks: [{ ...claude("tool"), async: true, timeout: 30 }] }],
      }
    : {
        Stop: [{ hooks: [{ type: "command", command: line("stop"), timeout: 15 }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: line("prompt"), timeout: 15 }] }],
        PostToolUse: [{ matcher, hooks: [{ type: "command", command: line("tool"), timeout: 30 }] }],
      };
  if (agent === "claude") {
    return {
      setup: [
        { label: msg("1. Connect Claude Code once, for every project"), language: "bash", text: `claude mcp add --transport stdio --scope user project-moah -- ${shell(command, windows)}` },
        { label: windows ? msg("2. Load your rules at the start of every session, put questions asked in the chat into Review and send your answers back to the chat: add this to %USERPROFILE%\\.claude\\settings.json") : msg("2. Load your rules at the start of every session, put questions asked in the chat into Review and send your answers back to the chat: add this to ~/.claude/settings.json"), language: "json", text: JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup|clear|compact", hooks: [hook] }], ...turnHooks } }, null, 2) },
      ],
      verify: [{ label: msg("Check the connection"), language: "bash", text: "claude mcp list" }],
      sources: [{ label: msg("Claude Code MCP documentation"), url: "https://code.claude.com/docs/en/mcp" }, { label: msg("Claude Code hooks"), url: "https://code.claude.com/docs/en/hooks" }],
    };
  }
  const args = command.slice(1).map((a) => JSON.stringify(a)).join(", ");
  return {
    setup: [
      // Codex's sandbox can't write its own settings on Windows, and the desktop app comes without the codex command.
      { label: windows ? msg("1. Connect Codex once, for every project: run this in PowerShell, not in Codex's chat") : msg("1. Connect Codex once, for every project"), language: "bash", text: `codex mcp add project-moah -- ${shell(command, windows)}` },
      { label: windows ? msg("Or, if PowerShell can't find codex, add this to %USERPROFILE%\\.codex\\config.toml and restart Codex") : msg("Or add this to ~/.codex/config.toml"), language: "toml", text: `[mcp_servers.project-moah]\ncommand = ${JSON.stringify(command[0])}\nargs = [${args}]\nstartup_timeout_sec = 20` },
      { label: windows ? msg("2. Tell Codex to start every session from Project Moah: add this to %USERPROFILE%\\.codex\\AGENTS.md") : msg("2. Tell Codex to start every session from Project Moah: add this to ~/.codex/AGENTS.md"), language: "markdown", text: "Project Moah is the source of truth for my rules and memory. At the start of every session, call\nthe project-moah tool brain_brief with your working folder as cwd and follow what it returns." },
      { label: windows ? msg("3. Put questions Codex asks in the chat into Review and send your answers back to the chat: add this to %USERPROFILE%\\.codex\\hooks.json, then type /hooks in Codex and trust all three") : msg("3. Put questions Codex asks in the chat into Review and send your answers back to the chat: add this to ~/.codex/hooks.json, then type /hooks in Codex and trust all three"), language: "json", text: JSON.stringify({ hooks: turnHooks }, null, 2) },
    ],
    verify: [{ label: msg("Check the connection"), language: "bash", text: "codex mcp list" }],
    sources: [{ label: msg("Codex MCP documentation"), url: "https://developers.openai.com/codex/mcp" }, { label: msg("Codex hooks"), url: "https://developers.openai.com/codex/hooks" }],
  };
}

const quote = (value: string) => (/^[\w./:=@%+~-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);

/** Commands to share one repository folder with the sandboxed app, read-only, and to undo it. */
export function shareFolderCommands(folder: string): { grant: string; undo: string } {
  return {
    grant: `flatpak override --user --filesystem=${quote(`${folder}:ro`)} ${APP_ID}`,
    undo: `flatpak override --user --nofilesystem=${quote(folder)} ${APP_ID}`,
  };
}
