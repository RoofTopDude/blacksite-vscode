/* What each tool does, one handler per operation or family.
 *
 * `toolHandlerFor` finds the handler for a call; agent-session.ts does everything common to all of
 * them (validation, hooks, limits, the transcript). A handler returns the result the model reads, or
 * is a generator when it has to ask or report on the way. */
import { freshLook } from "./fresh-look.js";
import { isGateDeferred } from "../gate-deferral.js";
import { commandApprovalScope, type ApprovalScope } from "../approval-scope.js";
import { validateBrowserActionUrls } from "../chromium-runner.js";
import type { ProblemInput } from "../diagnostics-publisher.js";
import type { JsonOperation } from "../json-pointer.js";
import { buildDesignDigest, DEFAULT_DIGEST_LIMITS } from "../preview-design-digest.js";
import { describePreviewProblems } from "../question-previews.js";
import { answerForAgent, describeAnswer, readQuestions, toAnswer, validateQuestions } from "../shared/questions.js";
import { isMutatingServiceTool } from "../tools/definitions.js";
import type { ConfirmationRequired } from "@blacksite/local-runtime";
import type { AgentEvent, AgentSessionOptions } from "./contracts.js";
import { followUpLane, spawnLane } from "./lanes.js";
import { videoClip } from "./video-handlers.js";
import { drawWhatWasSet, exportUiPreview, keepVisualChoices, libraryFind, librarySave, renderUiPreview, showUi } from "./preview-handlers.js";
import type { GateOutcome, Payload, ToolCall, ToolHandler, ToolHost } from "./tool-host.js";
import { isConfirmationRequired, runtimeResultOrError } from "./tool-results.js";

/** The grant an "Allow All" on an editor diff records, and the one editor/LSP edits consult. */
export const EDIT_WRITE_SCOPE: ApprovalScope = { category: "edit", tier: "write" };

/** Runtime calls that can run long enough for their output to be worth showing as it arrives. */
const LIVE_OUTPUT_TYPES: ReadonlySet<string> = new Set(["system.shell", "test.run", "workspace.git", "mcp.call_tool"]);

const fail = (error: string): Payload => ({ ok: false, error });
const text = (value: unknown): string => String(value ?? "");
const rows = (value: unknown): Payload[] => (Array.isArray(value) ? (value as Payload[]) : []);
/** The operation within a family: "tickets.update" → "update". */
const operation = (call: ToolCall): string => call.runtimeType.slice(call.runtimeType.indexOf(".") + 1);

// ── Families that only pass the call on ─────────────────────────────────────────────────────

/** Hands the whole family to its provider, or says why there is none. */
function provided<K extends keyof AgentSessionOptions>(
  key: K,
  missing: string,
  run: (provider: NonNullable<AgentSessionOptions[K]>, call: ToolCall, host: ToolHost) => unknown,
): ToolHandler {
  return (host, call) => {
    const provider = host.opts[key];
    return provider ? run(provider, call, host) : fail(missing);
  };
}

const planning = provided("planningProvider", "Planning is not available in this context.",
  (provider, call, host) => provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId, requestId: undefined }));
const tickets = provided("ticketProvider", "Tickets are not available in this context.",
  (provider, call, host) => provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId, signal: host.signal }));
const workGraph = provided("workGraphProvider", "The work graph is off. Turn on blacksite.orchestration.workGraph to use it.",
  (provider, call) => provider.dispatch(text(call.payload["op"]), call.payload));
const graph = provided("graphProvider", "The Codebase Map is not available in this context.",
  (provider, call, host) => provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId }));
const data = provided("dataProvider", "The local database is not available in this context.",
  (provider, call, host) => provider.dispatch(operation(call), call.payload, { signal: host.signal }));
/** Reads from a database the user shared. Where the user wants to be asked, once in each chat. */
async function* database(host: ToolHost, call: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const provider = host.opts.databaseProvider;
  if (!provider) return fail("The user's databases are not available in this context.");
  const op = operation(call);
  const title = host.chatTitle();
  const about = { chat: host.sessionId, toolCallId: call.tc.id, ...(title ? { title } : {}), ...(host.signal ? { signal: host.signal } : {}) };
  const asks = provider.asks(op, call.payload, host.sessionId);
  if (asks) {
    const outcome = yield* host.approve(
      call.tc, { category: "database", tier: "read", family: asks.connection }, asks.description, undefined, call.payload, undefined, { only: "Allow in this chat" },
    );
    if (!outcome.granted) {
      if (!outcome.deferredMessage && !outcome.deniedByPolicy) provider.refused(asks.connection, call.payload, about);
      return refusal(outcome,
        "Reading this database needs the user's approval, but this run has no interactive approver, so it was denied.",
        "The user said no to reading this database. Carry on without it, or ask them what they would prefer.");
    }
    provider.allowed(asks.connection, host.sessionId);
  }
  return provider.dispatch(op, call.payload, about);
}

