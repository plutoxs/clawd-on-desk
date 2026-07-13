"use strict";

// Hermes gateway slash commands for the pet-chat composer's "/" menu. The
// relay connector contract has no command-discovery frame, so this mirrors
// hermes-agent's hermes_cli/commands.py COMMAND_REGISTRY — the same source
// that feeds Telegram's command menu — keeping only gateway-available
// entries (cli_only and config-gated commands are dropped, as are `start`,
// a platform ping ack, and `topic`, which is Telegram-specific). Underscore
// alias variants (reload_mcp …) are omitted like Hermes's own /help does.
// Descriptions stay in English to match Hermes's /help output. Unknown
// "/xxx" text still reaches the gateway verbatim, so registry drift only
// costs menu coverage, never function.

(function (root) {
  const HERMES_COMMANDS = [
    // Session
    { name: "new", aliases: ["reset"], args: "[name]", description: "Start a new session (fresh session ID + history)" },
    { name: "retry", aliases: [], args: "", description: "Retry the last message (resend to agent)" },
    { name: "undo", aliases: [], args: "[N]", description: "Back up N user turns and re-prompt (default 1)" },
    { name: "title", aliases: [], args: "[name]", description: "Set a title for the current session" },
    { name: "branch", aliases: ["fork"], args: "[name]", description: "Branch the current session (explore a different path)" },
    { name: "compress", aliases: ["compact"], args: "[here [N] | focus topic | --preview]", description: "Compress conversation context" },
    { name: "rollback", aliases: [], args: "[number]", description: "List or restore filesystem checkpoints" },
    { name: "stop", aliases: [], args: "", description: "Kill all running background processes" },
    { name: "approve", aliases: [], args: "[session|always]", description: "Approve a pending dangerous command" },
    { name: "deny", aliases: [], args: "[all] [reason]", description: "Deny a pending dangerous command (optionally with a reason)" },
    { name: "background", aliases: ["bg", "btw"], args: "<prompt>", description: "Run a prompt in the background" },
    { name: "agents", aliases: ["tasks"], args: "", description: "Show active agents and running tasks" },
    { name: "queue", aliases: ["q"], args: "<prompt>", description: "Queue a prompt for the next turn (doesn't interrupt)" },
    { name: "steer", aliases: [], args: "<prompt>", description: "Inject a message after the next tool call without interrupting" },
    { name: "goal", aliases: [], args: "[text | show | pause | resume | clear | status]", description: "Set a standing goal Hermes works on across turns until achieved" },
    { name: "moa", aliases: [], args: "<prompt>", description: "Run one prompt through the default Mixture of Agents preset" },
    { name: "subgoal", aliases: [], args: "[text | remove N | clear]", description: "Add or manage extra criteria on the active goal" },
    { name: "status", aliases: [], args: "", description: "Show session, model, token, and context info" },
    { name: "sethome", aliases: ["set-home"], args: "", description: "Set this chat as the home channel" },
    { name: "resume", aliases: [], args: "[name]", description: "Resume a previously-named session" },
    { name: "sessions", aliases: [], args: "", description: "Browse and resume previous sessions" },
    // Configuration
    { name: "model", aliases: [], args: "[model] [--provider name]", description: "Switch model (persists by default)" },
    { name: "codex-runtime", aliases: [], args: "[auto|codex_app_server]", description: "Toggle codex app-server runtime for OpenAI/Codex models" },
    { name: "personality", aliases: [], args: "[name]", description: "Set a predefined personality" },
    { name: "footer", aliases: [], args: "[on|off|status]", description: "Toggle gateway runtime-metadata footer on final replies" },
    { name: "yolo", aliases: [], args: "", description: "Toggle YOLO mode (skip all dangerous command approvals)" },
    { name: "reasoning", aliases: [], args: "[level|show|hide|full|clamp]", description: "Manage reasoning effort and display" },
    { name: "fast", aliases: [], args: "[normal|fast|status]", description: "Toggle fast mode (priority processing)" },
    { name: "voice", aliases: [], args: "[on|off|tts|status]", description: "Toggle voice mode" },
    // Tools & Skills
    { name: "memory", aliases: [], args: "[pending|approve|reject|approval]", description: "Review pending memory writes / toggle the approval gate" },
    { name: "bundles", aliases: [], args: "", description: "List skill bundles (aliases /<name> for multiple skills)" },
    { name: "learn", aliases: [], args: "<what to learn from>", description: "Learn a reusable skill from anything you describe" },
    { name: "suggestions", aliases: ["suggest"], args: "[accept|dismiss N | catalog]", description: "Review suggested automations (accept/dismiss)" },
    { name: "blueprint", aliases: ["bp"], args: "[name] [slot=value ...]", description: "Set up an automation from a blueprint template" },
    { name: "curator", aliases: [], args: "[subcommand]", description: "Background skill maintenance (status, run, pin, archive)" },
    { name: "kanban", aliases: [], args: "[subcommand]", description: "Multi-profile collaboration board (tasks, links, comments)" },
    { name: "reload-mcp", aliases: [], args: "", description: "Reload MCP servers from config" },
    { name: "reload-skills", aliases: [], args: "", description: "Re-scan ~/.hermes/skills/ for newly installed or removed skills" },
    // Info
    { name: "commands", aliases: [], args: "[page]", description: "Browse all commands and skills (paginated)" },
    { name: "help", aliases: [], args: "", description: "Show available commands" },
    { name: "restart", aliases: [], args: "", description: "Gracefully restart the gateway after draining active runs" },
    { name: "usage", aliases: [], args: "", description: "Show token usage and rate limits for the current session" },
    { name: "credits", aliases: [], args: "", description: "Show Nous credit balance and top up" },
    { name: "insights", aliases: [], args: "[days]", description: "Show usage insights and analytics" },
    { name: "platform", aliases: [], args: "<pause|resume|list> [name]", description: "Pause, resume, or list a failing gateway platform" },
    { name: "whoami", aliases: [], args: "", description: "Show your slash command access (admin / user)" },
    { name: "profile", aliases: [], args: "", description: "Show active profile name and home directory" },
    { name: "update", aliases: [], args: "", description: "Update Hermes Agent to the latest version" },
    { name: "version", aliases: ["v"], args: "", description: "Show Hermes Agent version" },
    { name: "debug", aliases: [], args: "[nous|local]", description: "Upload debug report and get shareable links" },
  ];

  // Match a composer draft against the registry. Returns the commands to show
  // while the user is still typing the command token ("/", "/co", "/compress");
  // returns [] once the draft stops looking like a bare slash command
  // (arguments/whitespace typed, non-slash text, or no candidates).
  function filterHermesCommands(draft, commands) {
    const list = Array.isArray(commands) ? commands : HERMES_COMMANDS;
    const m = /^\/([A-Za-z0-9_-]*)$/.exec(String(draft || ""));
    if (!m) return [];
    const q = m[1].toLowerCase();
    return list.filter((cmd) =>
      cmd.name.startsWith(q) || (cmd.aliases || []).some((a) => a.startsWith(q)));
  }

  const api = { HERMES_COMMANDS, filterHermesCommands };

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else if (root && typeof root === "object") {
    root.ClawdHermesSlashCommands = api;
  }
})(typeof window !== "undefined" ? window : (typeof self !== "undefined" ? self : globalThis));
