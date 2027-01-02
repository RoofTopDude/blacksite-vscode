import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { createHash } from "crypto";
import { LocalRuntime, closeMcpConnections, setMcpElicitationHandler, setMcpLogger } from "@blacksite/local-runtime";
import { manageSavedApprovals } from "./approval-manager.js";
import { readCommandPolicy } from "./command-policy.js";
import { ChatProvider } from "./chat-provider.js";
import { ChromiumRunner } from "./chromium-runner.js";
import { SecretStore } from "./secret-store.js";
import { SessionStore } from "./session-store.js";
import { MemoryStore } from "./memory-store.js";
import { ReferenceStore } from "./reference-store.js";
import { loadCheckpoint, hasCheckpoint } from "./checkpoint.js";
import { registerFileWatcher, getSelectionContext, getFileContext, getDiagnosticContext, invalidateWorkspaceContextCache } from "./workspace-context.js";
import { BlacksiteCodeActionProvider } from "./code-actions.js";
import { DiagnosticsPublisher } from "./diagnostics-publisher.js";
import { startDiagnosticPublishTracker } from "./post-edit-diagnostics.js";
import { McpPanel } from "./mcp-panel.js";
import { addMcpServersFromClipboard, attachMcpResource, importMcpServers, useMcpPrompt } from "./mcp-commands.js";
import { askMcpQuestion } from "./mcp-elicitation.js";
import { HooksPanel } from "./hooks-panel.js";
import { McpRegistry } from "./mcp-registry.js";
import { BaseContextStore } from "./base-context-store.js";
import { PlanningStore } from "./planning-store.js";
import { TicketStore, isOpenStatus, ticketHeatWeights } from "./ticket-store.js";
import { TicketProvider } from "./ticket-provider.js";
import { SurfaceHost, unavailableSurface } from "./surface-host.js";
import { OPEN_PAGE_IN_EDITOR_COMMAND, SHOW_PAGE_IN_SIDEBAR_COMMAND } from "./workspace-ui-host.js";
import { TicketBoardPanel } from "./ticket-board-panel.js";
import { TicketSweepRunner } from "./ticket-sweep-runner.js";
import { BaseContextProvider } from "./base-context-provider.js";
import { SkillStore } from "./skills/skill-store.js";
import { SkillsProvider } from "./skills-provider.js";
import { PlanningProvider } from "./planning-provider.js";
import { LibraryProvider } from "./library/library-provider.js";
import { createDataWorkbench, DataProvider } from "./data-provider.js";
import { AgentDatabaseTools } from "./database/agent-tools.js";
import { ExternalDataProvider } from "./external-data-provider.js";
import { ExtensionUpdater } from "./update-service.js";
import { buildWorkspaceRoots, GraphIndexer, ProjectBook, HierarchySnapshot, RelationshipSnapshot, resolveToNodeId, StructuralSnapshot, toNodeId } from "@blacksite-agent/map-core";
import { defaultDeclarationsFile, fileProjectDeclarationStorage, nodeIndexerPorts } from "@blacksite-agent/map-node";
import { BLACKSITE_STATE_DIR } from "./graph/vscode-config.js";
import { onDidChangeWorkspaceRoots, vscodeFileEnumerator, vscodeFileWatcher } from "./graph/vscode-ports.js";
import { GraphProvider, readGraphConfig } from "./graph-provider.js";
import { NotesTimelineProvider } from "./notes-timeline-provider.js";
import { AgentActivityBus } from "./agent-activity-bus.js";
import { PauReceiptBus } from "./pau-receipt-bus.js";
import { PauMetricsProvider } from "./pau-metrics-provider.js";
import { GraphAnnotationStore } from "./graph-annotation-store.js";
import { LoopStore } from "./loops/loop-store.js";
import { LoopSupervisor } from "./loops/loop-supervisor.js";
import { LoopProvider } from "./loops/loop-view.js";
import { registerLoopCommands } from "./loops/loop-commands.js";
import { SubagentLoopDispatcher } from "./loops/loop-dispatcher.js";
import { registerEvalCommands } from "./eval/eval-commands.js";
import { WorkGraphService } from "./orchestration/work-graph/service.js";
import { readOrchestrationFlags } from "./orchestration/flags.js";
import { SignalJournal } from "./orchestration/signals/journal.js";
import { schedulingGraphFrom } from "./loops/scheduling-graph.js";
import { SignalService } from "./orchestration/signals/service.js";
import { createSignalPorts, signalNoteMarker } from "./orchestration/signals/ports.js";
import { TicketStoreLoopGateway } from "./loops/loop-ticket-gateway.js";
import { LoopToolService } from "./loops/loop-tool-provider.js";
import { reviewLoopApproval } from "./continuation/approval-review.js";
import { DEFAULT_STRATEGIC_POLICY } from "./continuation/strategic-verdict.js";
import { receiptStillCurrent, verifyWork } from "./orchestration/verification-service.js";
import { ExchangeHost } from "./orchestration/artifact-exchange/host.js";
import { PlanRecoveryService, describeRecovery } from "./plans/plan-recovery-service.js";
import { PlanContinuationService } from "./plans/plan-continuation-service.js";
import { PlanRunService } from "./plans/plan-run-service.js";
import { PlanRunStore } from "./plans/plan-run-store.js";
import { AttentionCenter, type NotificationLevel } from "./chat/attention.js";
import { AttentionSurfaces } from "./attention-surfaces.js";
import { configuredHooks } from "./hook-settings.js";
import { GraphAgentGateway } from "./graph-agent-gateway.js";
import { SymbolIndexer } from "./graph/symbol-indexer.js";
import { RunFootprintIndex } from "./graph/run-footprints.js";
import { ReferenceLinkIndex } from "./graph/reference-links.js";
import { ChangeLog } from "./graph/change-log.js";
import { configuredWorkspaceRoot, resolvePrimaryWorkspaceRoot } from "./workspace-paths.js";
import { RunStore } from "./runs/run-store.js";
import { VideoRetentionManager, type VideoRetentionPolicy } from "./runs/video-retention.js";
import { SequenceService } from "./sequences/sequence-service.js";
import { RunProvider } from "./run-provider.js";
import { RunTheaterPanel } from "./run-theater-panel.js";
import { RunFocusCoordinator } from "./runs/run-focus-coordinator.js";
import { DesktopPermissionError, type DesktopWindowCandidate } from "./sequences/desktop-adapter.js";
import { DesktopCaptureService } from "./sequences/desktop-capture.js";
import { SCREEN_RECORDING_SETTINGS } from "./sequences/mac-desktop-capture.js";
import { DeckViewer } from "./deck/viewer.js";
import { DiagramViewer, MermaidCodeLensProvider } from "./diagrams/diagram-viewer.js";
import { extendMarkdownItWithMermaid } from "./diagrams/markdown-preview-mermaid.js";
import { describeHooks, setHookRunLog } from "./hook-settings.js";
import { PluginRegistry } from "./plugins/plugin-registry.js";
import { installPluginFromFolder, managePlugins, pluginEntryActionHandler } from "./plugins/plugin-commands.js";

let chatProvider: ChatProvider | undefined;

