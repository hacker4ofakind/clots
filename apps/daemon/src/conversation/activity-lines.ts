/** One line of a main-session turn's activity: an icon (a Phosphor component name the web app knows) and what happened. */
export interface ActivityLine {
  icon: string;
  text: string;
}

const MAX = 90;

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX ? `${flat.slice(0, MAX - 1)}…` : flat;
};

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** The last two parts of a path: enough to name a file without the container's directories. */
const shortPath = (path: string): string => path.split(/[\\/]/).filter(Boolean).slice(-2).join("/");

/** The host of an address in a browser tool's input: all a row says of where the browser went. */
const hostOf = (url: unknown): string => {
  const text = str(url).trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`).host || clip(text);
  } catch {
    return clip(text);
  }
};

/** Keys that are safe to name in a row: a key press could be a character of a password. */
const NAMED_KEYS = new Set(["Enter", "Tab", "Escape", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End"]);

/**
 * The row for a browser tool, from its `target` and the address's host only: "Opened github.com", "Clicked the Sign in button",
 * "Typed in the search box". Typed text and the page's own words never appear.
 */
export function browserActivityLine(tool: string, input: Record<string, unknown>): ActivityLine {
  const target = clip(str(input.target)) || "the page";
  switch (tool) {
    case "open":
      return { icon: "Globe", text: `Opened ${hostOf(input.url)}` };
    case "snapshot":
      return { icon: "Browser", text: "Looked at the page" };
    case "screenshot":
      return { icon: "Camera", text: input.save === true ? "Saved a screenshot" : "Took a screenshot" };
    case "scroll":
      return { icon: "ArrowsVertical", text: `Scrolled ${str(input.direction) || "the page"}` };
    case "back":
      return { icon: "ArrowLeft", text: "Went back" };
    case "forward":
      return { icon: "ArrowRight", text: "Went forward" };
    case "resize":
      return { icon: "DeviceMobile", text: typeof input.width === "number" && typeof input.height === "number" ? `Resized the browser to ${input.width}×${input.height}${input.mobile === true ? " as a phone" : ""}` : "Reset the browser size" };
    case "reload":
      return { icon: "ArrowClockwise", text: "Reloaded the page" };
    case "click":
      return { icon: "CursorClick", text: `Clicked ${target}` };
    case "type":
      return { icon: "Keyboard", text: `Typed in ${target}` };
    case "press":
      return { icon: "Keyboard", text: NAMED_KEYS.has(str(input.key)) ? `Pressed ${str(input.key)}` : "Pressed a key" };
    case "select":
      return { icon: "ListBullets", text: `Chose an option in ${target}` };
    case "upload":
      return { icon: "Upload", text: `Chose a file in ${target}` };
    case "dialog":
      return { icon: "ChatCircle", text: "Answered a dialog" };
    case "tabs":
    case "tab":
      return { icon: "Tabs", text: "Looked at its tabs" };
    case "close_tab":
      return { icon: "Tabs", text: "Closed a tab" };
    case "intervene":
      return { icon: "Hand", text: "Asking you to use the browser" };
    default:
      return { icon: "Browser", text: "Used the browser" };
  }
}

/** The daemon's own MCP tools, named in the Clot's words. */
const DAEMON_LINES: Record<string, (input: Record<string, unknown>) => ActivityLine> = {
  email_send: () => ({ icon: "EnvelopeSimple", text: "Asking to send an email" }),
  email_draft: () => ({ icon: "EnvelopeSimple", text: "Saving an email draft" }),
  ask_choice: (i) => {
    const questions = Array.isArray(i.questions) ? (i.questions as { question?: unknown }[]) : [];
    return { icon: "ListChecks", text: questions.length > 1 ? `Putting ${questions.length} questions to you` : `Putting a choice to you: ${clip(str(questions[0]?.question))}` };
  },
  merge_pull_request: (i) => ({ icon: "GitMerge", text: `Asking to merge #${str(i.number) || String(i.number ?? "")}` }),
  start_session: () => ({ icon: "UsersThree", text: "Starting a worker" }),
  message_worker: () => ({ icon: "ChatCircle", text: "Messaging a worker" }),
  ask_main: () => ({ icon: "ChatCircle", text: "Asking the main session" }),
  config_get: (i) => ({ icon: "GearSix", text: `Reading the setting ${clip(str(i.key) || "file")}` }),
  config_set: (i) => ({ icon: "GearSix", text: `Asking to change ${clip(str(i.key))}` }),
  daemon_restart: () => ({ icon: "ArrowsClockwise", text: "Asking to restart" }),
  calendar_list: () => ({ icon: "CalendarBlank", text: "Reading your calendar" }),
  calendar_write: () => ({ icon: "CalendarBlank", text: "Changing your calendar" }),
  calendar_remove: () => ({ icon: "CalendarBlank", text: "Removing a calendar event" }),
  composio_find: (i) => ({ icon: "PuzzlePiece", text: `Looking for a tool: ${clip(str(i.query) || str(i.toolkit))}` }),
  composio_run: (i) => ({ icon: "PuzzlePiece", text: `Running ${clip(str(i.slug) || "a tool")}` }),
  composio_toolkit: (i) => ({ icon: "PuzzlePiece", text: `Looking at ${clip(str(i.toolkit))}` }),
  mcp_list: () => ({ icon: "PuzzlePiece", text: "Looking at the MCP servers" }),
  mcp_call: (i) => ({ icon: "PuzzlePiece", text: `Running ${clip(str(i.tool) || "a tool")} on ${clip(str(i.server) || "a server")}` }),
  browser_open: (i) => browserActivityLine("open", i),
  browser_snapshot: (i) => browserActivityLine("snapshot", i),
  browser_screenshot: (i) => browserActivityLine("screenshot", i),
  browser_scroll: (i) => browserActivityLine("scroll", i),
  browser_back: (i) => browserActivityLine("back", i),
  browser_forward: (i) => browserActivityLine("forward", i),
  browser_reload: (i) => browserActivityLine("reload", i),
  browser_resize: (i) => browserActivityLine("resize", i),
  ask_for_computer_intervention: (i) => browserActivityLine("intervene", i),
  share_skill: () => ({ icon: "Sparkle", text: "Offering a skill to every Clot" }),
  clapboard_publish: (i) => ({ icon: "Clapboard", text: `Publishing the Clapboard ${clip(str(i.slug))}` }),
  clapboard_list: () => ({ icon: "Clapboard", text: "Listing the Clapboards" }),
  clapboard_unpublish: (i) => ({ icon: "Clapboard", text: `Taking down the Clapboard ${clip(str(i.slug))}` }),
  clapboard_state: (i) => ({ icon: "Clapboard", text: `Reading what you saved in ${clip(str(i.slug))}` }),
  clapboard_versions: (i) => ({ icon: "Clapboard", text: `Looking at the versions of ${clip(str(i.slug))}` }),
};

