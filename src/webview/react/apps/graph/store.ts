/* Map webview store. Single module-level store (one instance per bundle) that
   owns the graph view-model + camera and dispatches the graph provider's
   messages. Subscribed via useSyncExternalStore, mirroring apps/data/store.ts. */

import { useSyncExternalStore } from "react";
import { post, onMessage } from "@/lib/bridge";
import {
  DEFAULT_DISPLAY_OPTIONS,
  DEFAULT_FILTER,
  applyMessage,
  applySavedView,
  collapseAllClusters,
  collapseSymbols,
  exitRunPlayback,
  expandAllClusters,
  initialState,
  normalizeDisplayOptions,
  requestedRunPlaybackWindow,
  seekRunPlayback,
  selectRunPlayback,
  setClusterCollapsed,
  setScope,
  groupIndexFor,
  withDisplayGraph,
  type GraphDisplayOptions,
  type GraphFilter,
  type GraphViewState,
  type SavedView,
} from "@/lib/graph/view-model";
import { isClusterNodeId } from "@/lib/graph/view-model";
import { groupChain, isHierarchyGroupId, owningCodebase, scopeFor, type ScopeMode } from "@/lib/graph/scope";
import type { GroupLevel } from "@/lib/graph/protocol";
import { isGraphHostMessage, type GraphWebviewMessage } from "@/lib/graph/protocol";
import type { Camera } from "@/lib/graph/camera";

export interface GraphStoreState {
  view: GraphViewState;
  camera: Camera;
  /** Bumped by the renderer on camera motion so label overlays re-project. */
  cameraVersion: number;
  pendingSymbolPath: string | null;
  /** Host-requested navigation target (focus_node message) — consumed by
      GraphApp's focus effect, since flying the camera is renderer work. */
  pendingFocusPath: string | null;
  savedViews: SavedView[];
  /** Set by applyView, consumed by GraphApp.tsx's flyTo effect (camera is
      renderer-owned, so restoring it can't happen purely in this store). */
  pendingCameraRestore: Camera | null;
}

const PREF_KEY = "blacksite.map.display";
const CAMERA_KEY = "blacksite.map.camera";
const SAVED_VIEWS_KEY = "blacksite.map.savedViews";

/** Layer/symbol prefs only — deliberately excludes `search`: a lingering
    filter from a past session would silently dim most of a *different*
    browsing session's files with no visible cause. */
function readDisplayPrefs(): Partial<GraphViewState> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PREF_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Pick<GraphViewState, "display" | "symbolsEnabled" | "collapsedClusters" | "filter" | "scope" | "scopeMode">>;
    const scopeMode: ScopeMode | undefined = parsed.scopeMode === "systems" || parsed.scopeMode === "focus" || parsed.scopeMode === "all"
      ? parsed.scopeMode
      : undefined;
    return {
      /* A restored scope is the user's own choice; the landing rule only
         applies to a session with no remembered scope. */
      ...(scopeMode ? {
        scopeMode,
        scope: Array.isArray(parsed.scope) ? parsed.scope.filter((id): id is string => typeof id === "string") : [],
        landingApplied: true,
      } : {}),
      symbolsEnabled: parsed.symbolsEnabled === true,
      display: normalizeDisplayOptions({
        ...DEFAULT_DISPLAY_OPTIONS,
        ...(parsed.display && typeof parsed.display === "object" ? parsed.display : {}),
      }),
      collapsedClusters: Array.isArray(parsed.collapsedClusters)
        ? parsed.collapsedClusters.filter((d): d is string => typeof d === "string")
        : [],
      filter: {
        ...DEFAULT_FILTER,
        ...(parsed.filter && typeof parsed.filter === "object" ? parsed.filter : {}),
      },
    };
  } catch {
    return {};
  }
}

function persistDisplayPrefs(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PREF_KEY, JSON.stringify({
      symbolsEnabled: state.view.symbolsEnabled,
      display: state.view.display,
      collapsedClusters: state.view.collapsedClusters,
      filter: state.view.filter,
      ...(state.view.landingApplied ? { scope: state.view.scope, scopeMode: state.view.scopeMode } : {}),
    }));
  } catch {
    /* Persistence is best-effort inside VS Code webviews. */
  }
}

