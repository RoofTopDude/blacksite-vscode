/** Which of Blacksite's tools an agent with its own loop is given, and what it is told about them. */

import {
  BACKGROUND_TOOLS, CONTEXT_TOOLS, LOOP_TOOLS, SUBAGENT_TOOLS, TOOL_LOADING_TOOLS, TRANSCRIPT_TOOLS, withoutBackground, type ToolDefinition,
} from "../tools/definitions.js";
import { TOOL_SERVER, type OfferedTool } from "./tool-server.js";

/**
 * Left out. Reading, editing and running commands are what such an agent does with its own tools,
 * and those already show here as Blacksite's own: the same rows, diffs, approvals and rewind. A
 * second set would only be a choice to get wrong. The rest belong to Blacksite's own loop, or need
 * a model it can call, which an account that only runs an agent does not give.
 */
const NOT_OFFERED: ReadonlySet<string> = new Set([
  "file_read", "file_search", "file_list", "file_glob", "file_edit", "file_edit_batch", "json_edit",
  "file_write", "file_delete", "file_move", "file_copy", "file_mkdir",
  "shell_run", "process_start", "process_status", "process_read_output", "process_send_input", "process_stop",
  "web_search",
  ...[...SUBAGENT_TOOLS, ...BACKGROUND_TOOLS, ...LOOP_TOOLS, ...CONTEXT_TOOLS, ...TRANSCRIPT_TOOLS, ...TOOL_LOADING_TOOLS].map((tool) => tool.name),
]);

/** Described from the start. The others are listed by name, and cost a lookup the first time. */
const UPFRONT: ReadonlySet<string> = new Set([
  "question_card", "plan_create", "plan_list", "plan_doc_write", "plan_ready", "todo_create", "todo_update",
  "map_overview", "code_diagnostics", "test_run", "skill_read", "tool_output_page",
]);

export function offeredTools(tools: readonly ToolDefinition[]): OfferedTool[] {
  return tools.filter((tool) => !NOT_OFFERED.has(tool.name)).map(withoutBackground).map((tool) => ({
    name: tool.name, description: tool.description, inputSchema: tool.input_schema,
    ...(UPFRONT.has(tool.name) ? { upfront: true } : {}),
  }));
}

/** Where the agent is, for one that has the tools above. */
export function toolGuidance(tools: readonly OfferedTool[]): string {
  if (!tools.length) return "";
  const has = (name: string): boolean => tools.some((tool) => tool.name === name);
  return [
    `You are working inside the Blacksite editor, and the MCP server "${TOOL_SERVER}" is the editor's own set of tools. Read, search and edit files and run commands with your built-in tools; the editor shows those already. For everything else, when a ${TOOL_SERVER} tool and a built-in tool can both do it, use the ${TOOL_SERVER} one: its result is part of the editor, where the user sees it and can act on it.`,
    has("plan_create") ? `Plans: record one with the ${TOOL_SERVER} tool plan_create, and longer specifications with plan_doc_write. That is where the user reads, changes and runs plans. Files in your own artifact or brain folder are never shown to them, so do not write a plan there, such as implementation_plan.md.${has("plan_ready") ? " When a plan is finished, call plan_ready with its id before you present it." : ""}` : "",
    has("question_card") ? `Questions: ask with the ${TOOL_SERVER} tool question_card, which can show previews beside the options. Do not write options into your reply for the user to answer by number.` : "",
    has("mcp_call_tool") ? `The user's other MCP servers and their connected services are among the ${TOOL_SERVER} tools too.` : "",
  ].filter(Boolean).join("\n");
}