/**
 * One short line for a tool call, from its name and input: `Searched the code for "delete"`, `Read
 * issue #31`, `Asking to send an email`. Built only from what the call names, never from what it returned.
 */
export function activityLine(tool: { name: string; input: unknown }): ActivityLine {
  const input = typeof tool.input === "object" && tool.input !== null ? (tool.input as Record<string, unknown>) : {};
  const mcp = /^mcp__clots__(.+)$/.exec(tool.name)?.[1];
  if (mcp !== undefined) {
    const make = DAEMON_LINES[mcp];
    if (make) return make(input);
    if (mcp.startsWith("rulebook_")) return { icon: "BookOpenText", text: "Working on the rulebook" };
    return { icon: "Wrench", text: `Using ${mcp.replace(/_/g, " ")}` };
  }
  if (tool.name.startsWith("mcp__")) return { icon: "Wrench", text: `Used ${tool.name.split("__")[2]?.replace(/_/g, " ") ?? "a connected tool"}` };
  switch (tool.name) {
    case "Read":
      return { icon: "FileText", text: `Read ${shortPath(str(input.file_path)) || "a file"}` };
    case "Grep":
      return { icon: "MagnifyingGlass", text: `Searched the code for "${clip(str(input.pattern))}"` };
    case "Glob":
      return { icon: "MagnifyingGlass", text: `Looked for files matching ${clip(str(input.pattern))}` };
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return { icon: "PencilSimple", text: `Wrote ${shortPath(str(input.file_path)) || "a file"}` };
    case "WebFetch":
      return { icon: "Globe", text: `Read ${clip(str(input.url))}` };
    case "WebSearch":
      return { icon: "Globe", text: `Searched the web for "${clip(str(input.query))}"` };
    case "Bash": {
      const command = str(input.command).split("\n")[0]!.trim();
      const issue = /^gh\s+(issue|pr)\s+(?:view|diff|checks)\s+#?(\d+)/.exec(command);
      if (issue) return { icon: "GithubLogo", text: `Read ${issue[1] === "pr" ? "pull request" : "issue"} #${issue[2]}` };
      return { icon: "Terminal", text: `Ran ${clip(command)}` };
    }
    case "Task":
    case "Agent":
      return { icon: "UsersThree", text: "Asked a helper" };
    case "TodoWrite":
      return { icon: "ListChecks", text: "Updated its plan" };
    default:
      return { icon: "Wrench", text: `Used ${tool.name}` };
  }
}