const reference = provided("referenceProvider", "Reference files are not available in this context.",
  (provider, call, host) => provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId, signal: host.signal }));
const loops = provided("loopProvider", "Ticket Loops are not available in this workspace.",
  (provider, call, host) => provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId }));
const documents = provided("transcriptDocumentProvider", "Transcript documents are not available in this workspace.",
  (provider, call, host) => provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId }));
const diagrams = provided("diagramProvider", "Diagram tools are not available in this workspace.",
  (provider, call) => provider.dispatch(operation(call), call.payload));
const problems = provided("diagnosticsProvider", "The Problems panel is not available in this context.",
  (provider, call) => provider.report(rows(call.payload["problems"]) as unknown as ProblemInput[], call.payload["clear"] === true));

const skills = provided("skillProvider", "Skills are not available in this context.", async (provider, call, host) => {
  // The body never reaches the model as a tool result: it moves to the durable tail block, and is
  // taken out here so the two can't diverge or double up. See _loadedSkills for why the tail.
  const { loadedBody, ...visible } = await provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId, loaded: host.loadedSkills() });
  if (loadedBody?.name && loadedBody.markdown) host.keepSkill(loadedBody.name, loadedBody.markdown);
  return visible;
});

// ── Editing ─────────────────────────────────────────────────────────────────────────────────

const NO_EDITOR = "File editing is not available in this context.";

const editOptions = (host: ToolHost, call: ToolCall) => ({ autoApprove: host.editsAllowed(), beforeApply: host.journalBeforeApply(call.tc) });

/** "Allow all" answered on an edit's diff covers the turn's later edits, and is not the model's business. */
function settleEdit(host: ToolHost, result: object): object {
  const { autoApproveAll, ...visible } = result as { ok?: unknown; autoApproveAll?: boolean };
  if (visible.ok && autoApproveAll) host.allowEdits();
  return visible;
}

const edit = (row: Payload) => ({
  path: text(row["path"]),
  oldString: text(row["oldString"]),
  newString: text(row["newString"]),
  replaceAll: row["replaceAll"] === true,
  expectedReplacements: typeof row["expectedReplacements"] === "number" ? row["expectedReplacements"] : undefined,
});
const rationaleOf = (payload: Payload) => (typeof payload["rationale"] === "string" ? payload["rationale"] : undefined);

const applyEdit = provided("editProvider", NO_EDITOR, async (provider, call, host) =>
  settleEdit(host, await provider.applyEdit({ ...edit(call.payload), rationale: rationaleOf(call.payload) }, editOptions(host, call))));

const applyEditBatch = provided("editProvider", NO_EDITOR, async (provider, call, host) =>
  settleEdit(host, await provider.applyBatchEdits({ edits: rows(call.payload["edits"]).map(edit), rationale: rationaleOf(call.payload) }, editOptions(host, call))));

const jsonEdit = provided("editProvider", NO_EDITOR, async (provider, call, host) => {
  // `value` is any JSON type and is passed as it came; applyJsonEdit checks each operation itself.
  const operations = rows(call.payload["operations"]).map((row) => ({ op: row["op"], pointer: row["pointer"], value: row["value"] }));
  return settleEdit(host, await provider.applyJsonEdit(
    { path: text(call.payload["path"]), operations: operations as JsonOperation[], rationale: rationaleOf(call.payload) },
    editOptions(host, call),
  ));
});

const movePath: ToolHandler = (host, call) => {
  const provider = host.opts.editProvider;
  if (!provider?.movePath) return fail("File moving is not available in this context.");
  return provider.movePath(
    { source: text(call.payload["source"]), destination: text(call.payload["destination"]), overwrite: call.payload["overwrite"] === true },
    editOptions(host, call),
  );
};