function readCameraPrefs(): Camera {
  if (typeof window === "undefined") return { cx: 0, cy: 0, zoom: 1 };
  try {
    const parsed = JSON.parse(window.localStorage.getItem(CAMERA_KEY) ?? "null") as Partial<Camera> | null;
    if (!parsed) return { cx: 0, cy: 0, zoom: 1 };
    const cx = Number(parsed.cx);
    const cy = Number(parsed.cy);
    const zoom = Number(parsed.zoom);
    return {
      cx: Number.isFinite(cx) ? cx : 0,
      cy: Number.isFinite(cy) ? cy : 0,
      zoom: Number.isFinite(zoom) && zoom > 0 ? zoom : 1,
    };
  } catch {
    return { cx: 0, cy: 0, zoom: 1 };
  }
}

function persistCameraPrefs(camera: Camera): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CAMERA_KEY, JSON.stringify(camera));
  } catch {
    /* best-effort */
  }
}

function isSavedView(value: unknown): value is SavedView {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<SavedView>;
  return typeof v.id === "string"
    && typeof v.name === "string"
    && typeof v.createdAt === "string"
    && Boolean(v.camera && typeof v.camera === "object")
    && Boolean(v.display && typeof v.display === "object")
    && Boolean(v.filter && typeof v.filter === "object")
    && Array.isArray(v.collapsedClusters);
}

function readSavedViews(): SavedView[] {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(SAVED_VIEWS_KEY) ?? "null") as unknown;
    return Array.isArray(parsed) ? parsed.filter(isSavedView) : [];
  } catch {
    return [];
  }
}

function persistSavedViews(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(state.savedViews));
  } catch {
    /* best-effort */
  }
}

