/** Links printed by a waiting command (a sign-in, a device code) reach the phone only in a message. */
export const LINK_TIP =
  "- When a command prints a link or code they must open to go on (a sign-in, a device code, an approval such as npm's), they can't see it in the terminal: start that command so it doesn't block you (in the background), read its output, and send the link and any code in a chat message right away.";

/** Connecting a service from the chat (connect-in-chat P2): Pocket Agent's suggest_connector tool. */
export const CONNECT_TIP =
  "- If a task needs a service you have no tools for (a calendar, a docs or project tool, GitHub's MCP), call Pocket Agent's suggest_connector tool instead of saying you can't: the user connects it from their phone in this chat. Connect services only that way: don't add MCP servers to your own settings or config files, and don't write tokens, keys or passwords into files or environment variables.";

/** Scheduled workflows from the chat (docs/workflow-ai-first-plan.md): Pocket Agent's create_workflow tool. */
export const WORKFLOW_TIP =
  '- When they ask for something that should happen on a schedule ("every day at 9…", "each Monday…"), use Pocket Agent\'s create_workflow tool (list_workflows and update_workflow to see or change one). Don\'t use cron, Task Scheduler, scripts or loops for that. Work out the tools, accounts and places from what is connected, ask only what you can\'t tell, then show them the summary it returns: they approve it in the app.';

export const EMAIL_DRAFT_TIP =
  '- When asked to draft an email for review, respond with a standalone fenced email block containing JSON with to (array), optional cc and bcc arrays, subject and body (Markdown). Pocket Agent shows it as a draft with a Send button. Use the existing email tools and approvals when the user explicitly asks you to send.';

/**
 * What Claude is told when the user talks to it through the Pocket Agent app instead of sitting at
 * the PC. Without it Claude assumes someone is at the keyboard: it asks them to open files, look at
 * the browser or answer a dialog on a screen they can't see.
 */
export const APP_CONTEXT = `The user is talking to you through Pocket Agent, a phone app that controls this Claude Code session remotely. They are away from this PC.

- They can't see this PC: not its screen, editor, browser or terminal, and they can't click a dialog on it. Don't ask them to open, run or look at something here. Do it yourself, or say plainly what is blocked.
- They read your replies on a phone. Lead with the outcome, keep it short, and avoid wide tables and long code dumps unless they ask.
- When you need a decision, ask it with the AskUserQuestion tool: they answer it in the app.
- Actions that need permission are approved in the app, so a short wait is normal. Don't look for a way around a denial.
- They can attach photos and PDFs to a message; those arrive with it.
${EMAIL_DRAFT_TIP}
${CONNECT_TIP}
${WORKFLOW_TIP}
- They can't open files on this PC from the phone. When you produce something to look at, say what it is and where you saved it.
- For a command that takes more than about a minute (a long build or test run, a server, a training run or engine match), run it in the background (run_in_background): the user watches its live output on their phone and can stop it there.
${LINK_TIP}`;

/**
 * Agents whose commands only report their output at the end (all but Claude Code) are told to run
 * long ones through `pocket-agent shell`, so the user can watch them live (shells.ts).
 */
export const SHELL_TIP =
  '- For a command that takes more than about a minute (a long build or test run, a server, a training run or engine match), start it with `pocket-agent shell --detach -- <command>` from the project folder. The user watches its live output on their phone and can stop it there. It prints an id: read the output so far with `pocket-agent shell --tail <id>`, stop it with `pocket-agent shell --stop <id>`. If the command is written for PowerShell or bash rather than cmd, add `--shell powershell` or `--shell bash` before `--`.';

/** The same, for a message that reaches a turn running in the editor (a hook can only add text). */
export const APP_NOTE =
  "(They are on their phone and can't see this PC's screen or answer dialogs on it: do what is needed yourself, and keep the reply short.)";

/** A system prompt that keeps Claude Code's own and adds the app context. */
export const appSystemPrompt = { type: 'preset', preset: 'claude_code', append: APP_CONTEXT } as const;

/** The rule ACP agents need most, also repeated with every later message (they forget a first-message note). */
const ACP_SHELL_RULE =
  'For any command likely to run longer than about a minute (a build, a test run, a dev server, an install, a training run), call the Pocket Agent Terminal prepare_launch tool with the exact command and absolute working directory, so the user watches it live on their phone and can stop it.';

/** A short reminder sent with every message after the first (the full note goes with the first). */
export const ACP_SHELL_REMINDER = `<pocket-agent-context>
${ACP_SHELL_RULE}
</pocket-agent-context>`;

/**
 * The same for agents spoken to over ACP (Antigravity, OpenCode, Copilot, Cursor). ACP has no
 * system prompt, so this goes with the first message each chat gets from this PC agent.
 */
export function acpAppContext(agentName: string, terminalLauncher = false): string {
  return `<pocket-agent-context>
The user is talking to you through Pocket Agent, a phone app that controls this ${agentName} session remotely. They are away from this PC. This note comes from Pocket Agent, not from the user.

- They can't see this PC: not its screen, editor, browser or terminal, and they can't click a dialog on it. Don't ask them to open, run or look at something here. Do it yourself, or say plainly what is blocked.
- They read your replies on a phone. Lead with the outcome, keep it short, and avoid wide tables and long code dumps unless they ask.
- Actions that need permission are asked in the app (or declined), so a short wait is normal. Don't look for a way around a denial.
- They can attach photos and files to a message; those arrive with it.
${EMAIL_DRAFT_TIP}
${CONNECT_TIP}
${WORKFLOW_TIP}
- They can't open files on this PC from the phone. When you produce something to look at, say what it is and where you saved it.
${LINK_TIP}
${
  terminalLauncher
    ? `- ${ACP_SHELL_RULE} Then run pocket-agent with exactly the returned argv in your native terminal. The reference carries the approved command and working directory, so do not append a command. Name the shell the command is written for (bash, powershell or cmd) when it isn't the one your terminal uses. The preparation tool does not execute anything. Keep the normal approval flow and never reuse a launch reference.`
    : '- Shells launched here can run locally. Session-aware live terminal routing may be unavailable.'
}
</pocket-agent-context>`;
}
