/* Tool result/input presentation. Pure functions ported from the legacy
   webview — given a tool name + raw result/input, produce display strings.
   No DOM access. */

/* eslint-disable @typescript-eslint/no-explicit-any */

import {
  countLabel, diagSuffix, formatBytes, formatDuration, hostLabel, humanizeWord,
  joinParts, readNum, readStr, shortPath, shortText, toolDisplayName, type ToolState,
} from "./format";

export interface ToolPresentation {
  label: string;
  preview: string;
  state: ToolState;
  mediaDataUrl: string;
  mediaLabel: string;
}

export function parseToolResult(raw: any): any {
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

/** Flags an edit that only applied after the harness stripped line-number prefixes the model
 *  had (wrongly) included in oldString. The edit succeeded, but it's worth showing rather than
 *  repairing silently — a run full of these means something upstream is feeding numbered text. */
function gutterSuffix(result: any): string {
  return typeof result?.notice === "string" && result.notice.includes("line-number") ? "line numbers stripped" : "";
}

function mutationSummary(result: any): { suffix: string; state: ToolState } {
  const mutation = result?.mutation;
  if (!mutation || typeof mutation !== "object") return { suffix: "", state: "ok" };
  const resources = Array.isArray(mutation.resourceOperations) ? mutation.resourceOperations.length : 0;
  const commands = Array.isArray(mutation.commands) ? mutation.commands.length : 0;
  const status = readStr(mutation.status);
  return {
    suffix: joinParts([
      resources ? countLabel(resources, "resource op") : "",
      commands ? countLabel(commands, "command") : "",
      status && status !== "applied" ? status : "",
      mutation.saved === false ? "save unconfirmed" : "",
    ]),
    state: status === "uncertain" || status === "conflict" || mutation.saved === false ? "warn" : "ok",
  };
}

function shellPreview(result: any): { label: string; preview: string; state: ToolState } {
  // Read the raw value before readNum(): readNum(null) coerces to 0 (Number(null) is 0, which
  // is finite), which would otherwise destroy the one signal that distinguishes "process never
  // started" (spawn failure — ENOENT, EACCES, …) from "process exited 0". A timeout kill also
  // leaves exitCode null but is already self-describing via timedOut, so it's excluded here.
  const rawExitCode = result?.exitCode;
  const spawnFailed = rawExitCode === null && result?.timedOut !== true;
  const exitCode = readNum(rawExitCode);
  return {
    label: spawnFailed ? "Failed to start" : exitCode == null || exitCode === 0 ? "Command finished" : `Exit ${exitCode}`,
    preview: joinParts([
      shortPath(result?.cwd, 36),
      shortText(result?.stdout || result?.stderr || "", 90),
      result?.timedOut ? "timed out" : "",
    ]),
    state: spawnFailed || result?.ok === false || (exitCode != null && exitCode > 0) ? "fail" : "ok",
  };
}

function gitPreview(data: any): { label: string; preview: string; state: ToolState } {
  if (!data || typeof data !== "object") return { label: "Git complete", preview: "", state: "ok" };
  if (data.status && data.remote) {
    const committed = Array.isArray(data.committed?.files) ? data.committed.files.length : 0;
    const working = new Set([
      ...(Array.isArray(data.staged?.files) ? data.staged.files.map((file: any) => file.path) : []),
      ...(Array.isArray(data.worktree?.files) ? data.worktree.files.map((file: any) => file.path) : []),
    ]).size;
    return {
      label: `${data.status.branch || "Branch"} -> ${data.base || "base unknown"}`,
      preview: joinParts([
        data.remote.provider || "local",
        committed ? `${committed} committed files` : "no committed delta",
        working ? `${working} working files` : "worktree clean",
      ]),
      state: data.baseRef ? "ok" : "warn",
    };
  }
  if (Array.isArray(data.commits)) {
    return { label: countLabel(data.commits.length, "commit"), preview: shortText(data.commits[0]?.message || "", 80), state: "ok" };
  }
  if (Array.isArray(data.files)) {
    return { label: countLabel(data.files.length, "file"), preview: joinParts([data.files[0]?.path ? shortPath(data.files[0].path, 40) : "", typeof data.raw === "string" && !data.files.length ? "no changes" : "diff captured"]), state: "ok" };
  }
  if (Array.isArray(data.branches)) {
    return { label: countLabel(data.branches.length, "branch"), preview: data.branches.find((branch: any) => branch.current)?.name || "", state: "ok" };
  }
  if (Array.isArray(data.stashes)) {
    return { label: countLabel(data.stashes.length, "stash"), preview: shortText(data.stashes[0] || "", 80), state: "ok" };
  }
  if (typeof data.branch === "string") {
    const staged = Array.isArray(data.staged) ? data.staged.length : 0;
    const unstaged = Array.isArray(data.unstaged) ? data.unstaged.length : 0;
    const untracked = Array.isArray(data.untracked) ? data.untracked.length : 0;
    return { label: data.branch || "Git status", preview: joinParts([staged ? `${staged} staged` : "", unstaged ? `${unstaged} unstaged` : "", untracked ? `${untracked} untracked` : "clean"]), state: "ok" };
  }
  if (typeof data.hash === "string") {
    return { label: `Commit ${data.hash.slice(0, 8)}`, preview: shortText(data.summary || "", 80), state: "ok" };
  }
  return { label: "Git complete", preview: shortText(JSON.stringify(data), 80), state: "ok" };
}

function isServiceToolName(toolName: string): boolean {
  return /^(github|gitlab|jira|confluence|salesforce)_/.test(toolName)
    || ["github_op", "gitlab_op", "jira_op", "confluence_op", "salesforce_op"].includes(toolName);
}

function serviceCollection(data: any): any[] | null {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return null;
  const keys = ["items", "issues", "values", "results", "records", "sobjects", "spaces"];
  for (const key of keys) {
    if (Array.isArray(data[key])) return data[key];
  }
  return null;
}

function serviceEntityLabel(entity: any, fallback: string): string {
  if (entity == null) return fallback;
  if (typeof entity === "string") return shortText(entity, 64) || fallback;
  if (typeof entity !== "object") return shortText(String(entity), 64) || fallback;
  const named = [
    entity.title, entity.name, entity.path, entity.filename, entity.summary,
    entity.path_with_namespace, entity.full_name, entity.key, entity.login,
    entity.subject, entity.id, entity.number, entity.iid,
  ].find((value) => value != null && String(value).trim());
  return shortText(String(named || fallback), 64) || fallback;
}

function serviceEntitySummary(entity: any): string {
  if (entity == null) return "";
  if (typeof entity === "string") return shortText(entity, 84);
  if (typeof entity !== "object") return shortText(String(entity), 84);
  const state = entity.status?.name || entity.state || entity.pull_request?.state || "";
  const parts = [
    entity.key,
    entity.title || entity.name || entity.path || entity.filename || entity.summary || entity.path_with_namespace || entity.full_name || entity.login || "",
    state,
  ].filter(Boolean).map((value: any) => shortText(String(value), 48));
  if (parts.length) return joinParts(parts);
  return shortText(JSON.stringify(entity), 84);
}

function serviceResultPresentation(toolName: string, result: any): ToolPresentation {
  const response = result && typeof result === "object" ? result : {};
  const ok = response?.ok !== false;
  const data = response?.data ?? response;
  const state: ToolState = ok ? "ok" : "fail";

  if (!ok) {
    return {
      label: "Request failed",
      preview: joinParts([
        readNum(response?.statusCode) != null ? `HTTP ${response.statusCode}` : "",
        shortText(typeof data === "string" ? data : JSON.stringify(data), 100),
      ]),
      state, mediaDataUrl: "", mediaLabel: "",
    };
  }

  const collection = serviceCollection(data);
  if (collection) {
    return {
      label: countLabel(collection.length, "item"),
      preview: joinParts([
        readNum(response?.statusCode) != null ? `HTTP ${response.statusCode}` : "",
        serviceEntitySummary(collection[0]),
      ]),
      state, mediaDataUrl: "", mediaLabel: "",
    };
  }

  return {
    label: serviceEntityLabel(data, toolDisplayName(toolName)),
    preview: joinParts([
      readNum(response?.statusCode) != null ? `HTTP ${response.statusCode}` : "",
      serviceEntitySummary(data),
    ]),
    state, mediaDataUrl: "", mediaLabel: "",
  };
}

/** One question's answer as the agent received it, in words. */
function answerText(answer: any): string {
  if (!answer || answer.declined) return "Skipped";
  const chosen = Array.isArray(answer.ranking) ? answer.ranking : Array.isArray(answer.selectedLabels) ? answer.selectedLabels : [];
  const parts = [chosen.join(Array.isArray(answer.ranking) ? " › " : ", "), answer.value != null ? String(answer.value) : "", String(answer.text ?? "")];
  return parts.filter(Boolean).join(" — ") || "Answered";
}

export function toolResultPresentation(toolName: string, rawResult: any): ToolPresentation {
  // A typed MCP tool's result has the same shape as mcp_call_tool's.
  if (toolName.startsWith("mcp__")) toolName = "mcp_call_tool";
  const result = parseToolResult(rawResult);
  if (result && typeof result === "object" && !Array.isArray(result) && typeof result.error === "string") {
    return { label: "Failed", preview: shortText(result.error, 140), state: "fail", mediaDataUrl: "", mediaLabel: "" };
  }

  if (isServiceToolName(toolName)) {
    return serviceResultPresentation(toolName, result);
  }

  const none = { mediaDataUrl: "", mediaLabel: "" };
  switch (toolName) {
    case "transcript_document":
      return {
        label: readStr(result?.title) || "Transcript document",
        preview: joinParts([
          readStr(result?.docType),
          readNum(result?.wordCount) ? `${readNum(result.wordCount)!.toLocaleString()} words` : "",
          readStr(result?.filename),
        ]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "tool_search": {
      const names = (Array.isArray(result?.loaded) ? result.loaded : []).map((tool: { name?: unknown }) => readStr(tool?.name)).filter(Boolean);
      return { label: countLabel(names.length, "tool"), preview: shortText(names.map(toolDisplayName).join(", "), 140), state: "ok", ...none };
    }
    case "diagram_check":
      return {
        label: result?.ok === false ? "Does not parse" : (readStr(result?.kind) || "Diagram"),
        preview: result?.ok === false
          ? joinParts([readNum(result?.line) ? `line ${result.line}` : "", shortText(readStr(result?.error), 90)])
          : joinParts([result?.checked === false ? "not verified" : "valid", readNum(result?.lines) ? `${result.lines} lines` : "", readNum(result?.rows) ? countLabel(result.rows, "row") : "", Array.isArray(result?.advice) && result.advice.length ? "has advice" : ""]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "diagram_read":
      return {
        label: readStr(result?.name) || "Saved diagrams",
        preview: result?.name
          ? `lines ${readNum(result?.fromLine) ?? 1}–${readNum(result?.toLine) ?? "?"} of ${readNum(result?.totalLines) ?? "?"}`
          : countLabel(readNum(result?.count) ?? 0, "diagram"),
        state: "ok",
        ...none,
      };
    case "diagram_save":
    case "diagram_edit":
      return {
        label: `${toolName === "diagram_edit" ? "Edited" : "Saved"} ${readStr(result?.name) || "diagram"}`,
        preview: joinParts([
          Array.isArray(result?.edits) ? countLabel(result.edits.length, "edit") : "",
          readStr(result?.kind),
          readNum(result?.lines) ? `${result.lines} lines` : "",
          result?.warning ? "does not parse" : "",
        ]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "browser_screenshot":
      return { label: "Screenshot captured", preview: joinParts([formatBytes(result?.sizeBytes), hostLabel(result?.url), result?.fullPage ? "full page" : "viewport"]), state: "ok", mediaDataUrl: readStr(result?.dataUrl), mediaLabel: hostLabel(result?.url) || "Screenshot preview" };
    case "fresh_look":
      return {
        label: "Fresh look",
        preview: joinParts([shortText((Array.isArray(result?.weakest) ? result.weakest : []).map((entry: { what?: unknown }) => readStr(entry?.what)).filter(Boolean).join(" · "), 140), readStr(result?.cost)]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "ui_preview_export":
    case "video_clip": {
      const files = Array.isArray(result?.files) ? result.files as Array<{ path?: unknown; bytes?: unknown }> : [];
      return {
        label: files.length === 1 ? `Saved ${readStr(files[0]!.path).split("/").pop()}` : `Saved ${countLabel(files.length, "file")}`,
        preview: joinParts([
          readNum(result?.width) && readNum(result?.height) ? `${readNum(result.width)}x${readNum(result.height)}` : "",
          readNum(result?.seconds) !== undefined ? `${readNum(result.seconds)} s` : "",
          formatBytes(files.reduce((sum, file) => sum + (readNum(file.bytes) ?? 0), 0)),
        ]),
        state: result?.ok === false ? "fail" : "ok",
        mediaDataUrl: readStr(result?.dataUrl),
        mediaLabel: "First and last picture of each clip",
      };
    }
    case "ui_show":
      return { label: `Showed ${readStr(result?.title) || "a preview"}`, preview: joinParts([readStr(result?.kind), readNum(result?.slides) ? countLabel(result.slides, "slide") : "", Array.isArray(result?.findings) && result.findings.length ? countLabel(result.findings.length, "finding") : ""]), state: result?.ok === false ? "fail" : "ok", ...none };
    case "library_find":
      return { label: countLabel(readNum(result?.total) ?? 0, "item"), preview: shortText((Array.isArray(result?.items) ? result.items : []).map((item: { title?: unknown }) => readStr(item?.title)).filter(Boolean).join(", "), 100), state: "ok", ...none };
    case "library_save":
      return { label: `Kept ${readStr(result?.title) || readStr(result?.name) || "item"}`, preview: joinParts([readStr(result?.kind), result?.created === false ? "updated" : ""]), state: result?.ok === false ? "fail" : "ok", ...none };
    case "ui_preview_render":
      return {
        label: result?.timeline?.kind === "sound" ? "Sound measured" : "UI preview rendered",
        preview: joinParts([
          readNum(result?.timeline?.duration) ? `${Number(readNum(result.timeline.duration)!.toFixed(1))} s` : "",
          Array.isArray(result?.moments) && result.moments.length > 1 ? countLabel(result.moments.length, "moment") : "",
          Array.isArray(result?.tracks) ? countLabel(result.tracks.length, "track") : "",
          readNum(result?.width) && readNum(result?.height) ? `${readNum(result.width)}x${readNum(result.height)}` : "",
          Array.isArray(result?.findings) && result.findings.length ? countLabel(result.findings.length, "finding") : "",
          Array.isArray(result?.previewErrors) && result.previewErrors.length
            ? countLabel(result.previewErrors.length, "runtime error")
            : "sandbox clean",
          Array.isArray(result?.buildWarnings) && result.buildWarnings.length
            ? countLabel(result.buildWarnings.length, "build warning")
            : "",
        ]),
        state: result?.ok === false ? "fail" : "ok",
        mediaDataUrl: readStr(result?.dataUrl),
        mediaLabel: "Rendered UI preview - open to inspect",
      };
    case "reference_zoom_image":
      return {
        label: `Zoomed ${readStr(result?.name) || "image"}`,
        preview: result?.region ? `${result.region.width}×${result.region.height} → ${result?.zoomedWidth}×${result?.zoomedHeight}` : "",
        state: "ok",
        mediaDataUrl: readStr(result?.mediaDataUrl),
        mediaLabel: readStr(result?.name) || "Zoomed region",
      };
    case "reference_query_spreadsheet": {
      const rows = Array.isArray(result?.result) ? result.result.length : (result?.result != null ? 1 : 0);
      return {
        label: readStr(result?.name) || "Spreadsheet queried",
        preview: joinParts([result?.sheet ? `sheet: ${result.sheet}` : "", countLabel(rows, "match", "matches"), countLabel(readNum(result?.rowCount) ?? 0, "row")]),
        state: "ok", ...none,
      };
    }
    case "browser_navigate":
      return { label: hostLabel(result?.url) || "Navigation complete", preview: shortText(result?.title || "", 90), state: "ok", ...none };
    case "browser_get_text":
      return { label: "Text captured", preview: joinParts([result?.text ? `${result.text.length} chars` : "", result?.truncated ? "truncated" : "", shortText(result?.text || "", 80)]), state: "ok", ...none };
    case "browser_click":
    case "browser_type":
      return { label: toolName === "browser_click" ? "Element clicked" : "Text entered", preview: joinParts([shortText(result?.selector || "", 60), result?.charsTyped ? `${result.charsTyped} chars` : ""]), state: "ok", ...none };
    case "browser_evaluate":
      return { label: "Evaluation complete", preview: shortText(typeof result?.result === "string" ? result.result : JSON.stringify(result?.result), 90), state: "ok", ...none };
    case "browser_run_script": {
      const steps: Array<Record<string, unknown>> = Array.isArray(result?.steps) ? result.steps : [];
      const lastShot = [...steps].reverse().find((s) => s?.["action"] === "screenshot" && typeof s["dataUrl"] === "string");
      return {
        label: `Script: ${countLabel(steps.length, "step")}${result?.stoppedEarly ? " (stopped early)" : ""}`,
        preview: steps.map((s) => String(s["action"] ?? "")).filter(Boolean).join(" → "),
        state: result?.ok === false ? "fail" : "ok",
        mediaDataUrl: lastShot ? readStr(lastShot["dataUrl"]) : "",
        mediaLabel: lastShot ? "Last screenshot in sequence" : "",
      };
    }
    case "sequence_discover":
      return {
        label: `Discovered ${countLabel(readNum(result?.surface_count) ?? readNum(result?.surfaceCount) ?? (Array.isArray(result?.surfaces) ? result.surfaces.length : 0), "surface")}`,
        preview: joinParts([readStr(result?.adapter), result?.has_more || result?.hasMore ? "more available" : ""]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "sequence_execute":
      return {
        label: joinParts([readStr(result?.status) || "Run retained", readStr(result?.run_id || result?.runId)]),
        preview: result?.coverage
          ? `${readNum(result.coverage.completed) ?? 0}/${readNum(result.coverage.total) ?? 0} steps`
          : shortText(result?.summary || "", 100),
        state: result?.ok === false || result?.status === "failed" ? "fail" : "ok",
        ...none,
      };
    case "sequence_inspect":
      return {
        label: joinParts(["Run inspection", readStr(result?.run_id || result?.runId)]),
        preview: joinParts([
          readStr(result?.cursor?.stepId || result?.cursor?.eventId),
          Array.isArray(result?.events) ? countLabel(result.events.length, "event") : "",
        ]),
        state: result?.ok === false ? "fail" : "ok",
        mediaDataUrl: readStr(result?.mediaDataUrl || result?.dataUrl),
        mediaLabel: "Run observation",
      };
    case "sequence_compare":
      return {
        label: `Compared ${countLabel(
          Array.isArray(result?.comparison?.differences)
            ? result.comparison.differences.length
            : Array.isArray(result?.differences)
              ? result.differences.length
              : 0,
          "difference",
        )}`,
        preview: joinParts([
          readStr(result?.left_run_id || result?.leftRunId || result?.comparison?.leftRunId),
          readStr(result?.right_run_id || result?.rightRunId || result?.comparison?.rightRunId),
        ]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "sequence_resume":
      return {
        label: result?.ok === false ? "Resume unavailable" : "Run resumed",
        preview: shortText(result?.error || result?.run_id || result?.runId || "", 120),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "sequence_search":
      return {
        label: `Found ${countLabel(Array.isArray(result?.runs) ? result.runs.length : 0, "run")}`,
        preview: result?.has_more || result?.hasMore ? "more available" : "",
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    case "file_list":
      return { label: shortPath(result?.path, 48) || "Directory listed", preview: joinParts([Array.isArray(result?.entries) ? countLabel(result.entries.length, "entry") : "", result?.truncated ? "truncated" : ""]), state: "ok", ...none };
    case "file_read": {
      // An image read carries a data URL instead of text — show the picture, like browser_screenshot.
      if (typeof result?.mediaDataUrl === "string") {
        return {
          label: shortPath(result?.path, 48) || "Image read",
          preview: joinParts([readStr(result?.mediaType), formatBytes(result?.sizeBytes)]),
          state: "ok",
          mediaDataUrl: result.mediaDataUrl,
          mediaLabel: shortPath(result?.path, 48) || "Image",
        };
      }
      const window = result?.startLine != null && result?.endLine != null && result?.lines != null && result.hasMore
        ? `lines ${result.startLine}-${result.endLine} of ${result.lines}`
        : (readNum(result?.lines) != null ? countLabel(result.lines, "line") : "");
      return { label: shortPath(result?.path, 48) || "File read", preview: joinParts([window, formatBytes(result?.sizeBytes)]), state: "ok", ...none };
    }
    case "file_write":
      return { label: shortPath(result?.path, 48) || "File written", preview: joinParts([formatBytes(result?.bytesWritten), diagSuffix(result)]), state: "ok", ...none };
    case "antigravity_tool":
      return { label: shortText(result?.title, 60) || toolDisplayName(toolName), preview: shortText(result?.content || "", 90), state: "ok", ...none };
    case "file_edit":
      return { label: shortPath(result?.path, 48) || "File edited", preview: joinParts([result?.replacements != null ? countLabel(result.replacements, "replacement") : "Applied", gutterSuffix(result), diagSuffix(result)]), state: "ok", ...none };
    case "file_edit_batch": {
      const editCount = readNum(result?.edits) ?? (Array.isArray(result?.applied) ? result.applied.length : null);
      const fileCount = readNum(result?.files);
      return {
        label: editCount != null ? countLabel(editCount, "edit") : "Batch edit applied",
        preview: joinParts([fileCount != null ? countLabel(fileCount, "file") : "", gutterSuffix(result), diagSuffix(result)]),
        state: "ok", ...none,
      };
    }
    case "json_edit":
      return { label: shortPath(result?.path, 48) || "JSON edited", preview: joinParts([result?.operations != null ? countLabel(result.operations, "operation") : "Applied", diagSuffix(result)]), state: "ok", ...none };
    case "report_problems":
      return { label: result?.count ? countLabel(result.count, "problem") : "Problems cleared", preview: result?.files ? countLabel(result.files, "file") : "", state: "ok", ...none };
    case "workspace_refresh": {
      const dropped = Array.isArray(result?.droppedReminders) ? result.droppedReminders.length : 0;
      const outstanding = Array.isArray(result?.outstanding) ? result.outstanding.length : 0;
      return {
        label: dropped ? `${countLabel(dropped, "stale reminder")} dropped` : "In sync with disk",
        preview: outstanding ? `${countLabel(outstanding, "item")} outstanding` : "Nothing outstanding",
        state: "ok", ...none,
      };
    }
    case "code_symbols":
      return { label: result?.scope === "workspace" ? countLabel((result?.symbols || []).length, "symbol") : (shortPath(result?.path, 48) || "Symbols"), preview: result?.scope === "workspace" ? shortText(result?.query || "", 40) : (result?.notice ? shortText(result.notice, 70) : countLabel((result?.symbols || []).length, "top-level symbol")), state: "ok", ...none };
    case "code_navigate": {
      const locs = Array.isArray(result?.locations) ? result.locations : [];
      const first = locs[0];
      return { label: locs.length ? countLabel(locs.length, result?.kind === "references" ? "reference" : "location") : "No results", preview: first ? joinParts([`${shortPath(first.path, 40)}:${first.line}`, result?.truncated ? "truncated" : ""]) : (result?.notice || "nothing found"), state: result?.ok === false ? "fail" : "ok", ...none };
    }
    case "code_hierarchy": {
      const rows = Array.isArray(result?.results) ? result.results : [];
      const first = rows[0];
      const graph = result?.graph;
      const unit = result?.kind === "callers" || result?.kind === "callees" ? "call" : "type";
      return {
        label: rows.length ? countLabel(rows.length, unit) : "No results",
        preview: graph?.requestedDepth > 1
          ? joinParts([countLabel(graph.nodes?.length || 0, "node"), countLabel(graph.edges?.length || 0, "edge"), graph.status === "partial" ? "partial" : ""])
          : first ? joinParts([`${shortText(first.symbol || "", 28)}`, first.path ? `${shortPath(first.path, 32)}:${first.line}` : ""]) : (result?.notice || "nothing found"),
        // Finding nothing is an answer. Only a lookup that could not run has failed.
        state: result?.ok === false ? "fail" : graph?.status === "partial" ? "warn" : "ok",
        ...none,
      };
    }
    case "code_hover":
      return { label: "Hover", preview: shortText(result?.text || "nothing found", 90), state: result?.ok === false ? "fail" : "ok", ...none };
    case "code_diagnostics": {
      const c = result?.counts || {};
      const summary = joinParts([c.error ? countLabel(c.error, "error") : "", c.warning ? countLabel(c.warning, "warning") : ""]);
      const uncertain = ["partial", "unknown", "timed_out", "cancelled"].includes(result?.status);
      const emptyLabel = result?.status === "partial" ? "No published problems" : uncertain ? "Diagnostics unconfirmed" : "No problems";
      const coverage = result?.scope === "published_workspace"
        ? "published coverage partial"
        : result?.scope === "activated_workspace"
          ? joinParts([`${result?.coverage?.activatedFiles || 0}/${result?.coverage?.requestedFiles || 0} activated`, result?.coverage?.capped ? "capped" : ""])
          : result?.status;
      return {
        label: summary || emptyLabel,
        preview: joinParts([countLabel((result?.problems || []).length, "shown"), coverage, result?.truncated ? "truncated" : ""]),
        state: c.error ? "fail" : uncertain ? "warn" : "ok",
        ...none,
      };
    }
    case "code_insert": {
      const mutation = mutationSummary(result);
      return { label: result?.symbol ? `Inserted near ${shortText(result.symbol, 32)}` : (shortPath(result?.path, 48) || "Inserted"), preview: joinParts([diagSuffix(result), mutation.suffix]), state: mutation.state, ...none };
    }
    case "code_rename": {
      const mutation = mutationSummary(result);
      return { label: result?.newName ? `Renamed → ${shortText(result.newName, 36)}` : "Renamed", preview: joinParts([result?.files != null ? countLabel(result.files, "file") : "", result?.edits != null ? countLabel(result.edits, "edit") : "", diagSuffix(result), mutation.suffix]), state: mutation.state, ...none };
    }
    case "code_replace": {
      const mutation = mutationSummary(result);
      return { label: result?.symbol ? `Replaced ${shortText(result.symbol, 36)}` : (shortPath(result?.path, 48) || "Replaced"), preview: joinParts([result?.startLine != null && result?.endLine != null ? `lines ${result.startLine}-${result.endLine}` : "", diagSuffix(result), mutation.suffix]), state: mutation.state, ...none };
    }
    case "code_replace_batch": {
      const editCount = readNum(result?.edits);
      const fileCount = readNum(result?.files);
      const mutation = mutationSummary(result);
      return {
        label: editCount != null ? countLabel(editCount, "symbol") : "Batch replace applied",
        preview: joinParts([fileCount != null ? countLabel(fileCount, "file") : "", diagSuffix(result), mutation.suffix]),
        state: mutation.state, ...none,
      };
    }
    case "code_actions": {
      if (Array.isArray(result?.actions)) {
        return { label: result.actions.length ? countLabel(result.actions.length, "action") : "No actions", preview: shortText((result.actions[0]?.title) || result?.notice || result?.message || "", 80), state: "ok", ...none };
      }
      const mutation = mutationSummary(result);
      return { label: result?.title ? shortText(result.title, 48) : "Code action applied", preview: joinParts([result?.files != null ? countLabel(result.files, "file") : "", result?.ranEditorCommand ? "ran command" : "", diagSuffix(result), mutation.suffix]), state: mutation.state, ...none };
    }
    case "code_format": {
      const mutation = mutationSummary(result);
      return { label: result?.formatted ? "Formatted" : "Already formatted", preview: joinParts([result?.edits != null ? countLabel(result.edits, "edit") : (result?.message || result?.notice ? shortText(result.notice || result.message, 70) : ""), mutation.suffix]), state: mutation.state, ...none };
    }
    case "code_inlay_hints": {
      const hints = Array.isArray(result?.hints) ? result.hints : [];
      return { label: hints.length ? countLabel(hints.length, "hint") : "No hints", preview: hints.length ? joinParts([shortText(hints[0]?.label || "", 40), result?.truncated ? "truncated" : ""]) : (result?.notice || ""), state: "ok", ...none };
    }
    case "map_project_set": {
      const count = Array.isArray(result?.declarations) ? result.declarations.length : 0;
      return result?.ok === false
        ? { label: "Not changed", preview: readStr(result?.error) || "", state: "fail", ...none }
        : { label: "Project set", preview: count ? countLabel(count, "choice") + " recorded" : "", state: "ok", ...none };
    }
    case "map_overview": {
      if (result?.ok !== false && typeof result?.root === "string") {
        return {
          label: `${readStr(result.name)} · ${(readNum(result.files) ?? 0).toLocaleString()} files`,
          preview: joinParts([
            Array.isArray(result.dependsOn) && result.dependsOn.length ? `depends on ${result.dependsOn.length}` : "",
            Array.isArray(result.usedBy) && result.usedBy.length ? `used by ${result.usedBy.length}` : "",
          ]),
          state: "ok",
          ...none,
        };
      }
      const coverage = result?.coverage || {};
      const indexedFiles = readNum(coverage?.indexedFiles) ?? 0;
      const projectCount = Array.isArray(result?.projects) ? result.projects.length : 0;
      const areaCount = Array.isArray(result?.areas) ? result.areas.length : 0;
      const flowCount = Array.isArray(result?.serviceFlows) ? result.serviceFlows.length : 0;
      return {
        label: indexedFiles ? `${indexedFiles.toLocaleString()} files mapped` : "Workspace mapped",
        preview: joinParts([
          projectCount ? countLabel(projectCount, "project") : "",
          areaCount ? countLabel(areaCount, "area") : "",
          flowCount ? countLabel(flowCount, "service flow") : "",
          coverage?.truncated ? "partial index" : "",
        ]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    }
    case "map_impact": {
      const reached = readNum(result?.reachedCount) ?? 0;
      const areas = Array.isArray(result?.areas) ? result.areas.length : 0;
      return {
        label: result?.ok === false ? "Impact unavailable" : `${countLabel(reached, "file")} reached`,
        preview: joinParts([
          readStr(result?.direction),
          result?.depth != null ? `depth ${readNum(result.depth) ?? result.depth}` : "",
          areas ? countLabel(areas, "area") : "",
          result?.truncated ? "truncated" : "",
        ]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    }
    case "map_path": {
      const routes = Array.isArray(result?.routes) ? result.routes : [];
      const shortest = readNum(routes[0]?.hops);
      return {
        label: result?.ok === false ? "Path unavailable" : (routes.length ? countLabel(routes.length, "route") : "No route found"),
        preview: joinParts([shortest != null ? `shortest ${countLabel(shortest, "hop")}` : "", shortText(result?.hint || "", 60)]),
        // No route is a real answer about the codebase, not a tool failure.
        state: result?.ok === false ? "fail" : (routes.length ? "ok" : "warn"),
        ...none,
      };
    }
    case "map_find": {
      const matched = readNum(result?.matched) ?? 0;
      const returned = Array.isArray(result?.files) ? result.files.length : 0;
      return {
        label: result?.ok === false ? "Map search unavailable" : countLabel(matched, "file"),
        preview: joinParts([
          matched > returned ? `showing ${returned}` : "",
          readStr(result?.sortBy) ? `by ${readStr(result.sortBy)}` : "",
          result?.gitLayerUnavailable ? "no git layer" : "",
        ]),
        state: result?.ok === false ? "fail" : "ok",
        ...none,
      };
    }
    case "file_mkdir":
      return { label: shortPath(result?.path, 48) || "Directory created", preview: "", state: "ok", ...none };
    case "file_delete":
      return { label: shortPath(result?.path, 48) || "Path deleted", preview: "", state: "ok", ...none };
    case "file_move":
      return { label: result?.destination ? `Moved → ${shortPath(result.destination, 44)}` : "Path moved", preview: joinParts([shortPath(result?.source, 44), diagSuffix(result)]), state: "ok", ...none };
    case "file_copy":
      return { label: result?.relativeDestination || result?.destination ? `Copied → ${shortPath(result.relativeDestination ?? result.destination, 44)}` : "Path copied", preview: joinParts([shortPath(result?.source, 44), readStr(result?.kind)]), state: "ok", ...none };
    case "file_glob":
      return { label: shortPath(result?.path, 48) || "Glob complete", preview: joinParts([Array.isArray(result?.results) ? countLabel(result.results.length, "match") : "", shortText(result?.pattern || "", 60), result?.truncated ? "truncated" : ""]), state: "ok", ...none };
    case "file_search": {
      // The three output modes carry their hits in different fields — label each on its own terms.
      const shown = result?.outputMode === "files_with_matches"
        ? (Array.isArray(result?.files) ? countLabel(result.files.length, "file") : "")
        : result?.outputMode === "count"
        ? (Array.isArray(result?.counts) ? countLabel(result.counts.length, "file") : "")
        : (Array.isArray(result?.results) ? countLabel(result.results.length, "match") : "");
      const total = readNum(result?.totalMatches);
      return {
        label: shortPath(result?.path, 48) || "Search complete",
        preview: joinParts([shown, total != null ? `${total} total` : "", shortText(result?.pattern || "", 50), result?.truncated ? "truncated" : ""]),
        state: "ok", ...none,
      };
    }
    case "question_card": {
      const answers = Array.isArray(result?.answers) ? result.answers : null;
      if (!answers || answers.length === 0) return { label: "Answered", preview: "", state: "ok", ...none };
      if (answers.length === 1) return { label: answerText(answers[0]), preview: "", state: "ok", ...none };
      const skipped = answers.filter((answer: any) => answer?.declined).length;
      return { label: skipped === answers.length ? "Skipped" : `${answers.length} answers`, preview: "", state: "ok", ...none };
    }
    case "shell_run":
      return { ...shellPreview(result), ...none };
    case "process_start":
      return { label: "Process started", preview: joinParts([result?.process?.handleId || "", shortPath(result?.process?.cwd || "", 36)]), state: "ok", ...none };
    case "process_status":
      return { label: result?.process?.status || "Process status", preview: joinParts([result?.process?.handleId || "", shortPath(result?.process?.cwd || "", 36)]), state: result?.process?.status === "failed" ? "fail" : "ok", ...none };
    case "process_read_output":
      return { label: "Output read", preview: joinParts([Array.isArray(result?.output?.entries) ? countLabel(result.output.entries.length, "line") : "", shortText(result?.output?.entries?.[0]?.text || "", 80)]), state: "ok", ...none };
    case "process_stop":
      return { label: result?.stopped ? "Process stopped" : "Stop requested", preview: result?.process?.handleId || "", state: "ok", ...none };
    case "git_op":
      return { ...gitPreview(result?.data || result), ...none };
    case "test_detect":
      return { label: humanizeWord(result?.framework || "unknown"), preview: "test framework", state: result?.framework === "unknown" ? "fail" : "ok", ...none };
    case "test_run":
      return { label: result?.failed ? `${result.failed} failed` : `${result?.passed || 0} passed`, preview: joinParts([result?.framework || "", result?.skipped ? `${result.skipped} skipped` : "", formatDuration(result?.durationMs)]), state: result?.ok === false ? "fail" : "ok", ...none };
    case "worktree_op":
      return { label: shortPath(result?.worktreePath || result?.path || "", 48) || "Worktree updated", preview: shortText(JSON.stringify(result), 80), state: "ok", ...none };
    case "subagent_spawn":
      return { label: result?.subRequestId ? "Delegated lane complete" : "Delegated lane", preview: joinParts([result?.subRequestId || "", result?.toolRounds != null ? countLabel(result.toolRounds, "tool round") : "", shortText(result?.answer || "", 90)]), state: result?.answer ? "ok" : "fail", ...none };
    case "subagent_followup":
      // A failed follow-up still carries partialAnswer, which is the part worth previewing.
      return { label: result?.ok ? "Lane follow-up complete" : "Lane follow-up failed", preview: joinParts([result?.subRequestId || "", result?.toolRounds != null ? countLabel(result.toolRounds, "tool round") : "", shortText(result?.answer || result?.partialAnswer || result?.error || "", 90)]), state: result?.ok ? "ok" : "fail", ...none };
    case "database_list":
      return { label: countLabel(Array.isArray(result?.connections) ? result.connections.length : 0, "connection"), preview: shortText((result?.connections ?? []).map((entry: any) => readStr(entry?.name)).filter(Boolean).join(", "), 90), state: "ok", ...none };
    case "database_schema":
      return { label: result?.table ? countLabel(Array.isArray(result.columns) ? result.columns.length : 0, "column") : countLabel(Array.isArray(result?.tables) ? result.tables.length : 0, "table"), preview: readStr(result?.connection), state: "ok", ...none };
    case "database_query":
      return { label: countLabel(readNum(result?.rowCount) ?? 0, "row"), preview: joinParts([countLabel(readNum(result?.rowCount) ?? 0, "row"), result?.more ? "may be more" : "", readStr(result?.savedAs) ? `saved as ${result.savedAs}` : ""]), state: "ok", ...none };
    case "mcp_list_tools":
      return { label: Array.isArray(result?.tools) ? countLabel(result.tools.length, "tool") : "Tools listed", preview: shortText(result?.server?.url || "", 70), state: "ok", ...none };
    case "mcp_call_tool":
      return { label: Array.isArray(result?.images) && result.images.length ? `MCP tool complete · ${countLabel(result.images.length, "image")}` : "MCP tool complete", preview: shortText(mcpContentText(result) || JSON.stringify(result), 90), state: "ok", ...none };
    case "mcp_list_resources":
      return { label: Array.isArray(result?.resources) ? countLabel(result.resources.length, "resource") : "Resources listed", preview: shortText((result?.resources ?? []).map((resource: any) => resource?.name || resource?.uri).filter(Boolean).join(", "), 90), state: "ok", ...none };
    case "mcp_read_resource":
      return { label: Array.isArray(result?.contents) ? countLabel(result.contents.length, "part") : "Resource read", preview: shortText((result?.contents ?? []).map((part: any) => part?.text || part?.binary || "").join(" "), 90), state: "ok", ...none };
    case "tool_output_page": {
      // The failure case (unknown/expired toolCallId) is already caught by the generic
      // `result.error` check above this switch — only the success shape reaches here.
      const offset = readNum(result?.offset) ?? 0;
      const total = readNum(result?.totalLength) ?? 0;
      const shown = typeof result?.content === "string" ? result.content.length : 0;
      return {
        label: `Chars ${offset.toLocaleString()}–${(offset + shown).toLocaleString()} of ${total.toLocaleString()}`,
        preview: result?.hasMore ? "More output remains" : "Reached the end of the output",
        state: "ok", ...none,
      };
    }
    case "context": {
      if (Array.isArray(result?.setAside)) {
        const freed = readNum(result?.freedTokensPerRequest) ?? 0;
        return { label: result.setAside.length ? `Set aside ${countLabel(result.setAside.length, "result")}` : "Nothing set aside", preview: freed ? `~${freed.toLocaleString()} tokens freed per request` : "", state: "ok", ...none };
      }
      if (typeof result?.stored === "number") return { label: "Carry-forward note stored", preview: `${result.stored.toLocaleString()} characters`, state: "ok", ...none };
      const tokens = readNum(result?.tokens);
      return { label: tokens != null ? `~${tokens.toLocaleString()} tokens in context` : "Context reviewed", preview: Array.isArray(result?.toolResults) ? countLabel(result.toolResults.length, "tool result") : "", state: "ok", ...none };
    }
    case "tool_output_search": {
      const total = readNum(result?.totalMatches) ?? 0;
      const shown = Array.isArray(result?.matches) ? result.matches.length : 0;
      return {
        label: total === 0 ? "No matches" : countLabel(total, "match", "matches"),
        preview: result?.truncated ? `Showing first ${shown} — narrow the pattern for the rest` : "",
        state: "ok", ...none,
      };
    }
    default: {
      if (result && typeof result === "object" && !Array.isArray(result)) {
        if (Array.isArray(result.results)) {
          return { label: countLabel(result.results.length, "result"), preview: shortText(result.results[0] || "", 80), state: "ok", ...none };
        }
        if (typeof result.path === "string") {
          return { label: shortPath(result.path, 48), preview: shortText(JSON.stringify(result), 80), state: "ok", ...none };
        }
      }
      return { label: toolDisplayName(toolName), preview: shortText(typeof result === "string" ? result : JSON.stringify(result), 90), state: "ok", ...none };
    }
  }
}

/** The text blocks of an MCP result, which is what is worth previewing. */
function mcpContentText(result: any): string {
  if (!Array.isArray(result?.content)) return typeof result?.content === "string" ? result.content : "";
  return result.content.map((block: any) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).filter(Boolean).join(" ");
}

export function toolInputPreview(toolName: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  const data = input;
  // A typed MCP tool's input is the server tool's own arguments: show the first few values.
  if (toolName.startsWith("mcp__")) {
    return shortText(Object.values(data).filter((value) => typeof value === "string" || typeof value === "number").slice(0, 3).join(" · "), 70);
  }
  if (toolName.startsWith("github_") || toolName === "github_op") {
    return joinParts([joinParts([readStr(data.owner), readStr(data.repo)]), readStr(data.number || data.path || data.ref || ""), shortText(data.query || data.title || data.body || "", 60)]);
  }
  if (toolName.startsWith("gitlab_") || toolName === "gitlab_op") {
    return joinParts([shortText(data.projectId || "", 44), readStr(data.iid || data.sourceBranch || data.targetBranch || ""), shortText(data.title || data.description || "", 60)]);
  }
  if (toolName.startsWith("jira_") || toolName === "jira_op") {
    return joinParts([hostLabel(data.host || ""), readStr(data.key || data.project || ""), shortText(data.jql || data.summary || data.body || "", 60)]);
  }
  if (toolName.startsWith("confluence_") || toolName === "confluence_op") {
    return joinParts([hostLabel(data.host || ""), readStr(data.pageId || data.spaceKey || ""), shortText(data.query || data.title || "", 60)]);
  }
  if (toolName.startsWith("salesforce_") || toolName === "salesforce_op") {
    return joinParts([hostLabel(data.instanceUrl || ""), readStr(data.objectType || data.id || ""), shortText(data.soql || "", 60)]);
  }
  switch (toolName) {
    case "antigravity_tool":
      return shortText(data.title, 90);
    case "shell_run":
    case "process_start":
      return joinParts([readStr(data.command), Array.isArray(data.args) ? shortText(data.args.slice(0, 3).join(" "), 60) : "", shortPath(data.cwd, 36)]);
    case "process_status":
    case "process_stop":
    case "process_read_output":
      return readStr(data.handleId);
    case "process_send_input":
      return joinParts([readStr(data.handleId), shortText(data.input, 50)]);
    case "file_read":
      return joinParts([shortPath(data.path, 48), data.offset != null ? `from line ${readNum(data.offset)}` : ""]);
    case "file_write":
    case "file_delete":
    case "file_mkdir":
    case "file_list":
      return shortPath(data.path, 60);
    case "file_edit":
      return joinParts([shortPath(data.path, 48), data.replaceAll ? "all" : "", data.expectedReplacements != null ? `expect ${readNum(data.expectedReplacements)}` : ""]);
    case "file_move":
    case "file_copy":
      return joinParts([shortPath(data.source, 40), data.destination ? `→ ${shortPath(data.destination, 40)}` : ""]);
    case "file_edit_batch":
      return Array.isArray(data.edits) ? countLabel(data.edits.length, "edit") : "";
    case "json_edit":
      return joinParts([shortPath(data.path, 40), Array.isArray(data.operations) ? countLabel(data.operations.length, "op") : ""]);
    case "file_glob":
      return joinParts([shortPath(data.path, 40), shortText(data.pattern, 60)]);
    case "file_search":
      return joinParts([shortPath(data.path, 40), shortText(data.pattern, 50), readStr(data.outputMode), readStr(data.include)]);
    case "git_op":
      return joinParts([readStr(data.op), shortPath(data.path || data.cwd, 40), readStr(data.branch || data.name)]);
    case "memory_append":
      return shortText(data.note, 70);
    case "diagram_check":
      return readStr(data.name) || (readStr(data.language) === "chart" ? "chart block" : "source");
    case "diagram_read":
      return data.name ? joinParts([readStr(data.name), data.fromLine ? `from line ${data.fromLine}` : ""]) : "saved diagrams";
    case "diagram_save":
      return readStr(data.name);
    case "diagram_edit":
      return joinParts([readStr(data.name), Array.isArray(data.edits) ? countLabel(data.edits.length, "edit") : ""]);
    case "report_problems":
      return data.clear ? "clear" : (Array.isArray(data.problems) ? countLabel(data.problems.length, "problem") : "");
    case "code_symbols":
      return data.query ? shortText(data.query, 50) : shortPath(data.path, 48);
    case "code_navigate":
    case "code_hierarchy":
      return joinParts([readStr(data.kind), data.target && (data.target.symbol ? shortText(data.target.symbol, 40) : shortPath(data.target.path, 40))]);
    case "code_hover":
      return data.target ? (data.target.symbol ? shortText(data.target.symbol, 40) : shortPath(data.target.path, 48)) : "";
    case "code_diagnostics":
      return joinParts([data.path ? shortPath(data.path, 48) : "workspace", readStr(data.severity)]);
    case "code_rename":
      return joinParts([data.target && (data.target.symbol ? shortText(data.target.symbol, 32) : shortPath(data.target.path, 32)), data.newName ? `→ ${shortText(data.newName, 28)}` : ""]);
    case "code_replace":
      return joinParts([data.target && (data.target.symbol ? shortText(data.target.symbol, 32) : shortPath(data.target.path, 32)), data.endLine != null ? `endLine ${data.endLine}` : ""]);
    case "code_replace_batch":
      return Array.isArray(data.edits) ? countLabel(data.edits.length, "edit") : "";
    case "code_actions":
      return joinParts([shortPath(data.path, 40), data.apply ? `apply: ${shortText(data.apply, 36)}` : `line ${readNum(data.line) ?? "?"}`]);
    case "code_format":
      return shortPath(data.path, 56);
    case "code_inlay_hints":
      return joinParts([shortPath(data.path, 48), data.range ? `lines ${data.range.startLine}-${data.range.endLine}` : ""]);
    case "map_project_set":
      return joinParts([shortPath(data.path, 40), readStr(data.state).replace("_", " ")]);
    case "map_overview":
      if (readStr(data.project)) return shortText(data.project, 48);
      return data.limit != null ? `top ${readNum(data.limit) ?? data.limit} per section` : "workspace architecture";
    case "map_relationships":
      return Array.isArray(data.paths) ? countLabel(data.paths.length, "file") : shortPath(data.path, 48);
    case "map_impact":
      return joinParts([
        Array.isArray(data.paths) ? countLabel(data.paths.length, "seed") : shortPath(data.path, 40),
        readStr(data.direction) || "dependents",
        data.depth != null ? `depth ${readNum(data.depth) ?? data.depth}` : "",
      ]);
    case "map_path":
      return [shortPath(data.from, 32), shortPath(data.to, 32)].filter(Boolean).join(" → ");
    case "map_find":
      return joinParts([
        shortPath(data.area, 32),
        shortText(data.glob || data.contains || "", 32),
        readStr(data.sortBy) ? `by ${readStr(data.sortBy)}` : "",
      ]);
    case "ticket_file":
      return joinParts([shortText(data.title, 56), readStr(data.priority), readStr(data.status)]);
    case "ticket_update":
      return joinParts([readStr(data.ticketId), readStr(data.status), readStr(data.priority), data.planId ? `plan ${readStr(data.planId)}` : ""]);
    case "ticket_get":
    case "ticket_promote":
      return readStr(data.ticketId);
    case "ticket_comment":
      return joinParts([readStr(data.ticketId), shortText(data.body, 50)]);
    case "ticket_list":
      return joinParts([shortText(data.query, 40), readStr(data.status), readStr(data.priority), readStr(data.assignee), shortPath(data.area || data.file, 32)]);
    case "ticket_next":
    case "ticket_sweep":
      return shortPath(data.area, 40);
    case "test_run":
      return joinParts([shortPath(data.cwd || data.root, 36), shortText(data.filter, 60)]);
    case "test_detect":
      return shortPath(data.root, 40);
    case "worktree_op":
      return joinParts([readStr(data.op), readStr(data.taskId), shortPath(data.path, 40)]);
    case "subagent_spawn":
      return joinParts([shortText(data.label, 28), shortText(data.task, 90)]);
    case "subagent_followup":
      return joinParts([readStr(data.subRequestId), shortText(data.message, 90)]);
    case "browser_navigate":
      return hostLabel(data.url);
    case "browser_click":
    case "browser_type":
    case "browser_get_text":
      return shortText(data.selector, 60);
    case "browser_screenshot":
      return data.fullPage ? "full page" : "viewport";
    case "browser_evaluate":
      return shortText(data.script, 70);
    case "browser_run_script":
      return Array.isArray(data.steps) ? `${countLabel(data.steps.length, "step")}: ${data.steps.map((s: { action?: string }) => s?.action).filter(Boolean).join(" → ")}` : "";
    case "sequence_discover":
      return joinParts([readStr(data.target?.adapter), hostLabel(data.target?.entrypoint)]);
    case "sequence_execute":
      return joinParts([shortText(data.title, 54), Array.isArray(data.steps) ? countLabel(data.steps.length, "step") : ""]);
    case "sequence_inspect":
      return joinParts([readStr(data.run_id), shortText(data.seek?.query || data.seek?.step_id || data.seek?.event_id, 54)]);
    case "sequence_compare":
      return joinParts([readStr(data.left_run_id), readStr(data.right_run_id)]);
    case "sequence_resume":
      return joinParts([readStr(data.run_id), readStr(data.from_checkpoint_id)]);
    case "sequence_search":
      return shortText(data.query, 70);
    case "mcp_list_tools":
      return shortText(data.server?.url || "", 70);
    case "mcp_call_tool":
      return joinParts([shortText(data.server?.url || "", 48), readStr(data.toolName)]);
    case "mcp_list_resources":
      return readStr(data.serverId);
    case "mcp_read_resource":
      return shortText(data.uri, 70);
    case "tool_output_page":
      return joinParts([shortText(data.toolCallId, 24), data.offset != null ? `offset ${data.offset}` : ""]);
    case "tool_output_search":
      return joinParts([shortText(data.toolCallId, 24), shortText(data.pattern, 48)]);
    case "context":
      return joinParts([readStr(data.action), Array.isArray(data.ids) ? countLabel(data.ids.length, "result") : shortText(data.through, 24)]);
    default:
      return joinParts([shortPath(data.path || "", 48), hostLabel(data.url || ""), shortText(data.query || data.jql || data.pattern || data.selector || data.key || data.op || "", 70)]);
  }
}

/** Which "flavor" of work a live tool call is, so the UI can lean warmer/louder
 *  when the agent is *changing* your files versus merely reading them. Mirrors
 *  the icon-category buckets but collapses to the three tones the live surfaces
 *  actually distinguish. */
export type ToolActivityKind = "mutate" | "run" | "read";

export function toolActivityKind(toolName: string): ToolActivityKind {
  switch (toolName) {
    case "file_write": case "file_edit": case "file_edit_batch": case "code_insert": case "code_replace": case "code_replace_batch":
    case "file_delete": case "file_mkdir": case "code_rename": case "code_actions":
    case "code_format": case "json_edit": case "file_move": case "file_copy":
      return "mutate";
    case "shell_run": case "process_start": case "process_send_input":
    case "test_run": case "test_detect": case "git_op": case "worktree_op":
    case "sequence_execute": case "sequence_resume":
      return "run";
    default:
      return "read";
  }
}

/** A short, present-tense "what the agent is doing right now" phrase, split into
 *  a verb and a target so the caller can weight them typographically. Purely for
 *  the live-activity surfaces (chat "now" line, map chip) — distinct from the
 *  past-tense result labels in toolResultPresentation. */
export function toolIntentPhrase(toolName: string, input: any): { verb: string; target: string } {
  const data = input && typeof input === "object" ? input : {};
  const typedMcp = /^mcp__.+?__(.+)$/.exec(toolName);
  if (typedMcp) return { verb: "Calling", target: typedMcp[1]! };
  const base = (value: unknown): string => {
    const normalized = shortPath(value, 200);
    if (!normalized) return "";
    return normalized.split("/").pop() || normalized;
  };
  const command = (): string => shortText(
    joinParts([readStr(data.command), Array.isArray(data.args) ? data.args.slice(0, 8).join(" ") : ""]).replace(/ · /g, " "),
    60,
  );
  const symbol = (): string => (data.target?.symbol ? shortText(data.target.symbol, 40) : base(data.target?.path));
  const files = (): string => (Array.isArray(data.paths) ? (data.paths.length === 1 ? base(data.paths[0]) : countLabel(data.paths.length, "file")) : base(data.path));
  if (toolName.startsWith("browser_")) return { verb: "Browsing", target: hostLabel(data.url) };
  if (toolName.startsWith("sequence_")) {
    return {
      verb: toolName === "sequence_execute" ? "Executing" : toolName === "sequence_compare" ? "Comparing" : "Inspecting",
      target: shortText(data.title || data.run_id || data.query || data.target?.entrypoint || "", 44),
    };
  }
  if (isServiceToolName(toolName)) return { verb: humanizeWord(toolName.split("_")[0] ?? "service"), target: shortText(data.query || data.title || data.key || "", 40) };
  switch (toolName) {
    case "file_read": return { verb: "Reading", target: base(data.path) };
    case "file_write": return { verb: "Writing", target: base(data.path) };
    case "file_edit": case "code_insert": case "json_edit": return { verb: "Editing", target: base(data.path) };
    case "file_edit_batch": return { verb: "Editing", target: Array.isArray(data.edits) ? countLabel(data.edits.length, "file") : "files" };
    case "file_delete": return { verb: "Deleting", target: base(data.path) };
    case "file_move": return { verb: "Moving", target: base(data.source) };
    case "file_copy": return { verb: "Copying", target: base(data.source) };
    case "file_mkdir": return { verb: "Creating", target: base(data.path) };
    case "file_list": return { verb: "Listing", target: /^\.?\/?$/.test(readStr(data.path)) ? "the project root" : base(data.path) };
    case "file_glob": case "file_search": return { verb: "Searching", target: shortText(data.pattern, 40) };
    case "shell_run": return { verb: "Running", target: command() };
    case "process_start": return { verb: "Starting", target: command() };
    case "process_read_output": case "process_status": case "process_stop": return { verb: "Process", target: readStr(data.handleId) };
    case "git_op": return { verb: "Git", target: joinParts([readStr(data.op), readStr(data.branch || data.name)]) };
    case "worktree_op": return { verb: "Worktree", target: readStr(data.op) };
    case "code_navigate": return { verb: data.kind === "references" ? "Finding uses of" : "Looking up", target: symbol() };
    case "code_hierarchy": return { verb: "Tracing", target: joinParts([data.kind ? `${data.kind} of` : "", symbol()]).replace(" · ", " ") };
    case "code_symbols": return { verb: "Scanning", target: data.query ? shortText(data.query, 32) : base(data.path) };
    case "code_hover": return { verb: "Inspecting", target: data.target?.symbol ? shortText(data.target.symbol, 32) : base(data.target?.path) };
    case "code_rename": return { verb: "Renaming", target: data.newName ? `→ ${shortText(data.newName, 28)}` : base(data.target?.path) };
    case "code_replace": return { verb: "Replacing", target: data.target?.symbol ? shortText(data.target.symbol, 32) : base(data.target?.path) };
    case "code_replace_batch": return { verb: "Replacing", target: Array.isArray(data.edits) ? countLabel(data.edits.length, "symbol") : "symbols" };
    case "code_actions": return { verb: "Applying", target: base(data.path) };
    case "code_format": return { verb: "Formatting", target: base(data.path) };
    case "code_inlay_hints": return { verb: "Inspecting", target: base(data.path) };
    case "code_diagnostics": return { verb: "Checking", target: data.path ? base(data.path) : "workspace" };
    case "map_overview": return { verb: "Mapping", target: readStr(data.project) ? shortText(data.project, 40) : "workspace architecture" };
    case "map_project_set": return { verb: "Marking", target: base(data.path) };
    case "map_relationships": return { verb: "Checking connections of", target: files() };
    case "map_impact": return { verb: "Tracing the impact of", target: files() };
    case "map_path": return { verb: "Tracing", target: [base(data.from), base(data.to)].filter(Boolean).join(" → ") };
    case "map_find": return { verb: "Searching map", target: shortText(data.area || data.glob || data.contains || "workspace", 40) };
    case "ticket_file": return { verb: "Filing ticket", target: shortText(data.title, 40) };
    case "ticket_update": return { verb: "Updating ticket", target: joinParts([readStr(data.ticketId), readStr(data.status)]) };
    case "ticket_get": return { verb: "Reading ticket", target: readStr(data.ticketId) };
    case "ticket_comment": return { verb: "Commenting on", target: readStr(data.ticketId) };
    case "ticket_list": return { verb: "Searching queue", target: shortText(data.query || data.area || data.status || "", 40) };
    case "ticket_next": return { verb: "Ranking queue", target: shortText(data.area, 32) };
    case "ticket_promote": return { verb: "Promoting ticket", target: readStr(data.ticketId) };
    case "ticket_sweep": return { verb: "Sweeping", target: shortText(data.area || "workspace", 32) };
    case "report_problems": return { verb: "Reporting", target: Array.isArray(data.problems) ? countLabel(data.problems.length, "problem") : "" };
    case "workspace_refresh": return { verb: "Refreshing", target: "workspace" };
    case "test_run": return { verb: "Running tests", target: shortText(data.filter, 32) };
    case "test_detect": return { verb: "Finding", target: "the test framework" };
    case "subagent_spawn": return { verb: "Delegating", target: shortText(data.label || data.task, 40) };
    case "subagent_followup": return { verb: "Following up", target: shortText(data.message, 40) };
    case "diagram_check": return { verb: "Checking diagram", target: readStr(data.name) };
    case "diagram_read": return { verb: "Reading diagram", target: readStr(data.name) };
    case "diagram_save": return { verb: "Saving diagram", target: readStr(data.name) };
    case "diagram_edit": return { verb: "Editing diagram", target: readStr(data.name) };
    case "ui_preview_render": return { verb: "Looking at", target: readStr(data.library) || ({ audio: "a sound", model: "a model", deck: "the slides", video: "a recording", image: "a picture", chart: "a chart", diagram: "a diagram" }[readStr(data.type)] ?? "a preview") };
    case "ui_show": return { verb: "Showing", target: readStr(data.title) || readStr(data.library) || "a preview" };
    case "fresh_look": return { verb: "Asking for a fresh look at", target: shortText(data.target, 40) };
    case "video_clip": return { verb: "Cutting", target: base(data.path) };
    case "ui_preview_export": return { verb: "Saving", target: base(data.path) };
    case "library_find": return { verb: "Searching library", target: shortText(data.query || data.kind || "", 40) };
    case "library_save": return { verb: "Keeping", target: readStr(data.title) || readStr(data.name) };
    case "memory_append": return { verb: "Remembering", target: shortText(data.note, 40) };
    case "memory_search": case "memory_read": return { verb: "Recalling", target: shortText(data.query, 40) };
    case "mcp_call_tool": return { verb: "Calling", target: readStr(data.toolName) };
    case "database_list": return { verb: "Listing", target: "your databases" };
    case "database_schema": return { verb: "Looking up", target: readStr(data.table) ? shortText(data.table, 48) : `tables${readStr(data.connection) ? ` in ${data.connection}` : ""}` };
    case "database_query": return { verb: "Querying", target: shortText(readStr(data.connection) || "your database", 40) };
    case "mcp_list_tools": return { verb: "Listing", target: hostLabel(data.server?.url) };
    case "mcp_list_resources": return { verb: "Listing resources", target: readStr(data.serverId) };
    case "mcp_read_resource": return { verb: "Reading", target: shortText(data.uri, 40) };
    case "background_jobs": return { verb: ({ wait: "Waiting for", look: "Looking at", stop: "Stopping" }[readStr(data.op)] ?? "Listing"), target: Array.isArray(data.jobs) && data.jobs.length === 1 ? "a background call" : "background calls" };
    case "tool_output_page": return { verb: "Continuing", target: "output" };
    case "tool_output_search": return { verb: "Searching", target: shortText(data.pattern, 32) };
    case "context": return { verb: data.action === "set_aside" ? "Setting aside" : data.action === "carry_forward" ? "Noting" : "Reviewing", target: "context" };
    case "tool_search": return { verb: "Loading tools", target: shortText(Array.isArray(data.names) ? data.names.join(", ") : data.query, 40) };
    case "question_card": return { verb: "Asking", target: "" };
    default: {
      const preview = toolInputPreview(toolName, data);
      return { verb: toolDisplayName(toolName), target: preview };
    }
  }
}

export function formatDetailValue(value: any, emptyLabel = "No data"): { text: string; empty: boolean } {
  if (value == null || value === "") return { text: emptyLabel, empty: true };
  let text = "";
  if (typeof value === "string") {
    text = value;
  } else {
    try { text = JSON.stringify(value, null, 2); } catch { text = String(value); }
  }
  if (text.length > 12000) text = `${text.slice(0, 11980)}\n… [truncated]`;
  return { text, empty: false };
}