const codeIntelligence = provided("lspProvider", "Code intelligence is not available in this context.", async (provider, call, host) =>
  settleEdit(host, await provider.dispatch(operation(call), call.payload, { ...editOptions(host, call), signal: host.signal })));

// ── Questions and previews ──────────────────────────────────────────────────────────────────

async function* questionCard(host: ToolHost, { tc, payload }: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const ask = host.opts.questionCardProvider;
  if (!ask) return fail("No question card handler is available in this context.");
  // Copies of what the agent sent: the previews are built in place below, and the turn's transcript
  // shares the original input by reference, so building on it put a multi-MB bundle into the next
  // request's history.
  const questions = readQuestions(payload);
  const invalid = validateQuestions(questions);
  if (invalid) return fail(`The question was not shown. ${invalid}`);
  const { problems, reject, pictures } = await host.prepareQuestionPreviews(questions);
  if (host.signal?.aborted) return fail("Cancelled.");
  if (problems.length && reject) {
    return fail(`The question was not shown, because ${problems.length === 1 ? "a preview does" : `${problems.length} previews do`} not work:\n`
      + `${describePreviewProblems(problems)}\nFix ${problems.length === 1 ? "it" : "them"} and ask again, or ask without. The rest of the question is fine as it is.`);
  }

  yield host.setPendingGate({ kind: "question", toolCallId: tc.id, questions });
  host.saveCheckpoint();
  yield { type: "question_card_pending", toolCallId: tc.id, questions };
  host.opts.planningProvider?.noteQuestions?.(questions.map(({ question }) => ({ question })));
  try {
    const reply = await ask(tc.id, questions);
    const given = Array.isArray(reply) ? { answers: reply } : reply;
    const answers = questions.map((_, index) => toAnswer(given.answers[index]));
    yield {
      type: "question_card_result", toolCallId: tc.id, answers,
      described: questions.map((question, index) => describeAnswer(question, answers[index]!)),
    };
    host.opts.planningProvider?.noteQuestions?.(questions.map((question, index) => ({ question: question.question, answer: describeAnswer(question, answers[index]!) })));
    // From what the agent wrote: the built copies hold finished bundles, not the source to keep.
    const kept = keepVisualChoices(host, readQuestions(payload), answers, pictures);
    const framed = answers.some((answer) => answer.directions) ? await drawWhatWasSet(host, readQuestions(payload), answers) : {};
    const unseen = [...problems, ...(("previewProblems" in given && given.previewProblems) || [])];
    return {
      ok: true,
      answers: questions.map((question, index) => ({ ...answerForAgent(question, answers[index]!), ...(kept[index]?.length ? { keptInLibrary: kept[index] } : {}) })),
      ...(unseen.length ? { previewsNotShown: unseen } : {}),
      ...framed,
    };
  } catch (error) {
    if (isGateDeferred(error)) return { ok: false, deferred: true, error: error.message };
    return fail(host.signal?.aborted ? "Cancelled." : "Question was cancelled.");
  } finally {
    yield host.setPendingGate(undefined);
    host.saveCheckpoint();
  }
}

const designTokens: ToolHandler = (host, { payload }) => {
  const { css, origin } = host.projectCss();
  if (!css) {
    return {
      ok: true,
      origin: "none",
      note: "No project stylesheet was found, so previews carry only the bridged editor theme. "
        + "Style with the --bs-* variables and expect lower fidelity, or point "
        + "`blacksite.preview.projectStylesheet` at the project's compiled CSS.",
    };
  }
  const filter = text(payload["filter"]).trim().toLowerCase();
  const limit = Math.max(1, Math.min(Number(payload["limit"]) || DEFAULT_DIGEST_LIMITS.maxComponents, 1500));
  const digest = buildDesignDigest(css, origin, {
    ...DEFAULT_DIGEST_LIMITS,
    maxComponents: limit,
    // A filtered lookup is a targeted "does this exist" question, so the per-group cap that keeps
    // the unfiltered listing readable would only hide the answer.
    maxPerGroup: filter ? limit : DEFAULT_DIGEST_LIMITS.maxPerGroup,
  });
  if (!filter) return { ok: true, ...digest };
  return {
    ok: true,
    origin: digest.origin,
    filter,
    tokens: digest.tokens
      .map((group) => ({ ...group, tokens: group.tokens.filter((token) => token.name.toLowerCase().includes(filter)) }))
      .filter((group) => group.tokens.length > 0),
    components: digest.components
      .map((group) => ({ ...group, classes: group.classes.filter((name) => name.toLowerCase().includes(filter)) }))
      .filter((group) => group.classes.length > 0),
    fontStacks: digest.fontStacks,
    totals: digest.totals,
  };
};