export function activate(context: vscode.ExtensionContext): { extendMarkdownIt: typeof extendMarkdownItWithMermaid } {
  /* Diagrams first: the viewer's panel serializer has to be registered before VS Code restores
     a diagram tab from the last session, and nothing the setup below does should be able to
     prevent that. */
  const mermaidCodeLens = new MermaidCodeLensProvider();
  const diagramViewer = new DiagramViewer(context).register();
  context.subscriptions.push(
    diagramViewer,
    mermaidCodeLens,
    vscode.languages.registerCodeLensProvider({ language: "markdown" }, mermaidCodeLens),
  );
  /* Early, so every publish after activation is on record: a check of a file whose diagnostics
     settled before the check started reads as current instead of timing out. */
  context.subscriptions.push(startDiagnosticPublishTracker());

  const openFolders = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
  const workspaceRoot = resolvePrimaryWorkspaceRoot(
    configuredWorkspaceRoot(vscode.workspace.getConfiguration("blacksite").inspect<string>("workspaceRoot"), openFolders),
    openFolders,
    process.cwd(),
  );
  diagramViewer.setWorkspaceRoot(workspaceRoot);

  /* The Codebase Map indexes every open workspace folder (not just the
     first), so it needs the live folder list rather than the single root
     the rest of the extension uses. Recomputed on each call so it stays
     current if folders are added/removed. */
  const getGraphRoots = () => {
    const folders = vscode.workspace.workspaceFolders;
    if (folders && folders.length > 0) {
      return buildWorkspaceRoots(folders.map((f) => ({ name: f.name, path: f.uri.fsPath })));
    }
    return buildWorkspaceRoots([{ name: "workspace", path: workspaceRoot }]);
  };

  const runtime     = new LocalRuntime(workspaceRoot, readCommandPolicy(context.workspaceState), {
    searchWorkerScript: path.join(context.extensionUri.fsPath, "out", "search-worker.js"),
  });
  context.subscriptions.push({ dispose: () => runtime.dispose() });
  // Keep the runtime's command-permission policy in sync with user settings.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("blacksite.permissions")) runtime.setPolicy(readCommandPolicy(context.workspaceState));
    }),
  );
  const secrets     = new SecretStore(context.secrets);
  const sessionStore = new SessionStore(context);
  const memory      = new MemoryStore(workspaceRoot);
  const baseContext = new BaseContextStore(workspaceRoot);
  const planning    = new PlanningStore(workspaceRoot);
  const reference   = new ReferenceStore(workspaceRoot);
  /* Bundled skills are staged to out/skills by esbuild.mjs, so they resolve the same way in
     a packaged VSIX and in a dev host. A missing directory is fine — the store simply finds
     no bundled origin and lists whatever the workspace and the user have. */
  /* Agent Plugins (see src/plugins/). Created before the skill store, which lists enabled
     plugins' skills, and wired into the MCP registry below. PLUGIN_DATA folders live in the
     extension's global storage, outside every workspace. */
  const plugins = new PluginRegistry(
    workspaceRoot,
    context.workspaceState,
    context.globalState,
    path.join(context.globalStorageUri.fsPath, "plugin-data"),
  );
  const skills = new SkillStore(
    workspaceRoot,
    path.join(context.extensionUri.fsPath, "out", "skills"),
    undefined,
    () => plugins.skillSources(),
  );
  /* Tickets derive their status from the plan executing them, and resolve their declared
     territory against the live Codebase Map index — both read lazily so the store stays
     independently constructible (and unit-testable) without either. */
  const tickets = new TicketStore(
    workspaceRoot,
    () => planning.read().plans.map((plan) => ({
      id: plan.id,
      status: plan.status,
      executionApproved: plan.executionApproved,
      phases: plan.phases.map((phase) => ({ id: phase.id, status: phase.status })),
    })),
    () => vscode.workspace.getConfiguration("blacksite.tickets").get<boolean>("agentMayClose", false),
    () => graphIndexer.indexedFiles(),
    () => vscode.workspace.getConfiguration("blacksite.tickets").get<string>("idPrefix", "BLK") || "BLK",
  );
  // Non-fatal: these write to workspaceRoot which may be unwritable (e.g. system
  // cwd when no folder is open). The extension still activates without storage.
  try { memory.ensureInitialized(); } catch { /* ok — memory runs read-only */ }
  try { baseContext.ensureInitialized(); } catch { /* ok */ }
  try { planning.ensureInitialized(); } catch { /* ok */ }
  try { tickets.ensureInitialized(); } catch { /* ok — the queue runs read-only */ }
  try { reference.ensureInitialized(); } catch { /* ok — reference attachments run read-only */ }
  context.subscriptions.push(baseContext, planning, tickets);

  const diagnostics = new DiagnosticsPublisher(workspaceRoot);
  context.subscriptions.push({ dispose: () => diagnostics.dispose() });

  // Embedded database substrate. Bootstrapping is non-fatal: if no SQLite binding is
  // present the workbench reports an unavailable status and everything else still runs.
  const dataWorkbench = createDataWorkbench(context, workspaceRoot);
  context.subscriptions.push({ dispose: () => dataWorkbench.dispose() });

  const activityBus = new AgentActivityBus();
  const pauReceiptBus = new PauReceiptBus();
  context.subscriptions.push(pauReceiptBus);
  const graphAnnotations = new GraphAnnotationStore(getGraphRoots);
  try { graphAnnotations.ensureInitialized(); } catch { /* ok — map annotations run read-only */ }
  /* Heavy map passes (reads, extraction, resolution, relationships, layout) run
     in out/graph-worker.js so a rebuild over a dense workspace never competes
     with chat and the agent on this thread. */
  /* What the user says is or is not a project. Kept in their own home, shared with the
     blacksite-map CLI and MCP server, never in the repositories. */
  const graphProjects: ProjectBook = new ProjectBook({
    roots: getGraphRoots,
    storage: fileProjectDeclarationStorage(getGraphRoots, defaultDeclarationsFile),
    files: () => graphIndexer.indexedFiles(),
  });
  const graphIndexer: GraphIndexer = new GraphIndexer(getGraphRoots, () => readGraphConfig(), {
    ...nodeIndexerPorts({
      roots: getGraphRoots,
      cacheDirName: BLACKSITE_STATE_DIR,
      workerScript: vscode.Uri.joinPath(context.extensionUri, "out", "graph-worker.js").fsPath,
    }),
    enumerate: vscodeFileEnumerator,
    watcher: vscodeFileWatcher,
    onDidChangeRoots: onDidChangeWorkspaceRoots,
    declarations: () => graphProjects.list(),
  });
  context.subscriptions.push(graphProjects, graphProjects.onDidChange(() => void graphIndexer.rebuild()));
  /* Validate note endpoints against the full *indexed* set, not just the
     rendered stars — on a large workspace a real .cs file can be indexed but
     beyond the render cap, and a relationship note on it must still persist. */
  graphAnnotations.setNodeLookup(() => {
    const files = graphIndexer.indexedFiles();
    return files.length > 0 ? new Set(files) : null;
  });
  /* One shared relationship snapshot feeds both the map webview (Services lens)
     and the agent's map_relationships tool, so the expensive scan runs once per
     index generation regardless of who asks. */
  const relationshipSnapshot = new RelationshipSnapshot(
    graphIndexer,
    (input) => graphIndexer.runRelationshipJob(input.files, input.topology).promise,
    () => readGraphConfig(),
  );
  /* Cross-project cycles + per-neighborhood cul-de-sacs (orphans/pockets) — cheap
     graph algorithms over data the indexer already has, recomputed per generation
     like the relationship snapshot above, never persisted to the render cache. */
  const structuralSnapshot = new StructuralSnapshot(graphIndexer);
  /* Root → codebase → project → area over the whole index, with group-level
     relationships and declared-vs-used dependency findings. Shared by the Map
     (Systems overview, outline, scope bar) and map_overview. */
  const hierarchySnapshot = new HierarchySnapshot(graphIndexer, relationshipSnapshot, getGraphRoots);
  /* Opt-in background symbol sweep (call/reference/supertype edges over the whole
     corpus). Off by default; re-pointed at the corpus after each rebuild and
     paused while the user edits. */
  const symbolIndexer = new SymbolIndexer(getGraphRoots, () => readGraphConfig().backgroundSymbols);
  graphIndexer.onDidChange(() => symbolIndexer.update(graphIndexer.corpusFiles()));
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(() => symbolIndexer.pause()),
    vscode.window.onDidChangeActiveTextEditor(() => symbolIndexer.pause()),
  );
  /* Gateway lets agent-session dispatch every graph.* op to one object: notes go
     to the durable store, map_overview/map_relationships to the live index + snapshot. */
  const graphGateway = new GraphAgentGateway(graphAnnotations, graphIndexer, relationshipSnapshot, getGraphRoots, () => symbolIndexer.edges(), structuralSnapshot, hierarchySnapshot, { book: graphProjects, settled: () => graphIndexer.whenIdle() });
  const ticketSweep = new TicketSweepRunner(getGraphRoots, () => graphIndexer.indexedFiles(), () => tickets.read().tickets);
  tickets.setSweepProvider(ticketSweep);
  context.subscriptions.push(activityBus, graphAnnotations, symbolIndexer);

  const chromium = new ChromiumRunner();
  const runFocus = new RunFocusCoordinator();
  const desktopCapture = new DesktopCaptureService(context.workspaceState, workspaceRoot);
  let runStore: RunStore | undefined;
  let sequences: SequenceService | undefined;
  try {
    runStore = new RunStore(workspaceRoot).open();
    const readVideoPolicy = (): VideoRetentionPolicy => {
      const cfg = vscode.workspace.getConfiguration("blacksite.runs.video");
      const degradeAfterDays = Math.max(0, cfg.get<number>("degradeAfterDays", 1));
      return {
        enabled: cfg.get<boolean>("enabled", false),
        maxDiskMb: Math.max(64, cfg.get<number>("maxDiskMb", 512)),
        degradeAfterDays,
        deleteAfterDays: Math.max(degradeAfterDays + 1, cfg.get<number>("deleteAfterDays", 3)),
        keyframeIntervalMs: Math.min(5_000, Math.max(250, cfg.get<number>("keyframeIntervalMs", 500))),
      };
    };
    const videoRetention = new VideoRetentionManager(runStore, readVideoPolicy);
    sequences = new SequenceService({
      workspaceRoot,
      runStore,
      runtime,
      browser: chromium,
      planning,
      tickets,
      commandPolicy: () => readCommandPolicy(context.workspaceState),
      focus: runFocus,
      desktop: desktopCapture,
      videoPolicy: readVideoPolicy,
      videoRetentionSweep: () => videoRetention.sweep(),
    });
    const pruneRuns = () => {
      const cfg = vscode.workspace.getConfiguration("blacksite.runs");
      const daysAgo = (days: number) => new Date(Date.now() - Math.max(1, days) * 86_400_000).toISOString();
      const protectedRunIds = new Set<string>();
      for (const plan of planning.read().plans) {
        if (plan.status === "archived" || plan.status === "completed" || plan.status === "cancelled") continue;
        for (const phase of plan.phases) {
          for (const runId of phase.runEvidence?.runIds ?? []) protectedRunIds.add(runId);
          if (phase.runEvidence?.baselineRunId) protectedRunIds.add(phase.runEvidence.baselineRunId);
        }
      }
      for (const ticket of tickets.read().tickets) {
        if (!isOpenStatus(ticket.status)) continue;
        for (const runId of ticket.runIds) protectedRunIds.add(runId);
      }
      runStore?.pruneRuns({
        temporaryOlderThan: daysAgo(cfg.get<number>("temporaryRetentionDays", 7)),
        standardOlderThan: daysAgo(cfg.get<number>("standardRetentionDays", 30)),
        maxRuns: Math.max(25, cfg.get<number>("maxRuns", 500)),
        protectedRunIds: [...protectedRunIds],
      });
    };
    pruneRuns();
    void videoRetention.sweep();
    const pruneTimer = setInterval(pruneRuns, 24 * 60 * 60 * 1_000);
    const videoRetentionTimer = setInterval(() => { void videoRetention.sweep(); }, 24 * 60 * 60 * 1_000);
    pruneTimer.unref();
    videoRetentionTimer.unref();
    context.subscriptions.push(runStore, { dispose: () => {
      clearInterval(pruneTimer);
      clearInterval(videoRetentionTimer);
    } });
  } catch (error) {
    console.warn("[Blacksite] Execution Runs storage unavailable:", error instanceof Error ? error.message : String(error));
  }

  /* One registry for the whole extension: the panel writes tool policy and credentials, the
     chat provider reads them on the next tool call, and both watch the same change event. */
  const mcpRegistry = new McpRegistry(context, () => getGraphRoots().map((root) => root.path));
  context.subscriptions.push(mcpRegistry, { dispose: () => closeMcpConnections() });
  mcpRegistry.setPluginSource(() => plugins.mcpEntries(), pluginEntryActionHandler(plugins));
  /* Connections, server stderr and every call's outcome. Before this, a server that failed to
     start left nothing to read but a truncated error message. */
  const mcpLog = vscode.window.createOutputChannel("Blacksite MCP", { log: true });
  setMcpLogger((entry) => mcpLog[entry.level](`[${entry.server}] ${entry.message}`));
  context.subscriptions.push(mcpLog, { dispose: () => setMcpLogger(undefined) });
  setMcpElicitationHandler(askMcpQuestion);
  context.subscriptions.push({ dispose: () => setMcpElicitationHandler(undefined) });
  // Servers added in settings, by a plugin or by import get their tools listed without anyone
  // pressing Discover, and a server that announces a changed tool list is re-listed.
  mcpRegistry.startAutoDiscovery();

  chatProvider = new ChatProvider(
    context,
    runtime,
    secrets,
    sessionStore,
    workspaceRoot,
    memory,
    diagnostics,
    planning,
    dataWorkbench.surface ?? undefined,
    dataWorkbench.manager,
    reference,
    activityBus,
    graphGateway,
    tickets,
    sequences,
    chromium,
    mcpRegistry,
    pauReceiptBus,
    skills,
  );
  const pauMetricsProvider = new PauMetricsProvider(context, pauReceiptBus);
  context.subscriptions.push(pauMetricsProvider);
  const baseContextProvider = new BaseContextProvider(context, workspaceRoot, baseContext);
  const skillsProvider = new SkillsProvider(
    context,
    workspaceRoot,
    skills,
    // The panel's availability column must agree with what the agent actually sees, so it
    // reads the same capability set the session resolves rather than deriving its own.
    () => chatProvider?.skillCapabilities() ?? new Set<string>(),
    (text, label) => chatProvider?.injectContext(text, label),
  );
  const libraryProvider = new LibraryProvider(context, workspaceRoot, {
    projectCss: () => chatProvider?.previewProjectCss() ?? "",
    runner: chromium,
    injectChatContext: (text, label) => chatProvider?.injectContext(text, label),
  });
  chatProvider.setSkillsChangedListener(() => skillsProvider.refresh());
  const planningProvider = new PlanningProvider(context, planning, workspaceRoot, getGraphRoots);
  planningProvider.setPreviewCss(() => chatProvider?.previewProjectCss() ?? "", chromium);
  context.subscriptions.push(new DeckViewer(workspaceRoot, chromium, () => chatProvider?.previewProjectCss() ?? "").register());
  /* The plan vocabulary the ticket surfaces link against. Titles come along so the picker
     offers "Retire the legacy gateway" rather than an opaque id the user has to recognize. */
  const linkablePlans = (): Array<{ id: string; title: string; status?: string }> =>
    planning.read().plans.map((plan) => ({ id: plan.id, title: plan.title, status: plan.status }));
  const ticketProvider = new TicketProvider(context, tickets, workspaceRoot, getGraphRoots, () => graphIndexer.indexedFiles(), linkablePlans);
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.revealPlan", (planId: string) => planningProvider.reveal(planId)),
    vscode.commands.registerCommand("blacksite.revealTicket", (ticketId: string) => ticketProvider.reveal(ticketId)),
  );
  const dataProvider = new DataProvider(context, dataWorkbench);
  // Every update check writes one line here, including the automatic ones that never show a
  // failure on screen.
  const updatesLog = vscode.window.createOutputChannel("Blacksite Updates", { log: true });
  context.subscriptions.push(updatesLog);
  const updater = new ExtensionUpdater(context, undefined, undefined, undefined, undefined, (line) => updatesLog.info(line));
  /* What each chat request changed, written by the harness after the turn (see change-log.ts) so
     the agent does not have to narrate its own edits as map notes. */
  const changeLog = new ChangeLog(
    path.join(workspaceRoot, ".blacksite", "map", "changes.json"),
    (file) => resolveToNodeId(getGraphRoots(), path.isAbsolute(file) ? file : path.join(workspaceRoot, file)),
  );
  chatProvider.setChangeLog(changeLog);
  const graphProvider = new GraphProvider(
    context, getGraphRoots, graphIndexer, relationshipSnapshot, structuralSnapshot, activityBus, graphAnnotations,
    () => symbolIndexer.edges(),
    () => {
      const document = tickets.read();
      const indexed = graphIndexer.indexedFiles();
      return {
        ...ticketHeatWeights(document.tickets, indexed),
        tickets: document.tickets
          .filter((ticket) => isOpenStatus(ticket.status))
          .map((ticket) => ({
            id: ticket.id,
            title: ticket.title,
            status: ticket.status,
            priority: ticket.priority,
            files: tickets.resolveTerritoryFor(ticket).files,
            blockedBy: ticket.blockedBy,
          })),
      };
    },
    sequences,
    {
      hierarchy: hierarchySnapshot,
      /* Which runs touched a file or area — derived from the same bounded event
         windows run playback reads, cached per finished run. */
      ...(sequences
        ? { runFootprints: new RunFootprintIndex(sequences, path.join(workspaceRoot, ".blacksite", "map", "run-footprints.json")) }
        : {}),
      referenceLinks: new ReferenceLinkIndex(reference),
      changeLog,
      projects: graphProjects,
    },
  );
  const runProvider = runStore && sequences
    ? new RunProvider(context, runStore, sequences, {
        openOnMap: (target) => graphProvider.revealRun(
          target.runId,
          sequences.elapsedMsAtSequence(target.runId, target.sequenceNumber),
        ),
        openTicket: (ticketId) => ticketProvider.reveal(ticketId),
      })
    : undefined;
  /* One run at a time, in an editor tab: watch it happen, then scrub back through it. Separate
     from the sidebar because it follows a single run and appends, where the sidebar browses every
     run and replaces its state wholesale. */
  const runTheater = runStore && sequences
    ? new RunTheaterPanel(context, runStore, sequences, {
        askAgent: ({ text, label }) => chatProvider?.injectContext(text, label),
        focus: runFocus,
        openMap: ({ runId, sequenceNumber }) => graphProvider.revealRun(
          runId,
          sequences?.elapsedMsAtSequence(runId, sequenceNumber) ?? 0,
        ),
        openTicket: (ticketId) => ticketProvider.reveal(ticketId),
      })
    : undefined;
  if (runTheater) context.subscriptions.push(runTheater);
  /* Hooks fail quietly when a program cannot start, so this reports what the setting resolves to
     without running any of it. */
  const hooksChannel = vscode.window.createOutputChannel("Blacksite Hooks");
  setHookRunLog(hooksChannel);
  context.subscriptions.push(hooksChannel, { dispose: () => setHookRunLog(undefined) }, vscode.commands.registerCommand("blacksite.hooks.check", () => {
    const { lines, healthy } = describeHooks(workspaceRoot);
    hooksChannel.appendLine("");
    hooksChannel.appendLine("Check: Blacksite lifecycle hooks (user setting blacksite.hooks.commands)");
    for (const line of lines) hooksChannel.appendLine(line);
    hooksChannel.show(true);
    void (healthy ? vscode.window.showInformationMessage("Lifecycle hooks look ready. Details are in the Blacksite Hooks output.")
      : vscode.window.showWarningMessage("Some lifecycle hooks cannot run. Details are in the Blacksite Hooks output."));
  }));
  // The Hooks page. "Manage Hooks" was declared from 1.26.0 on with no handler behind it.
  const hooksPanel = new HooksPanel(context, () => workspaceRoot, () => hooksChannel.show(true));
  context.subscriptions.push(hooksPanel, vscode.commands.registerCommand("blacksite.manageHooks", () => hooksPanel.open()));
  context.subscriptions.push(vscode.commands.registerCommand("blacksite.runs.authorizeExternalApplication", async () => {
    if (!desktopCapture.available()) {
      void vscode.window.showInformationMessage("External application capture is available on Windows and macOS only.");
      return;
    }
    let candidates: DesktopWindowCandidate[];
    try {
      candidates = await desktopCapture.enumerateForUser();
    } catch (error) {
      const settings = error instanceof DesktopPermissionError ? ["Open System Settings"] : [];
      const choice = await vscode.window.showErrorMessage(`Blacksite: ${error instanceof Error ? error.message : String(error)}`, ...settings);
      if (choice) await vscode.env.openExternal(vscode.Uri.parse(SCREEN_RECORDING_SETTINGS));
      return;
    }
    const selected = await vscode.window.showQuickPick(candidates.map((candidate) => ({
      label: candidate.title,
      description: path.basename(candidate.executablePath),
      detail: candidate.executablePath,
      candidate,
    })), { title: "Approve a window for read-only capture", placeHolder: "Only the selected window can be captured" });
    if (!selected) return;
    const label = await vscode.window.showInputBox({
      title: "Name this external application binding",
      prompt: "The agent sees this label and an opaque binding ID, never unrelated window titles.",
      value: selected.label,
      validateInput: (value) => value.trim() ? undefined : "A label is required.",
    });
    if (!label) return;
    await desktopCapture.authorize(selected.candidate, label);
    void vscode.window.showInformationMessage(`Approved “${label}” for read-only window capture.`);
  }));
  /* Ticket heat is a Map lens over ticket state, so a ticket mutation has to reach the Map
     the same way an annotation change does. */
  context.subscriptions.push(tickets.onDidChange(() => graphProvider.notifyTicketsChanged()));
  if (runStore) context.subscriptions.push(runStore.onDidChange(() => graphProvider.notifyRunsChanged()));
  context.subscriptions.push(symbolIndexer.onDidChange(() => graphProvider.notifySymbolEdgesChanged()));
  /* Notes timeline (editor tab): scrollable history of map notes with per-file
     git history + commit diffs. Cross-wired after construction so "Show on
     map" and the Map's "Notes timeline" button can reach each other. */
  const notesTimeline = new NotesTimelineProvider(context, getGraphRoots, graphAnnotations, (nodeId) => graphProvider.revealNote(nodeId));
  graphProvider.setNotesTimelineOpener((filter) => notesTimeline.open(filter));
  /* A plan phase's declared map territory is only useful if it's navigable —
     let the Plans panel fly the Map to any file the phase claims. */
  planningProvider.setMapRevealer((nodeId) => graphProvider.revealNote(nodeId));
  /* Same for a ticket's declared territory — a queue you can't navigate from is a list. */
  ticketProvider.setMapRevealer((nodeId) => graphProvider.revealNote(nodeId));
  /* The board is the same data at board density: sidebar for the focused queue, editor tab
     for the whole field. Both read the one store, so an edit in either lands in the other. */
  const ticketBoard = new TicketBoardPanel(context, tickets, workspaceRoot, getGraphRoots, () => graphIndexer.indexedFiles(), linkablePlans);
  ticketBoard.setMapRevealer((nodeId) => graphProvider.revealNote(nodeId));
  /* A ticket linked to a plan takes its status from that plan, so a plan mutation has to
     re-push both queues — otherwise they show a stale status until the next ticket edit. */
  context.subscriptions.push(planning.onDidChange(() => {
    ticketProvider.notifyPlansChanged();
    ticketBoard.notifyPlansChanged();
  }));
  /* Both surfaces can turn what they know into work: a map note that records something still
     to be done, and a plan phase that turns up work it shouldn't absorb. Filing is the
     alternative to scope creep in both cases. */
  const fileTicketFromSurface = (input: Record<string, unknown>) => {
    /* Map notes stay in place after promotion. Avoid turning a double-click or
       the same note shown in two surfaces into duplicate ticket outcomes. */
    const originRef = typeof input.originRef === "string" ? input.originRef : "";
    if (input.origin === "map_note" && originRef) {
      const existing = tickets.read().tickets.find((ticket) => ticket.origin === "map_note"
        && ticket.originRef === originRef && isOpenStatus(ticket.status));
      if (existing) return { ok: true, ticketId: existing.id, existing: true };
    }
    return tickets.fileTicket(input, { sessionId: "webview" });
  };
  notesTimeline.setTicketFiler(fileTicketFromSurface);
  planningProvider.setTicketFiler(fileTicketFromSurface);
  graphProvider.setTicketFiler(fileTicketFromSurface);
  const fileRunAnomaly = async ({ run, event, observation }: {
    run: import("./runs/run-model.js").ExecutionRun;
    event?: import("./runs/run-model.js").RunEvent;
    observation?: import("./runs/run-model.js").ObservationBundle;
  }) => {
    const refs = [...(event?.entityRefs ?? []), ...(observation?.entityRefs ?? [])];
    const files = [...new Set(refs
      .map((ref) => ref.workspacePath)
      .filter((value): value is string => Boolean(value)))];
    const evidenceRefs = [
      `Execution run: ${run.id}`,
      event ? `Event: ${event.id} (${event.type})` : "",
      observation ? `Observation: ${observation.id}` : "",
    ].filter(Boolean);
    const result = tickets.fileTicket({
      title: `Investigate ${event?.type ?? "execution run anomaly"}`,
      description: evidenceRefs.join("\n"),
      priority: event?.severity === "fatal" || event?.severity === "error" ? "high" : "normal",
      labels: ["execution-run", ...(event ? [event.type] : [])],
      files,
      runIds: [run.id],
      origin: "diagnostic",
      originRef: event?.id ?? observation?.id ?? run.id,
    }, { sessionId: "webview" });
    if (result["ok"] !== true) {
      throw new Error(String(result["error"] ?? "Could not file the anomaly ticket."));
    }
    await vscode.commands.executeCommand("blacksite.tickets.focus");
  };
  runProvider?.setAnomalyTicketFiler(fileRunAnomaly);
  runTheater?.setAnomalyTicketFiler(fileRunAnomaly);
  context.subscriptions.push(notesTimeline, ticketBoard);
  graphIndexer.start();
  context.subscriptions.push(baseContextProvider, skillsProvider, libraryProvider, planningProvider, ticketProvider, dataProvider, graphIndexer, graphProvider);
  if (runProvider) context.subscriptions.push(runProvider);

  // ── Data and External Data ─────────────────────────────────
  const dataChat = chatProvider;
  const attach = (text: string, label: string): void => dataChat.injectContext(text, label);
  dataWorkbench.surface?.setEmbedder(dataChat.createEmbedder());
  dataProvider.connect({ draft: dataChat.createQueryDraft("SQLite"), attach });
  const externalDataProvider = new ExternalDataProvider(context, { draft: dataChat.createQueryDraft("PostgreSQL"), attach });
  context.subscriptions.push(externalDataProvider);
  dataChat.setDatabases(new AgentDatabaseTools(externalDataProvider.service.agent), (target) => externalDataProvider.show(target));

  // ── Webview panel ──────────────────────────────────────────
  /* One icon and one view, which shows one page at a time under a row of tabs. Each page keeps
     its own provider and its own `blacksite.<name>.focus` command. */
  const loopViewRef: { current: LoopProvider | undefined } = { current: undefined };
  const sidebarChat = chatProvider;
  const sidebar = new SurfaceHost("blacksite.main", [
    { id: "chat", label: "Chat", provider: sidebarChat, park: () => sidebarChat.park() },
    { id: "map", label: "Codebase Map", provider: graphProvider, editor: { open: () => graphProvider.openFullPage(), close: () => graphProvider.closeFullPage() } },
    { id: "plans", label: "Plans", provider: planningProvider },
    { id: "tickets", label: "Tickets", provider: ticketProvider },
    // Built further down, before anything can ask for it: nothing between here and there waits.
    { id: "loops", label: "Ticket Loops", provider: { resolveWebviewView: (view) => loopViewRef.current?.resolveWebviewView(view) } },
    { id: "runs", label: "Execution Runs", provider: runProvider ?? unavailableSurface("Execution runs need the workspace database, which could not be opened.") },
    { id: "skills", label: "Skills", provider: skillsProvider },
    { id: "assets", label: "Assets", provider: libraryProvider },
    { id: "baseContext", label: "Base Context", provider: baseContextProvider },
    { id: "data", label: "Data", provider: dataProvider },
    { id: "externalData", label: "External Data", provider: externalDataProvider },
    { id: "pau", label: "PAU (Beta)", provider: pauMetricsProvider },
  ], context.workspaceState);
  sidebarChat.setBadgeSink((badge) => sidebar.setBadge(badge));
  context.subscriptions.push(
    sidebar,
    ...sidebar.registerCommands(),
    vscode.window.registerWebviewViewProvider(sidebar.viewId, sidebar, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand(OPEN_PAGE_IN_EDITOR_COMMAND, (id: unknown) => sidebar.openInEditor(String(id))),
    vscode.commands.registerCommand(SHOW_PAGE_IN_SIDEBAR_COMMAND, (id: unknown) => sidebar.dock(String(id))),
  );

  // ── Ticket loops ───────────────────────────────────────────
  /* A loop drains a ticket queue into a review pile, unattended, for as long as it takes.
     Everything that decides what one does lives in src/loops and is unit-tested against fakes;
     this block only supplies the real ticket store, the real delegation path, and the surface. */
  const loops = new LoopStore(workspaceRoot);
  try { loops.ensureInitialized(); } catch { /* ok — loops run read-only */ }
  // Local binding: the module-level `chatProvider` is nullable by declaration, and a loop
  // dispatching hours from now must not re-check that on every lane.
  const chat = chatProvider;
  /* The artifact exchange (#17): lanes leave handoffs by reference, later lanes read them. Every
     call checks blacksite.orchestration.artifactExchange; off, nothing is read or written. */
  const exchange = new ExchangeHost({
    workspaceRoot,
    enabled: () => readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key)).artifactExchange,
    receipt: (id) => chat.receiptStore().getReceipt(id),
    ticket: (id) => tickets.read().tickets.find((ticket) => ticket.id === id),
  });
  chat.setExchangeHost(exchange);
  /** The attention center is created with the plan run service, further down. */
  const loopAttention: { current: AttentionCenter | undefined } = { current: undefined };
  /** The work graph is built further down; the loop scheduler reads it through this. */
  const workGraphRef: { current: WorkGraphService | undefined } = { current: undefined };
  const loopSupervisor = new LoopSupervisor(
    loops,
    new TicketStoreLoopGateway(tickets, () => graphIndexer.indexedFiles()),
    new SubagentLoopDispatcher({
      providerFor: (policy) => chat.createHeadlessSubagentProvider(policy),
      estimateUsageCostUsd: (usage) => chat.estimateSubagentUsageCostUsd(usage),
      reviewApproval: ({ loopId, ticket, tier, toolName, description }) => reviewLoopApproval(
        chat.createContinuationModel(),
        {
          loopId,
          ticketId: ticket.id,
          ticketTitle: ticket.title,
          ...(ticket.description ? { ticketDescription: ticket.description } : {}),
          acceptanceCriteria: ticket.acceptanceCriteria,
          territory: [...ticket.territory.files, ...ticket.territory.areas],
          // The ticket is the intent for a loop lane. What was typed into the chat is about
          // something else, and handing it over as "the user's original requests" misled the
          // reviewer in both directions.
          userPrompts: [],
          tier,
          toolName,
          description,
        },
      ),
      sessionId: () => chat.currentSessionId() ?? "loop",
      contracts: { mode: () => chat.workContractsMode() },
    }),
    {
      notify: (_loopId, message) => loopViewRef.current?.notify(message),
      onAbandonedContract: (contractId, subject) => chat.recordAbandonedLaneContract(contractId, subject),
      onError: (loopId, error) => console.warn(`[Blacksite] loop ${loopId} error:`, error),
      onSettled: (loopId, title, status, reason) => {
        loopAttention.current?.raise({
          id: `loop:${loopId}:${status}`,
          kind: "loop_ended",
          severity: status === "drained" ? "success" : status === "failed" ? "error" : "needs_you",
          source: "loop",
          title: status === "drained" ? `Loop “${title}” finished`
            : status === "blocked" ? `Loop “${title}” is blocked`
              : status === "failed" ? `Loop “${title}” failed`
                : `Loop “${title}” stopped`,
          detail: reason.slice(0, 300),
          at: Date.now(),
        });
      },
      onParked: (loopId, title, ticketId, gate) => {
        loopAttention.current?.raise({
          id: `loop:${loopId}:park:${ticketId}`,
          kind: "loop_parked",
          severity: "needs_you",
          source: "loop",
          title: `${ticketId} is waiting on you in loop “${title}”`,
          detail: `An approval was refused (${gate}). The loop is continuing with other tickets.`,
          at: Date.now(),
        });
      },
      onStarted: (loopId) => loopAttention.current?.resolveWhere((item) => item.id.startsWith(`loop:${loopId}:`)),
      onReleased: (loopId, ticketId) => loopAttention.current?.resolve(`loop:${loopId}:park:${ticketId}`),
    },
    undefined,
    undefined,
    {
      /* How each pass schedules (blacksite.orchestration.scheduler, #15). Legacy unless the work
         graph is on; the receipt lookup serves a loop's opt-in `verified_review` dependencies. */
      /* The verification lane (#18): judges a lane's receipt before its ticket reaches review.
         Off by default; it never closes a ticket. */
      verification: () => {
        const flags = readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key));
        if (flags.verificationLane === "off") return undefined;
        return {
          mode: flags.verificationLane,
          verify: async ({ ticket, result }) => {
            if (!result.receipt) return undefined;
            const verdict = await verifyWork({
              workspaceRoot,
              receipt: (id) => chat.receiptStore().getReceipt(id),
              ...(flags.verificationReviewer ? { reviewer: () => chat.createContinuationModel() } : {}),
            }, {
              taskId: ticket.id,
              acceptanceCriteria: ticket.acceptanceCriteria,
              implementerSessionId: result.laneId ?? result.subRequestId ?? "lane",
              receiptId: result.receipt.id,
              reviewRequired: flags.verificationReviewer,
            });
            // The verdict as a handoff later lanes can rely on (#17), pinned to the receipt it judged.
            const judged = chat.receiptStore().getReceipt(result.receipt.id);
            if (judged) exchange.recordVerification(verdict, judged);
            return verdict;
          },
        };
      },
      scheduling: () => {
        const flags = readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key));
        const latest = new Map<string, { id: string; status: string; at: string }>();
        for (const entry of chat.receiptStore().index()) {
          const ticketId = entry.subject.ticketId;
          if (!ticketId) continue;
          const seen = latest.get(ticketId);
          if (!seen || entry.createdAt > seen.at) latest.set(ticketId, { id: entry.id, status: entry.status, at: entry.createdAt });
        }
        // #21: a verification counts only while its evidence still describes the files. Once other
        // work rewrites what was verified, tickets waiting on it wait again. Hashed once per pass.
        const current = new Map<string, boolean>();
        const latestReceipt = (ticketId: string) => {
          const entry = latest.get(ticketId);
          if (!entry || entry.status !== "verified" || !flags.integrationGate) return entry?.status;
          if (!current.has(entry.id)) {
            const receipt = chat.receiptStore().getReceipt(entry.id);
            current.set(entry.id, receipt ? receiptStillCurrent(workspaceRoot, receipt) : false);
          }
          return current.get(entry.id) ? "verified" : "verified_stale";
        };
        const graphService = workGraphRef.current;
        if (!flags.workGraph || flags.scheduler === "legacy" || !graphService) return { mode: "legacy", latestReceipt };
        const held = new Map<string, string>();
        for (const [file, holder] of chat.claimRegistry().held()) held.set(file, holder.ticketId ? `${holder.ticketId}'s lane` : holder.label);
        return { mode: flags.scheduler, graph: schedulingGraphFrom(graphService.graph(), { inputs: flags.integrationGate }), held, latestReceipt };
      },
    },
  );
  const loopView = new LoopProvider(
    context,
    loops,
    loopSupervisor,
    tickets,
    () => graphIndexer.indexedFiles(),
    {
      openTicket: (ticketId) => ticketProvider.reveal(ticketId),
      askAgent: async (message, label) => {
        chat.injectContext(message, label);
        await vscode.commands.executeCommand("blacksite.chat.focus");
      },
    },
  );
  loopViewRef.current = loopView;
  context.subscriptions.push(
    loops,
    loopView,
  );

  chat.setLoopToolProvider(new LoopToolService(
    loops,
    loopSupervisor,
    () => tickets.read().tickets,
    () => graphIndexer.indexedFiles(),
    () => loopView.refresh(),
  ));
  /* Any loop left `running` when the host died is reconciled to paused with its in-flight
     lanes marked abandoned. Resuming a paid unattended run after a crash is the user's call. */
  const restoredLoops = loopSupervisor.restore();
  if (restoredLoops.length) {
    loopView.notify(
      `Blacksite: ${restoredLoops.length} ticket loop(s) were interrupted by a restart and are paused. `
      + "Their in-flight lanes were marked abandoned; resume them from the Loops view when ready.",
      "error",
    );
  }
  registerLoopCommands(context, loopView);

  // ── Plan continuation ──────────────────────────────────────
  /* The conductor: when an approved plan's turn ends without finishing it, a fresh agent
     holding the user's original prompts decides whether to continue, escalate, or halt. Off by
     default — it spends model calls and agent turns with nobody watching. */
  /* A plan run is the conductor's reason to exist: it names the plan, counts only the turns that
     moved nothing, and turns the conductor on for itself. Built first so the conductor can hold
     its context. See src/plans/plan-run-service.ts. */
  const attention = new AttentionCenter();
  loopAttention.current = attention;
  const planRunStore = new PlanRunStore(workspaceRoot);
  /** Set just below, once the stores it reads exist; plan-run events reach it through this. */
  const signalsRef: { current: SignalService | undefined } = { current: undefined };
  const planRuns = new PlanRunService(planRunStore, planning, chat.runs.serviceHost(), attention, {
    onEvent: (run, event) => signalsRef.current?.observePlanRunEvent(run.id, run.planId, event),
    onStalled: (runId, since) => signalsRef.current?.observeRunStalled(runId, since),
  });
  // ── Work graph (blacksite.orchestration.workGraph) ─────────
  /* Derived and read-only: built on the first work_graph question, refreshed incrementally when
     a store changes, never written back. The tool is offered only while the setting is on. */
  const workGraph = new WorkGraphService({
    enabled: () => readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key)).workGraph,
    readTickets: () => {
      const result = tickets.readWithDiagnostics();
      return { tickets: result.document.tickets, linkFindings: result.linkFindings };
    },
    readPlans: () => planning.read().plans,
    receipts: chat.receiptStore(),
    ports: {
      fileExists: (file) => graphGateway.hasFile(file),
      dependentsOf: (files) => graphGateway.importDependents(files),
      fingerprint: (file) => {
        try {
          const absolute = path.join(workspaceRoot, file);
          const stat = fs.statSync(absolute);
          if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return undefined;
          return createHash("sha256").update(fs.readFileSync(absolute)).digest("hex");
        } catch {
          return undefined;
        }
      },
    },
  });
  chat.setWorkGraph(workGraph);
  workGraphRef.current = workGraph;
  // ── Orchestration signals (blacksite.orchestration.signals) ─
  /* What the host observes — receipts, ticket transitions, loop lanes, plan-run events, contracts
     — becomes typed signals, journaled under .blacksite/orchestration/signals. Consumers re-read
     state and may only wake a running loop, offer the user a resume, flag, or note a ticket.
     Nothing here starts a loop. Off: nothing is derived and nothing is written. */
  const signalJournal = new SignalJournal(workspaceRoot);
  const signals = new SignalService({
    mode: () => readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key)).signals,
    journal: signalJournal,
    tickets: () => tickets.read().tickets,
    reads: {
      loops: () => loops.read().loops.map((record) => ({
        id: record.definition.id,
        title: record.definition.title,
        status: record.definition.status,
        ...(record.definition.blockedOn ? { blockedOn: record.definition.blockedOn } : {}),
        ...(record.resumeOffer ? { resumeOffer: { ready: record.resumeOffer.ready } } : {}),
        ticketIds: record.ticketState.map((state) => state.ticketId),
      })),
      isRunning: (loopId) => loopSupervisor.isRunning(loopId),
      wouldDispatch: (loopId) => loopSupervisor.previewReady(loopId),
      ticketOpen: (ticketId) => {
        const ticket = tickets.read().tickets.find((candidate) => candidate.id === ticketId);
        return !!ticket && ticket.status !== "done" && ticket.status !== "cancelled";
      },
    },
    ports: createSignalPorts({
      loops,
      supervisor: loopSupervisor,
      attention: () => attention,
      planRuns: () => planRuns,
      noteTicket: (ticketId, signalId, text) => {
        const marker = signalNoteMarker(signalId);
        const ticket = tickets.read().tickets.find((candidate) => candidate.id === ticketId);
        if (!ticket || ticket.status === "done" || ticket.status === "cancelled") return;
        if (ticket.events.some((event) => event.body?.includes(marker))) return;
        try {
          tickets.updateTicket({ ticketId, comment: `${text} ${marker}` }, { sessionId: "signals" });
        } catch { /* a note is bookkeeping */ }
      },
    }),
    onError: (error) => console.warn("[Blacksite] orchestration signal error:", error),
  });
  signalsRef.current = signals;
  chat.setSignals(signals);
  // The first read of each store only learns how things stand; changes after it are signals.
  signals.observeTickets(tickets.read().tickets);
  for (const record of loops.read().loops) signals.observeLoopIterations(record.definition.id, record.iterations);
  context.subscriptions.push(
    tickets.onDidChange((document) => signals.observeTickets(document.tickets)),
    loops.onDidChange((document) => {
      for (const record of document.loops) signals.observeLoopIterations(record.definition.id, record.iterations);
    }),
    chat.receiptStore().onDidPut((entry) => {
      if (signals.mode === "off") return;
      const receipt = chat.receiptStore().getReceipt(entry.id);
      if (receipt) signals.observeReceipt(receipt);
    }),
    { dispose: () => signals.dispose() },
  );
  // After a restart: anything journaled but not yet reconciled. Loops were restored to paused
  // above, and no consumer can start one, so this cannot dispatch work.
  signals.replayPending();
  /* Old receipts and contracts follow the plan-run retention setting. Pruned once, after
     activation has settled, so a large store never slows start-up. */
  const receiptPrune = setTimeout(() => {
    try {
      const days = vscode.workspace.getConfiguration("blacksite.planRuns").get<number>("retentionDays", 30);
      chat.receiptStore().prune(Math.max(1, Math.min(365, days)));
      signalJournal.prune(Math.max(1, Math.min(365, days)), Date.now());
      exchange.store.prune(Math.max(1, Math.min(365, days)));
    } catch { /* retention is housekeeping; it never blocks anything */ }
  }, 60_000);
  context.subscriptions.push({ dispose: () => clearTimeout(receiptPrune) });
  context.subscriptions.push(tickets.onDidChange(() => workGraph.markDirty()));
  context.subscriptions.push(planning.onDidChange(() => workGraph.markDirty()));
  context.subscriptions.push(chat.receiptStore().onDidPut(() => workGraph.markDirty()));
  context.subscriptions.push(graphIndexer.onDidChange(() => workGraph.mapChanged()));

  // Live orchestration evaluations only (tests/integration/eval): inert unless BLACKSITE_EVAL=1.
  const evalCommands = registerEvalCommands({ workspaceRoot, loops, loopSupervisor, planRuns, secrets: context.secrets });
  if (evalCommands) context.subscriptions.push(evalCommands);
  const planContinuation = new PlanContinuationService(
    planning,
    () => chat.createContinuationModel(),
    () => chat.userPromptsThisSession(),
    () => {
      const cfg = vscode.workspace.getConfiguration("blacksite.planContinuation");
      return {
        enabled: cfg.get<boolean>("enabled", false),
        maxConsecutive: Math.max(1, Math.min(20, cfg.get<number>("maxConsecutive", 5))),
      };
    },
    {
      continueWith: (message, rationale) => chat.continuePlanTurn(message, rationale),
      report: (kind, message) => {
        // A plan carrying on is the plan working; the chat says so. Only stopping needs the user.
        if (kind === "halt") void vscode.window.showWarningMessage(`Blacksite: ${message}`);
        chat.reportPlanContinuation(kind, message);
      },
      trace: (message) => chat.reportPlanContinuation("trace", message),
    },
    planRuns.conductorContext(),
    // Strategic proposals (#16). Off by default: the legacy conductor answers every trigger.
    () => ({
      ...DEFAULT_STRATEGIC_POLICY,
      enabled: readOrchestrationFlags((key) => vscode.workspace.getConfiguration().get(key)).strategicConductor,
    }),
  );
  chat.setPlanContinuation(planContinuation);
  chat.runs.attach(planRuns, attention);
  chat.runs.setMapRevealer((target) => graphProvider.revealNote(target));
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider("blacksite-snapshot", chat.runs.snapshotContentProvider()));
  chat.runs.pruneSnapshots(vscode.workspace.getConfiguration("blacksite.planRuns").get<number>("retentionDays", 30));
  context.subscriptions.push(
    planning.onDidChange((document) => planRuns.notePlanChanged(document)),
    { dispose: () => planRuns.dispose() },
  );

  /* What reaches the user outside the chat: a toast when they are away, and the Notification hook. */
  const runNotificationLevel = (): NotificationLevel => {
    const own = planRuns.active?.charter.notifications;
    if (own) return own;
    const setting = vscode.workspace.getConfiguration("blacksite.notifications").get<string>("runEvents", "attention");
    return setting === "all" || setting === "off" ? setting : "attention";
  };
  context.subscriptions.push(new AttentionSurfaces(attention, {
    level: runNotificationLevel,
    chatVisible: () => chat.isVisible(),
    showChat: () => { void vscode.commands.executeCommand("blacksite.showRun"); },
    runHook: (item) => {
      void configuredHooks({
        event: "Notification",
        sessionId: planRuns.current?.sessionId ?? "",
        workspaceRoot,
        notificationType: "run",
        message: item.detail ? `${item.title}: ${item.detail}` : item.title,
      }).catch(() => undefined);
    },
  }));

  /* A window opened on an isolated run copy starts the run another window handed to it. */
  setTimeout(() => { void chat.runs.startHandedOff().catch((error) => console.warn("Blacksite: handed-over run did not start", error)); }, 800);

  /* A run that was working when the host died is now interrupted, and says so. */
  const retentionDays = vscode.workspace.getConfiguration("blacksite.planRuns").get<number>("retentionDays", 30);
  planRunStore.prune(retentionDays);
  const interruptedRun = planRuns.recover();
  if (interruptedRun && planRuns.active?.status === "interrupted" && !hasCheckpoint(context)) {
    // With a checkpoint the resume prompt below covers it; without one this is the only notice.
    setTimeout(() => {
      void vscode.window.showInformationMessage(
        `Blacksite: the plan run "${interruptedRun.planTitle}" was interrupted. Resume it?`,
        "Resume",
        "Not now",
      ).then((choice) => { if (choice === "Resume") planRuns.resume(); });
    }, 1500);
  }

  // ── Plan recovery ──────────────────────────────────────────
  /* Runs once, here, before any agent session exists — which is what makes it sound. At this
     instant every step still marked in_progress is provably stranded, because no session
     survives a host restart. See src/plans/plan-recovery.ts. */
  void new PlanRecoveryService(planning).recover().then((outcome) => {
    const summary = describeRecovery(outcome);
    // Silent when there was nothing to recover: a message every launch would train people to
    // ignore the one launch where it mattered.
    if (summary) console.log(`[Blacksite] plan recovery: ${summary}`);
    if (outcome.failed.length) {
      void vscode.window.showWarningMessage(
        `Blacksite: ${outcome.failed.length} plan step(s) still read as in progress after an interrupted `
        + "session and could not be reset. Check the Plans panel before continuing them.",
      );
    }
  });

  // ── Ticket commands ────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.openRuns", () => {
      void vscode.commands.executeCommand("blacksite.runs.focus");
    }),
    vscode.commands.registerCommand("blacksite.openRunTheater", (runId?: string) => {
      if (!runTheater) {
        void vscode.window.showInformationMessage("Execution runs are unavailable in this workspace.");
        return;
      }
      runTheater.open(typeof runId === "string" && runId ? runId : undefined);
    }),
    vscode.commands.registerCommand("blacksite.openTickets", () => {
      void vscode.commands.executeCommand("blacksite.tickets.focus");
    }),
    vscode.commands.registerCommand("blacksite.openBoard", (ticketId?: string) => {
      ticketBoard.open(typeof ticketId === "string" && ticketId ? ticketId : undefined);
    }),
    vscode.commands.registerCommand("blacksite.fileTicket", async (uri?: vscode.Uri) => {
      const title = await vscode.window.showInputBox({
        title: "Blacksite: File a ticket",
        prompt: "State the outcome, not the activity",
        placeHolder: "Retry backoff drifts from gateway TTL",
      });
      if (!title?.trim()) return;
      /* Invoked from an editor or explorer context menu, the file in hand is almost always
         what the ticket is about — seed the territory rather than making them type it. */
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      const files: string[] = [];
      if (target) {
        const nodeId = toNodeId(getGraphRoots(), target.fsPath);
        if (nodeId) files.push(nodeId);
      }
      const result = tickets.fileTicket({ title, origin: "user", status: "backlog", files }, { sessionId: "webview" });
      if ((result as { ok?: boolean }).ok) {
        void vscode.commands.executeCommand("blacksite.tickets.focus");
      }
    }),
    vscode.commands.registerCommand("blacksite.sweepForTickets", async () => {
      const controller = new AbortController();
      let result;
      try {
        result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Window,
            title: "Blacksite: scanning for ticket proposals",
            cancellable: true,
          },
          async (_progress, token) => {
            token.onCancellationRequested(() => controller.abort());
            return ticketSweep.run({}, controller.signal);
          },
        );
      } catch (error) {
        if (controller.signal.aborted) return;
        void vscode.window.showErrorMessage(`Blacksite: ticket sweep failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (result.proposals.length === 0) {
        void vscode.window.showInformationMessage("Blacksite: no new diagnostic or TODO/FIXME ticket proposals found.");
        return;
      }
      const picks = await vscode.window.showQuickPick(
        result.proposals.map((proposal) => ({
          label: proposal.title,
          description: `${proposal.priority} · ${proposal.file}${proposal.line ? `:${proposal.line}` : ""}`,
          detail: `${proposal.source}${proposal.detail ? ` · ${proposal.detail}` : ""}`,
          proposal,
        })),
        {
          title: "Blacksite: propose triage tickets",
          placeHolder: "Select the proposals to file into triage (nothing is accepted automatically)",
          canPickMany: true,
        },
      );
      if (!picks?.length) return;
      let filed = 0;
      for (const pick of picks) {
        const proposal = pick.proposal;
        const saved = tickets.fileTicket({
          title: proposal.title,
          description: `${proposal.source === "diagnostic" ? "Published diagnostic" : "Marker"}${proposal.detail ? `: ${proposal.detail}` : ""}`,
          files: [proposal.file],
          priority: proposal.priority,
          origin: "diagnostic",
          originRef: `sweep:${proposal.key}`,
          status: "triage",
        }, { sessionId: "webview" });
        if ((saved as { ok?: boolean }).ok) filed += 1;
      }
      if (filed > 0) {
        void vscode.window.showInformationMessage(`Blacksite: filed ${filed} triage ticket${filed === 1 ? "" : "s"}.`);
        void vscode.commands.executeCommand("blacksite.tickets.focus");
      }
    }),
  );

  // ── Codebase Map commands ──────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.openMap", () => {
      void vscode.commands.executeCommand("blacksite.map.focus");
    }),
    vscode.commands.registerCommand("blacksite.openMapInEditor", () => {
      graphProvider.openFullPage();
    }),
    vscode.commands.registerCommand("blacksite.rebuildMap", () => {
      graphProvider.refresh();
    }),
    vscode.commands.registerCommand("blacksite.openMapNotes", () => {
      notesTimeline.open();
    }),
  );

  // ── Data workbench commands ────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.openExternalData", () => vscode.commands.executeCommand("blacksite.externalData.focus")),
    vscode.commands.registerCommand("blacksite.openData", () => {
      void vscode.commands.executeCommand("blacksite.data.focus");
    }),
    vscode.commands.registerCommand("blacksite.openPau", () => {
      void vscode.commands.executeCommand("blacksite.pau.focus");
    }),
    vscode.commands.registerCommand("blacksite.refreshData", () => {
      dataProvider.refresh();
    }),
    vscode.commands.registerCommand("blacksite.runQuery", async () => {
      const sql = await vscode.window.showInputBox({
        title: "Blacksite: Run Database Query",
        prompt: "SQL to put on the Data page's Query tab. You run it from there.",
        placeHolder: "SELECT title, message_count FROM core_agent_sessions ORDER BY started_at DESC LIMIT 20",
      });
      if (!sql) return;
      await dataProvider.showQuery({ sql });
    }),
    vscode.commands.registerCommand("blacksite.openSavedQuery", async () => {
      const surface = dataWorkbench.surface;
      if (!surface) {
        vscode.window.showWarningMessage("Blacksite: The database engine is unavailable.");
        return;
      }
      const saved = surface.listSavedQueries();
      if (saved.length === 0) {
        vscode.window.showInformationMessage("Blacksite: No saved queries yet.");
        return;
      }
      const pick = await vscode.window.showQuickPick(
        saved.map((q) => ({ label: q.name, description: q.sql.slice(0, 80), id: q.id })),
        { title: "Open Saved Query", placeHolder: "Select a saved query" },
      );
      if (!pick) return;
      const query = surface.getSavedQuery(pick.id);
      if (query) {
        await dataProvider.showQuery({ sql: query.sql, id: query.id, name: query.name });
      }
    }),
  );

  // ── Code action provider (Fix/Explain in the editor gutter) ─
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { scheme: "file" },
      new BlacksiteCodeActionProvider(),
      { providedCodeActionKinds: BlacksiteCodeActionProvider.providedCodeActionKinds },
    ),
  );

  // ── Commands ───────────────────────────────────────────────

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.openChat", () => {
      void vscode.commands.executeCommand("blacksite.chat.focus");
    }),
    vscode.commands.registerCommand("blacksite.setupToolchains", () => chatProvider?.openProjectSetup()),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.clearChat", () => {
      chatProvider?.clearMessages();
    }),
  );

  /* Chat reads best on the right, opposite the file tree — but VS Code has no contribution
     point for the secondary side bar: `viewsContainers` accepts only `activitybar` and
     `panel`, and moving a view there is a user gesture. So this focuses the view and drives
     the workbench's own move command, falling back to telling the user how to drag it if
     that command isn't present in their VS Code build. */
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.moveChatToRightPanel", async () => {
      await vscode.commands.executeCommand("blacksite.chat.focus");
      const available = new Set(await vscode.commands.getCommands(true));
      const mover = ["workbench.action.moveFocusedViewToSecondarySideBar", "workbench.action.moveFocusedViewToRightSideBar"]
        .find((command) => available.has(command));
      if (!mover) {
        void vscode.window.showInformationMessage(
          "Blacksite: your VS Code build has no command for this. Drag the Blacksite icon from the activity bar onto the right-hand edge of the window instead.",
        );
        return;
      }
      try {
        await vscode.commands.executeCommand(mover);
        await vscode.commands.executeCommand("workbench.action.focusAuxiliaryBar");
      } catch {
        void vscode.window.showInformationMessage(
          "Blacksite: couldn't move it automatically. Drag the Blacksite icon from the activity bar onto the right-hand edge of the window instead.",
        );
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.cancelRun", () => {
      chatProvider?.cancelCurrentRun();
    }),
    vscode.commands.registerCommand("blacksite.showRun", async () => {
      await vscode.commands.executeCommand("blacksite.chat.focus");
      chatProvider?.acknowledgeRun();
    }),
    vscode.commands.registerCommand("blacksite.openRunPreflight", (planId?: string) => {
      if (typeof planId === "string" && planId) void chatProvider?.runs.openPreflight(planId);
    }),
    vscode.commands.registerCommand("blacksite.runCopies", () => chatProvider?.runs.openCopies()),
    vscode.commands.registerCommand("blacksite.pauseRun", () => chatProvider?.planRuns?.pause()),
    vscode.commands.registerCommand("blacksite.resumeRun", () => {
      const outcome = chatProvider?.planRuns?.resume();
      if (outcome && !outcome.ok) void vscode.window.showWarningMessage(`Blacksite: ${outcome.error ?? "The run could not be resumed."}`);
    }),
    vscode.commands.registerCommand("blacksite.stopRun", async () => {
      const runs = chatProvider?.planRuns;
      if (!runs?.active) {
        void vscode.window.showInformationMessage("Blacksite: there is no plan run to stop.");
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        `Stop the plan run "${runs.active.planTitle}"? Work already done stays; the run ends and its approvals are dropped.`,
        { modal: true },
        "Stop run",
      );
      if (choice === "Stop run") runs.stop();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.setApiKey", async () => {
      const provider = await vscode.window.showQuickPick(
        [
          { label: "anthropic", value: "anthropic" },
          { label: "openrouter", value: "openrouter" },
          { label: "openai", value: "openai" },
          { label: "gemini", value: "gemini", description: "Google Gemini API key" },
          { label: "bedrock", value: "bedrock", description: "AWS region + access/secret keys" },
          { label: "github", value: "github" },
          { label: "gitlab", value: "gitlab" },
          { label: "jira", value: "jira" },
          { label: "confluence", value: "confluence" },
          { label: "salesforce", value: "salesforce" },
        ],
        { placeHolder: "Select provider", title: "Blacksite: Set API Key / Credentials" },
      );
      if (!provider) return;
      await secrets.promptForApiKey(provider.value);
    }),
  );

  // ── Agent Plugins ──────────────────────────────────────────
  // A plugin change moves skills and MCP servers at once, so both catalogs refresh together.
  context.subscriptions.push(plugins.onDidChange(() => {
    skills.invalidate();
    skillsProvider.refresh();
    mcpRegistry.notifyPluginsChanged();
  }));
  try {
    const pluginWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspaceRoot, "{.blacksite,.agents}/plugins/**"),
    );
    const onPluginFiles = () => plugins.invalidate();
    pluginWatcher.onDidChange(onPluginFiles);
    pluginWatcher.onDidCreate(onPluginFiles);
    pluginWatcher.onDidDelete(onPluginFiles);
    context.subscriptions.push(pluginWatcher);
  } catch { /* no workspace folder — user plugins still load */ }
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.managePlugins", () => managePlugins(plugins)),
    vscode.commands.registerCommand("blacksite.installPlugin", () => installPluginFromFolder(plugins)),
  );

  // ── Skills ─────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.openSkills", () => {
      void vscode.commands.executeCommand("blacksite.skills.focus");
    }),
    vscode.commands.registerCommand("blacksite.skills.scaffoldFromSelection", () => {
      void skillsProvider.scaffoldFromSelection();
    }),
    vscode.commands.registerCommand("blacksite.skills.copyToWorkspace", async (name?: string) => {
      const target = name ?? (await vscode.window.showQuickPick(
        skills.list().filter((skill) => !skill.managed).map((skill) => ({
          label: skill.name,
          description: skill.location,
          detail: skill.description,
        })),
        { title: "Copy Skill To Workspace", placeHolder: "Pick a built-in or personal skill to fork" },
      ))?.label;
      if (target) await skillsProvider.copyToWorkspace(target);
    }),
  );

  // Explain the current editor selection in chat
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.explainSelection", () => {
      const ctx = getSelectionContext();
      if (!ctx) {
        vscode.window.showWarningMessage("Blacksite: Select some code first.");
        return;
      }
      chatProvider?.injectContext(ctx.text, ctx.label);
      void vscode.commands.executeCommand("blacksite.chat.focus");
    }),
  );

  // Ask about a file — triggered from editor or explorer context menu
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.askAboutFile", (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (!target) {
        vscode.window.showWarningMessage("Blacksite: No file selected.");
        return;
      }
      const ctx = getFileContext(target);
      if (!ctx) {
        vscode.window.showWarningMessage(`Blacksite: Could not read ${path.basename(target.fsPath)}.`);
        return;
      }
      chatProvider?.injectContext(ctx.text, ctx.label);
      void vscode.commands.executeCommand("blacksite.chat.focus");
    }),
  );

  // Fix a specific diagnostic — called from code action, not command palette
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "blacksite.fixDiagnostic",
      async (uri: vscode.Uri, diagnostic: vscode.Diagnostic) => {
        const base = getDiagnosticContext(uri, diagnostic);
        let ctx = base;
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          const startLine = Math.max(0, diagnostic.range.start.line - 3);
          const endLine   = Math.min(doc.lineCount - 1, diagnostic.range.end.line + 3);
          const snippet   = doc.getText(new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length));
          ctx = { ...base, text: `${base.text}\n\n\`\`\`${doc.languageId}\n${snippet}\n\`\`\`` };
        } catch { /* use base ctx */ }
        chatProvider?.injectContext(ctx.text, ctx.label);
        void vscode.commands.executeCommand("blacksite.chat.focus");
      },
    ),
  );

  // MCP server management panel
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.manageApprovals", () =>
      manageSavedApprovals(context.workspaceState, () => runtime.setPolicy(readCommandPolicy(context.workspaceState)))),
    vscode.commands.registerCommand("blacksite.manageMcp", () => {
      McpPanel.show(mcpRegistry);
    }),
    vscode.commands.registerCommand("blacksite.mcp.showLogs", () => mcpLog.show(true)),
    vscode.commands.registerCommand("blacksite.mcp.addFromClipboard", () => addMcpServersFromClipboard(mcpRegistry)),
    vscode.commands.registerCommand("blacksite.mcp.import", () => importMcpServers(mcpRegistry, context, getGraphRoots().map((root) => root.path))),
    vscode.commands.registerCommand("blacksite.mcp.usePrompt", () => useMcpPrompt(mcpRegistry, (text, label) => chatProvider?.injectContext(text, label))),
    vscode.commands.registerCommand("blacksite.mcp.attachResource", () => attachMcpResource(mcpRegistry, (text, label) => chatProvider?.injectContext(text, label))),
  );

  // Clear any problems Blacksite has surfaced into the Problems panel
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.clearProblems", () => {
      diagnostics.clear();
    }),
  );

  // Close the Chromium browser window (the runner re-opens it on next use)
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.closeBrowser", async () => {
      await chatProvider?.closeBrowser();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.showLogs", () => {
      chatProvider?.showLogs();
    }),
    vscode.commands.registerCommand("blacksite.exportLogs", async () => {
      await chatProvider?.exportLogsForSupport();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.compactConversation", async () => {
      await chatProvider?.compactConversation();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.addFileToBaseContext", async (uri?: vscode.Uri) => {
      await baseContextProvider.promptAndAddFile(uri);
    }),
  );

  // Attach a file to the current chat conversation — triggered from editor or explorer context menu
  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.attachFileToChat", async (uri?: vscode.Uri) => {
      await vscode.commands.executeCommand("blacksite.chat.focus");
      await chatProvider?.attachFileFromCommand(uri);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("blacksite.checkForUpdates", async () => {
      await updater.checkForUpdates({ manual: true });
    }),
  );

  // ── File watcher (live workspace context refresh) ──────────
  const watcher = registerFileWatcher(workspaceRoot, () => {
    invalidateWorkspaceContextCache();
  });
  context.subscriptions.push(watcher);

  // ── Checkpoint resume ──────────────────────────────────────
  if (hasCheckpoint(context)) {
    const cp = loadCheckpoint(context);
    if (cp) {
      // Defer until after activation so the webview has time to mount
      setTimeout(() => {
        // This runs outside VS Code's command/request promise chain. Contain a
        // failure here so a bad persisted checkpoint cannot crash the host.
        void chatProvider?.offerCheckpointResume(cp).catch((error) => {
          console.error("Blacksite: checkpoint resume prompt failed", error);
        });
      }, 1500);
    }
  }

  setTimeout(() => {
    // Startup maintenance must never turn into an unhandled rejection.
    void updater.maybeCheckForUpdates().catch((error) => {
      console.error("Blacksite: startup update check failed", error);
    });
  }, 2500);

  // …and keep checking, so a window that stays open for days still sees a release.
  context.subscriptions.push(updater.scheduleUpdateChecks());

  // VS Code's Markdown preview asks contributing extensions for this (package.json declares
  // markdown.markdownItPlugins). It only does anything where VS Code lacks its own Mermaid.
  return { extendMarkdownIt: extendMarkdownItWithMermaid };
}

export function deactivate(): void {
  // Reached only on a clean shutdown; a crashed window never calls it, which is the point.
  chatProvider?.noteCleanShutdown();
  chatProvider = undefined;
}