function generateViewId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `view-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The renderer reports camera motion every animation frame (drag, wheel,
    fly-to) — up to ~40/sec. Writing to localStorage synchronously on each one
    was real, avoidable jank during a pan gesture. Trailing-debounce the write
    instead; losing the last <300ms of position on an abrupt close is a fine
    trade for a smooth drag. */
let cameraPersistTimer: ReturnType<typeof setTimeout> | undefined;
function schedulePersistCamera(camera: Camera): void {
  if (cameraPersistTimer) clearTimeout(cameraPersistTimer);
  cameraPersistTimer = setTimeout(() => {
    cameraPersistTimer = undefined;
    persistCameraPrefs(camera);
  }, 300);
}

export const state: GraphStoreState = {
  view: { ...initialState(), ...readDisplayPrefs() },
  camera: readCameraPrefs(),
  cameraVersion: 0,
  pendingSymbolPath: null,
  pendingFocusPath: null,
  savedViews: readSavedViews(),
  pendingCameraRestore: null,
};

let version = 0;
const listeners = new Set<() => void>();
function bump(): void {
  version += 1;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function getSnapshot(): number {
  return version;
}

export function useGraphStore(): GraphStoreState {
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return state;
}

function send(message: GraphWebviewMessage): void {
  post(message);
}

let runWindowRequestSeq = 0;
let pendingRunWindow: { runId: string; from: number; to: number; requestId: number } | null = null;

function windowCovers(
  window: { runId: string; from: number; to: number } | null,
  runId: string,
  desired: { from: number; to: number },
): boolean {
  return Boolean(
    window
    && window.runId === runId
    && window.from <= desired.from
    && window.to >= desired.to,
  );
}

/** Fetch only the decay-sized window needed at the selected clock. Existing
    and in-flight windows are reused so dragging within one window does not
    repeatedly query the host. */
function ensureRunPlaybackWindow(): void {
  const playback = state.view.runPlayback;
  const runId = playback.selectedRunId;
  const desired = requestedRunPlaybackWindow(state.view);
  if (playback.mode !== "playback" || !runId || !desired) return;
  if (windowCovers(playback.window, runId, desired) || windowCovers(pendingRunWindow, runId, desired)) return;
  const requestId = ++runWindowRequestSeq;
  pendingRunWindow = { runId, ...desired, requestId };
  send({ type: "request_run_window", runId, ...desired, requestId });
}

/** Fetch the files of the scoped group that the global render sample dropped,
    once per group per index generation. */
function ensureScopeDetail(): void {
  const view = state.view;
  const target = view.scope[view.scope.length - 1];
  if (!target || !view.hierarchy || view.display.lens !== "files") return;
  if (view.detailGroups.includes(target)) return;
  const group = groupIndexFor(view.hierarchy).byId.get(target);
  if (!group || group.renderedCount >= group.fileCount) return;
  state.view = { ...view, detailGroups: [...view.detailGroups, target] };
  send({ type: "request_scope_detail", groupId: target, level: group.level, key: group.key });
}

let contextRequestSeq = 0;
let contextTimer: ReturnType<typeof setTimeout> | undefined;
/** Runs and references for the selection (inspector Activity/References). */
function scheduleContext(): void {
  if (contextTimer) clearTimeout(contextTimer);
  contextTimer = setTimeout(() => {
    contextTimer = undefined;
    const id = state.view.selectedNodeId;
    if (!id || id.startsWith("ticket:") || id.startsWith("svc:")) return;
    const requestId = ++contextRequestSeq;
    if (isHierarchyGroupId(id)) {
      const group = groupIndexFor(state.view.hierarchy).byId.get(id);
      const level: GroupLevel = group?.level ?? "area";
      send({ type: "request_context", requestId, level, key: group?.key ?? id.slice(1) });
    } else {
      send({ type: "request_context", requestId, path: id });
    }
  }, 180);
}

let searchRequestSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

onMessage((msg) => {
  if (!isGraphHostMessage(msg)) return;
  if (msg.type === "context_state" && msg.requestId !== contextRequestSeq) return;
  if (msg.type === "search_results" && msg.requestId !== searchRequestSeq) return;
  if (msg.type === "focus_node") {
    /* Navigation, not view-model state: hand the target to GraphApp's focus
       effect (the camera is renderer-owned, so the reducer can't fly there). */
    state.pendingFocusPath = msg.path;
    bump();
    return;
  }
  if (
    msg.type === "run_event_window"
    && msg.requestId !== undefined
    && msg.requestId !== runWindowRequestSeq
  ) {
    return;
  }
  if (msg.type === "run_event_window") pendingRunWindow = null;
  state.view = applyMessage(state.view, msg, Date.now());
  if (msg.type === "symbols_state" && state.pendingSymbolPath === msg.path) {
    state.pendingSymbolPath = null;
  }
  if (state.view.needsRefresh) {
    state.view = { ...state.view, needsRefresh: false };
    send({ type: "refresh" });
  }
  if (msg.type === "graph_state" || msg.type === "graph_hierarchy") {
    ensureScopeDetail();
    if (msg.type === "graph_hierarchy") persistDisplayPrefs();
  }
  bump();
  if (msg.type === "run_playback_state" || msg.type === "run_playback_summary") ensureRunPlaybackWindow();
});

export const actions = {
  ready(): void {
    send({ type: "ready" });
  },
  selectRun(runId: string): void {
    const next = selectRunPlayback(state.view, runId);
    if (next === state.view) return;
    runWindowRequestSeq += 1;
    pendingRunWindow = null;
    state.view = next;
    bump();
    send({ type: "select_run", runId });
  },
  seekRun(cursorAt: number): void {
    const next = seekRunPlayback(state.view, cursorAt);
    if (next === state.view) return;
    state.view = next;
    const runId = next.runPlayback.selectedRunId;
    const selectedAt = next.runPlayback.cursorAt;
    bump();
    if (runId && selectedAt !== null) {
      send({ type: "seek_run", runId, cursor: { at: selectedAt } });
      ensureRunPlaybackWindow();
    }
  },
  exitRunPlayback(): void {
    const next = exitRunPlayback(state.view);
    if (next === state.view) return;
    runWindowRequestSeq += 1;
    pendingRunWindow = null;
    state.view = next;
    bump();
    send({ type: "exit_run_playback" });
  },
  rebuildIndex(): void {
    send({ type: "rebuild_index" });
  },
  openFullMap(): void {
    send({ type: "open_full_map" });
  },
  /** Open the Map Notes timeline editor tab, optionally focused on one file
      or folder prefix ("Open in timeline" from the inspector). */
  openNotesTimeline(filter?: { prefix: string; label: string }): void {
    send({ type: "open_notes_timeline", ...(filter ? { filter } : {}) });
  },
  /** Scope into a hierarchy group (codebase, project, area, root). */
  enterGroup(groupId: string): void {
    const scope = scopeFor(groupId, groupIndexFor(state.view.hierarchy));
    if (scope.length === 0) return;
    state.view = setScope(state.view, scope, "focus");
    persistDisplayPrefs();
    ensureScopeDetail();
    bump();
  },
  /** Jump to a breadcrumb entry; null = the whole workspace (Systems when the
      workspace qualifies, otherwise every file). */
  setScopeTo(groupId: string | null): void {
    if (groupId === null) {
      const systems = state.view.hierarchy && state.view.hierarchy.groups.some((g) => g.level === "codebase" || g.level === "root");
      state.view = setScope(state.view, [], systems ? "systems" : "all");
    } else {
      state.view = setScope(state.view, scopeFor(groupId, groupIndexFor(state.view.hierarchy)), "focus");
      ensureScopeDetail();
    }
    persistDisplayPrefs();
    bump();
  },
  /** One level up the breadcrumb. */
  scopeUp(): void {
    const scope = state.view.scope;
    if (scope.length === 0) {
      if (state.view.scopeMode !== "systems") actions.setScopeTo(null);
      return;
    }
    actions.setScopeTo(scope.length > 1 ? scope[scope.length - 2]! : null);
  },
  showAllFiles(): void {
    state.view = setScope(state.view, [], "all");
    persistDisplayPrefs();
    bump();
  },
  setScopeMode(mode: ScopeMode): void {
    state.view = setScope(state.view, mode === "systems" ? [] : state.view.scope, mode);
    persistDisplayPrefs();
    bump();
  },
  /** Scope so a file becomes visible (search pick, reveal, follow-agent). */
  revealInScope(fileId: string): void {
    const view = state.view;
    if (!view.hierarchy || view.displayNodes.some((candidate) => candidate.id === fileId)) return;
    const node = view.nodes.find((candidate) => candidate.id === fileId);
    if (!node) return;
    const index = groupIndexFor(view.hierarchy);
    /* Step into the file's codebase; if the focus budget still folds it, into
       its area — the smallest scope that is guaranteed to draw it. */
    const codebase = owningCodebase(node, index);
    if (codebase) actions.enterGroup(codebase);
    if (!state.view.displayNodes.some((candidate) => candidate.id === fileId)) {
      const chain = groupChain(node, index);
      const area = chain[chain.length - 1];
      if (area) actions.enterGroup(area);
    }
  },
  /** Host-side search over every indexed file (the render sample may not hold
      the match). Debounced; results land in view.corpusSearch. */
  searchCorpus(query: string): void {
    if (searchTimer) clearTimeout(searchTimer);
    const q = query.trim();
    if (q.length < 2) return;
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      searchRequestSeq += 1;
      send({ type: "search_corpus", query: q, requestId: searchRequestSeq });
    }, 220);
  },
  /** Fetch one off-sample file (a corpus search pick) by scoping to its group. */
  revealCorpusFile(fileId: string, dir: string, codebase?: string): void {
    const index = groupIndexFor(state.view.hierarchy);
    const groupId = codebase && index.byId.has(`◈${codebase}`) ? `◈${codebase}` : index.byId.has(`▤${dir}`) ? `▤${dir}` : null;
    state.pendingFocusPath = fileId;
    if (groupId) actions.enterGroup(groupId);
    bump();
  },
  fileTicketForArea(title: string, areas: string[], files: string[] = []): void {
    send({ type: "file_ticket_for_area", title, areas, files });
  },
  openRun(runId: string): void {
    send({ type: "open_run", runId });
  },
  setRespectGitignore(enabled: boolean): void {
    send({ type: "set_respect_gitignore", enabled });
  },
  openTickets(): void {
    send({ type: "open_tickets" });
  },
  /** Consumed by GraphApp.tsx once its focus effect has flown to the target. */
  clearPendingFocus(): void {
    state.pendingFocusPath = null;
    bump();
  },
  /** Set the neighborhood-territory layout mode. The host persists it and
      rebuilds; the new config comes back via graph_config, so we don't mutate
      local state here. */
  setNeighborhoodMode(mode: "auto" | "on" | "off"): void {
    send({ type: "set_neighborhoods", mode });
  },
  openFile(path: string, line?: number): void {
    send({ type: "open_file", path, line });
  },
  /** Double-click / "open" gesture on a node: expand a collapsed cluster's
      super-node in place, or open a real file. */
  activateNode(id: string): void {
    /* A folder the user collapsed by hand expands in place, as before. */
    if (isClusterNodeId(id) && state.view.collapsedClusters.includes(id.slice(1))) {
      state.view = setClusterCollapsed(state.view, id.slice(1), false);
      persistDisplayPrefs();
      bump();
      return;
    }
    /* A group folded by the scope or the focus budget: step into it. */
    if (isHierarchyGroupId(id) && state.view.hierarchy && groupIndexFor(state.view.hierarchy).byId.has(id)) {
      actions.enterGroup(id);
      return;
    }
    if (isClusterNodeId(id)) {
      state.view = setClusterCollapsed(state.view, id.slice(1), false);
      persistDisplayPrefs();
      bump();
      return;
    }
    /* Work-lens ticket nodes are synthetic inspectors, not workspace paths. */
    if (id.startsWith("ticket:")) {
      state.view = { ...state.view, selectedNodeId: id };
      bump();
      return;
    }
    send({ type: "open_file", path: id });
  },
  removeAnnotation(id: string): void {
    send({ type: "remove_annotation", id });
  },
  addAnnotation(from: string, note: string): void {
    send({ type: "add_annotation", from, note });
  },
  setProject(path: string, state: "project" | "not_project" | "detected"): void {
    send({ type: "set_project", path, state });
  },
  makeTicketFromNote(id: string): void {
    send({ type: "make_ticket_from_note", id });
  },
  /** Reveal a language-server extension in the Extensions view for one-click
      install (from the LSP onboarding panel). */
  installExtension(extensionId: string): void {
    send({ type: "install_extension", extensionId });
  },
  /** Turn blacksite.graph.backgroundSymbols on/off (from the LSP onboarding
      panel). The updated value comes back via graph_config, same as
      set_neighborhoods — no local state mutation needed here. */
  setBackgroundSymbols(enabled: boolean): void {
    send({ type: "set_background_symbols", enabled });
  },
  /** Turn blacksite.graph.excludeDotDirectories on/off (from the hidden-files
      note). Same seam as setBackgroundSymbols — the host persists it, rebuilds,
      and the new config returns via graph_config. */
  setExcludeDotDirectories(enabled: boolean): void {
    send({ type: "set_exclude_dot_directories", enabled });
  },
  expandSymbols(path: string): void {
    state.pendingSymbolPath = path;
    bump();
    send({ type: "expand_symbols", path });
  },
  collapseSymbols(path: string): void {
    state.view = collapseSymbols(state.view, path);
    if (state.pendingSymbolPath === path) state.pendingSymbolPath = null;
    bump();
    send({ type: "collapse_symbols", path });
  },
  setSearch(query: string): void {
    state.view = { ...state.view, search: query };
    bump();
  },
  select(nodeId: string | null): void {
    /* Isolate is rooted at the selection; dropping the selection retires it so
       the map doesn't stay mysteriously filtered with nothing selected. */
    const clearIsolate = !nodeId && state.view.filter.isolateDepth > 0;
    const filter = clearIsolate ? { ...state.view.filter, isolateDepth: 0 } : state.view.filter;
    state.view = { ...state.view, selectedNodeId: nodeId, filter, context: nodeId === state.view.selectedNodeId ? state.view.context : null };
    if (clearIsolate) persistDisplayPrefs();
    bump();
    scheduleContext();
  },
  hover(nodeId: string | null): void {
    if (state.view.hoveredNodeId === nodeId) return;
    state.view = { ...state.view, hoveredNodeId: nodeId };
    bump();
  },
  toggleSymbols(): void {
    state.view = { ...state.view, symbolsEnabled: !state.view.symbolsEnabled };
    persistDisplayPrefs();
    bump();
  },
  traceRelationships(path: string): void {
    state.view = {
      ...state.view,
      symbolsEnabled: true,
      display: { ...state.view.display, showRelations: true },
    };
    persistDisplayPrefs();
    state.pendingSymbolPath = path;
    bump();
    send({ type: "expand_symbols", path });
  },
  setDisplay(display: Partial<GraphDisplayOptions>): void {
    const nextDisplay = { ...state.view.display, ...display };
    const lensChanged = display.lens !== undefined && display.lens !== state.view.display.lens;
    /* A file/service selection or isolate is not a meaningful Work-lens query.
       Clear it on lens changes instead of leaving a seemingly empty projection. */
    state.view = withDisplayGraph({
      ...state.view,
      display: nextDisplay,
      selectedNodeId: lensChanged ? null : state.view.selectedNodeId,
      hoveredNodeId: lensChanged ? null : state.view.hoveredNodeId,
      collapsedClusters: nextDisplay.lens === "work" ? [] : state.view.collapsedClusters,
      filter: lensChanged ? { ...state.view.filter, isolateDepth: 0 } : state.view.filter,
    });
    persistDisplayPrefs();
    bump();
  },
  collapseAllClusters(): void {
    state.view = collapseAllClusters(state.view);
    persistDisplayPrefs();
    bump();
  },
  expandAllClusters(): void {
    state.view = expandAllClusters(state.view);
    persistDisplayPrefs();
    bump();
  },
  /** Expand a single collapsed cluster (e.g. clicking its super-node) or
      collapse an expanded one. */
  setClusterCollapsed(dir: string, collapsed: boolean): void {
    state.view = setClusterCollapsed(state.view, dir, collapsed);
    persistDisplayPrefs();
    bump();
  },
  setFilter(filter: Partial<GraphFilter>): void {
    state.view = { ...state.view, filter: { ...state.view.filter, ...filter } };
    persistDisplayPrefs();
    bump();
  },
  toggleLanguage(lang: string): void {
    const langs = state.view.filter.langs.includes(lang)
      ? state.view.filter.langs.filter((l) => l !== lang)
      : [...state.view.filter.langs, lang];
    state.view = { ...state.view, filter: { ...state.view.filter, langs } };
    persistDisplayPrefs();
    bump();
  },
  /** Toggle a functional-role filter chip (test/config/docs/…) — ghosts files
      outside the active roles, same non-destructive contract as languages. */
  toggleRoleFilter(role: string): void {
    const current = state.view.filter.roles ?? [];
    const roles = current.includes(role)
      ? current.filter((r) => r !== role)
      : [...current, role];
    state.view = { ...state.view, filter: { ...state.view.filter, roles } };
    persistDisplayPrefs();
    bump();
  },
  /** Solo/unsolo a folder territory (ghost everything outside filter.dirs). */
  toggleDirFilter(dir: string): void {
    const dirs = state.view.filter.dirs.includes(dir)
      ? state.view.filter.dirs.filter((d) => d !== dir)
      : [...state.view.filter.dirs, dir];
    state.view = { ...state.view, filter: { ...state.view.filter, dirs } };
    persistDisplayPrefs();
    bump();
  },
  /** Transient territory preview from the rail's territory index — the
      renderer lifts that territory's stars while the pointer rests on a row.
      Never persisted (unlike the solo filter above). */
  hoverTerritory(dir: string | null): void {
    if (state.view.hoveredTerritory === dir) return;
    state.view = { ...state.view, hoveredTerritory: dir };
    bump();
  },
  clearFilter(): void {
    state.view = { ...state.view, filter: { ...DEFAULT_FILTER } };
    persistDisplayPrefs();
    bump();
  },
  /** Called by the renderer (rAF-throttled) so HTML overlays track the camera. */
  cameraMoved(camera: Camera): void {
    state.camera = camera;
    state.cameraVersion += 1;
    schedulePersistCamera(camera);
    bump();
  },
  /** Snapshot the current camera + display/filter/collapse state under a name. */
  saveView(name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    const view: SavedView = {
      id: generateViewId(),
      name: trimmed,
      createdAt: new Date().toISOString(),
      camera: state.camera,
      display: state.view.display,
      filter: state.view.filter,
      collapsedClusters: state.view.collapsedClusters,
      scope: state.view.scope,
      scopeMode: state.view.scopeMode,
    };
    state.savedViews = [...state.savedViews, view];
    persistSavedViews();
    bump();
  },
  /** Restore a saved view's display/filter/collapse state immediately; the
      camera flies there via pendingCameraRestore (consumed in GraphApp.tsx). */
  applyView(id: string): void {
    const view = state.savedViews.find((v) => v.id === id);
    if (!view) return;
    state.view = applySavedView(state.view, view);
    state.pendingCameraRestore = view.camera;
    persistDisplayPrefs();
    bump();
  },
  deleteView(id: string): void {
    state.savedViews = state.savedViews.filter((v) => v.id !== id);
    persistSavedViews();
    bump();
  },
  /** Consumed by GraphApp.tsx once its flyTo effect has fired. */
  clearCameraRestore(): void {
    state.pendingCameraRestore = null;
    bump();
  },
};
