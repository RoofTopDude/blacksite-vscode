/* Categorizes a tool name into a small icon bucket, purely for visual scanning in the
 * transcript — which kind of thing a tool call is, independent of whether it succeeded
 * (that's the status pill's job, see signal.tsx). Deliberately separate from TOOL_GROUPS
 * in format.ts, which drives the Settings tool-toggle list and groups more coarsely
 * (e.g. all file tools together) than a scannable icon wants (read vs write vs delete
 * should look different at a glance).
 */

export type ToolIconCategory =
  | "file-read" | "file-write" | "file-edit" | "file-delete" | "file-browse" | "file-search"
  | "shell" | "process"
  | "git" | "worktree"
  | "code"
  | "diagnostics"
  | "test"
  | "browser"
  | "memory" | "skill"
  | "plan" | "todo"
  | "delegate"
  | "page" | "search"
  | "mcp"
  | "data"
  | "integration-issue" | "integration-docs" | "integration-cloud"
  | "question" | "approval"
  | "default";

export function toolIconCategory(toolName: string): ToolIconCategory {
  // Typed MCP tools (mcp__<server>__<tool>) wear the MCP icon like the generic call.
  if (toolName.startsWith("mcp__")) return "mcp";
  switch (toolName) {
    case "file_read": return "file-read";
    case "transcript_document": return "file-write";
    case "file_write": return "file-write";
    case "file_edit": case "file_edit_batch": case "code_insert": case "code_replace": case "code_replace_batch": case "json_edit": return "file-edit";
    case "file_delete": return "file-delete";
    case "file_move": case "file_copy": return "file-edit";
    case "file_list": case "file_mkdir": return "file-browse";
    case "file_glob": case "file_search": return "file-search";
    case "shell_run": return "shell";
    case "process_start": case "process_status": case "process_read_output":
    case "process_send_input": case "process_stop": return "process";
    case "git_op": return "git";
    case "worktree_op": return "worktree";
    case "code_symbols": case "code_navigate": case "code_hierarchy": case "code_hover":
    case "code_rename": case "code_actions": case "code_format": case "code_inlay_hints": return "code";
    case "map_overview": case "map_relationships":
    case "map_find": case "map_impact": case "map_path": case "work_graph": return "code";
    case "map_project_set": return "code";
    // Notes are map work too — without these they were the only map tools wearing the
    // generic wrench.
    case "map_note_add": case "map_note_update": return "memory";
    case "map_note_list": case "map_note_remove": return "code";
    case "reference_read": case "reference_zoom_image": case "reference_context_read": return "file-read";
    case "reference_list": return "file-browse";
    case "reference_context_write": return "file-write";
    case "reference_search": case "reference_query_spreadsheet": case "reference_vector_search": return "search";
    case "transcript_read": return "search";
    case "diagram_check": return "diagnostics";
    case "diagram_read": return "file-read";
    case "diagram_save": return "file-write";
    case "diagram_edit": return "file-edit";
    case "code_diagnostics": case "report_problems": case "workspace_refresh": return "diagnostics";
    case "test_detect": case "test_run": return "test";
    case "memory_append": case "memory_read": case "memory_search": return "memory";
    case "skill_read": case "skill_list": case "skill_write": return "skill";
    case "plan_create": case "plan_update": case "plan_list": case "plan_ready":
    case "plan_doc_write": case "plan_doc_read": case "plan_doc_list": return "plan";
    case "todo_create": case "todo_update": case "todo_status": case "todo_list": return "todo";
    case "ticket_file": case "ticket_update": case "ticket_list": case "ticket_get":
    case "ticket_comment": case "ticket_next": case "ticket_promote": case "ticket_sweep": return "todo";
    case "loop_propose": case "loop_control": case "background_jobs": return "todo";
    case "subagent_spawn": case "subagent_followup": return "delegate";
    case "tool_output_page": return "page";
    case "context": return "page";
    case "tool_output_search": return "search";
    case "tool_search": return "search";
    case "mcp_list_tools": case "mcp_call_tool": case "mcp_list_resources": case "mcp_read_resource": case "antigravity_tool": return "mcp";
    case "question_card": return "question";
    // Both exist to make a question card's previews faithful, so they read as part of the same
    // family in the transcript rather than as unrelated utilities.
    case "ui_design_tokens": return "question";
    case "ui_preview_render": case "fresh_look": return "question";
    case "ui_preview_export": case "video_clip": return "file-write";
    case "ui_show": return "question";
    case "library_find": return "search";
    case "library_save": return "memory";
    case "approval": return "approval";
    default:
      if (toolName.startsWith("web_")) return "browser";
      if (toolName.startsWith("browser_")) return "browser";
      if (toolName.startsWith("sequence_")) return "browser";
      if (toolName.startsWith("db_") || toolName.startsWith("database_")) return "data";
      if (toolName.startsWith("github_") || toolName.startsWith("gitlab_")
        || toolName === "github_op" || toolName === "gitlab_op") return "integration-issue";
      if (toolName.startsWith("jira_") || toolName === "jira_op"
        || toolName.startsWith("confluence_") || toolName === "confluence_op") return "integration-docs";
      if (toolName.startsWith("salesforce_") || toolName === "salesforce_op") return "integration-cloud";
      return "default";
  }
}