// ── Browser and web research ────────────────────────────────────────────────────────────────

const research: ToolHandler = (host, call) => {
  const provider = host.opts.researchProvider;
  if (!provider) return runtime(host, call);
  return provider.dispatch(operation(call), call.payload, host.signal, { toolCallId: call.tc.id, toolName: call.tc.name }, host.researchContext());
};

const browser: ToolHandler = (host, call) => {
  const runner = host.opts.browserRunner;
  if (!runner) return runtime(host, call);
  return (async () => {
    const action = operation(call);
    const urls = validateBrowserActionUrls(action, call.payload);
    const result = !urls.ok
      ? { ...urls, code: "invalid_url" }
      : runner.managedApprovals === true
        ? await runner.dispatch(action, call.payload, host.signal)
        : { ok: false, code: "capability_unavailable", error: "This runner does not support shared browser authorization. Use the managed Chromium runner or web_read." };
    host.noteBrowserResult(result);
    return result;
  })();
};

// ── Gated operations ────────────────────────────────────────────────────────────────────────

/** What the agent is told when an operation was not allowed. */
function refusal(outcome: GateOutcome, byPolicy: string, byUser: string): Payload {
  if (outcome.deferredMessage) return { ok: false, deferred: true, error: outcome.deferredMessage };
  return fail(outcome.deniedByPolicy ? byPolicy : byUser);
}

async function* sequence(host: ToolHost, call: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const provider = host.opts.sequenceProvider;
  if (!provider) return fail("Execution Runs are not available in this workspace.");
  const run = (confirmed: boolean) => provider.dispatch(operation(call), call.payload, { sessionId: host.sessionId, signal: host.signal, confirmed });
  // Never pre-confirmed: whether an earlier "Allow All" covers this depends on the tier the sequence
  // reports, which is only known once it asks.
  const first = await run(false);
  if (!isConfirmationRequired(first)) return first;
  const { tier, description, unrecognizedCommand } = first as { tier: string; description: string; unrecognizedCommand?: boolean };
  const outcome = yield* host.approve(call.tc, { category: "sequence", tier }, description, unrecognizedCommand, call.payload);
  if (outcome.granted) return run(true);
  const denial = outcome.deferredMessage ?? (outcome.deniedByPolicy
    ? `This ${tier} operation requires approval, but this run has no interactive approver to grant it — it was automatically denied.`
    : "User denied the operation.");
  provider.rejectPendingApproval?.(call.payload, { sessionId: host.sessionId }, denial);
  return { ok: false, error: denial, runId: first["runId"] };
}

async function* service(host: ToolHost, call: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  // Credentials come from SecretStorage here, so they are never part of what the model sent.
  const enriched = await host.withServiceCredentials(call.runtimeType, call.payload);
  if (enriched["_serviceError"]) return { ok: false, error: enriched["_serviceError"] };
  if (isMutatingServiceTool(call.tc.name)) {
    const destination = String(enriched["host"] ?? enriched["instanceUrl"] ?? "the configured service");
    const outcome = yield* host.approve(
      call.tc, { category: "service", tier: "network" }, `${call.tc.name.replace(/_/g, " ")} on ${destination}`, undefined, call.payload,
    );
    if (!outcome.granted) {
      return refusal(outcome,
        "This external mutation requires approval, but this run has no interactive approver, so it was denied.",
        "User denied the external service mutation.");
    }
  }
  return runtimeResultOrError(await host.opts.runtime.handleMessage({ type: call.runtimeType, payload: enriched }, host.signal), call.tc.name, host.advertisedToolNames);
}

/** Everything the local runtime does: files, commands, tests, git, MCP. It decides what needs asking. */
async function* runtime(host: ToolHost, call: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const { tc, runtimeType, payload, mcpDestructive, batch } = call;
  const onToolOutput = host.opts.onToolOutput;
  const outputHooks = (onToolOutput || host.keepOutput) && LIVE_OUTPUT_TYPES.has(runtimeType)
    ? {
        onOutput: (stream: "stdout" | "stderr", chunk: string) => {
          host.keepOutput?.(chunk);
          onToolOutput?.({ toolCallId: tc.id, toolName: tc.name, stream, text: chunk });
        },
      }
    : undefined;
  const run = async (body: Payload) =>
    runtimeResultOrError(await host.opts.runtime.handleMessage({ type: runtimeType, payload: body }, host.signal, outputHooks), tc.name, host.advertisedToolNames);

  const first = await run(payload);
  if (!isConfirmationRequired(first)) return first;
  const confirmation = first as unknown as ConfirmationRequired;
  // A tool its server marks destructive is gated as a destructive operation: the prompt says so, and
  // auto mode always leaves it to the user.
  const tier = mcpDestructive ? "destructive" : confirmation.tier;
  const description = mcpDestructive ? `${confirmation.description}. The server marks this tool as destructive.` : confirmation.description;
  // A verdict on the batch counts only when it was given about these same words.
  const verdicts = runtimeType.startsWith("mcp.") && batch.descriptions.get(tc.id) !== description ? undefined : batch.verdicts;
  const outcome = yield* host.approve(
    tc,
    commandApprovalScope(tc.name, runtimeType, tier, payload, confirmation.unrecognizedCommand, confirmation),
    description,
    confirmation.unrecognizedCommand,
    payload,
    verdicts,
    {
      ...(confirmation.level === "irreversible" ? { irreversible: true } : {}),
      ...(confirmation.family ? { similar: confirmation.family.label } : {}),
      ...(confirmation.rule ? { rule: confirmation.rule } : {}),
    },
  );
  if (outcome.granted) return run({ ...payload, confirmed: true });
  return refusal(outcome,
    `This ${tier} operation requires approval, but this run has no interactive approver to grant it — it was automatically denied. Continue without it, or take a read-only / non-${tier} approach.`,
    "User denied the operation.");
}

// ── Finding the handler ─────────────────────────────────────────────────────────────────────

const OPERATIONS: Readonly<Record<string, ToolHandler>> = {
  "ui.question_card": questionCard,
  "ui.design_tokens": designTokens,
  "ui.preview_render": renderUiPreview,
  "ui.preview_export": exportUiPreview,
  "ui.show": showUi,
  "video.clip": videoClip,
  "ui.fresh_look": freshLook,
  "library.find": libraryFind,
  "library.save": librarySave,
  "editor.apply_edit": applyEdit,
  "editor.apply_edit_batch": applyEditBatch,
  "editor.rename_path": movePath,
  "editor.json_edit": jsonEdit,
  "editor.report_problems": problems,
  "tools.search": (host, { tc, payload }) => host.searchTools(tc.id, payload),
  "memory.semantic_search": (host, { payload }) => host.searchMemory(payload),
  "transcript.read": (host, { payload }) => host.readTranscript(payload),
  "session.workspace_refresh": (host) => host.refreshWorkspace(),
  "session.tool_output_page": (host, { payload }) => { host.noteRecovery(payload); return host.toolOutput.page(payload); },
  "session.tool_output_search": (host, { payload }) => { host.noteRecovery(payload); return host.toolOutput.search(payload); },
  "session.context": (host, { payload }) => host.contextTool(payload),
  "session.background": (host, { payload }) => host.backgroundTool(payload),
  "subagent.spawn": spawnLane,
  "subagent.followup": followUpLane,
};

const FAMILIES: Readonly<Record<string, ToolHandler>> = {
  lsp: codeIntelligence,
  memory: (host, call) => host.memory(operation(call), call.payload),
  diagram: diagrams,
  planning,
  tickets,
  work: workGraph,
  graph,
  data,
  database,
  skill: skills,
  reference,
  loop: loops,
  sequence,
  research,
  browser,
  service,
};

/** An operation's own handler, then its family's, then the local runtime. */
export function toolHandlerFor(runtimeType: string): ToolHandler {
  if (Object.hasOwn(OPERATIONS, runtimeType)) return OPERATIONS[runtimeType]!;
  if (runtimeType.startsWith("transcript.document")) return documents;
  const dot = runtimeType.indexOf(".");
  const family = dot > 0 ? runtimeType.slice(0, dot) : "";
  return Object.hasOwn(FAMILIES, family) ? FAMILIES[family]! : runtime;
}

export function isEventStream(value: unknown): value is AsyncGenerator<AgentEvent, unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}
