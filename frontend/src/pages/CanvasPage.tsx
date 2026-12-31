// language: TypeScript, file: frontend/src/pages/CanvasPage.tsx
// 幕光 Studio 2.0 — 「画布」workspace: dark full-viewport infinite canvas studio with ADX-style hub dial,
// ZZAI-style floating chrome, node graph (text / media / image_gen / video_gen), undo/redo, autosave and polling.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import '../styles/canvas.css';
import { useNavigate, useParams } from 'react-router-dom';
import { ConfirmDialog, Spinner } from '../components/ui';
import { api, del, patch, post, ApiError } from '../api';
import { useApp } from '../context';
import type { Asset, AssetRef, Channel, Generation, ImageGeneration, PromptTemplate } from '../types';
import { assetToRef, mergeRefs, MAX_STUDIO_REFS } from '../components/studio/refMedia';
import CvHub from '../components/canvas/CvHub';
import type { HubSector } from '../components/canvas/CvHub';
import CvTopbar from '../components/canvas/CvTopbar';
import CvToolbar from '../components/canvas/CvToolbar';
import CvZoombar from '../components/canvas/CvZoombar';
import CvSearch from '../components/canvas/CvSearch';
import CvAllFeatures from '../components/canvas/CvAllFeatures';
import type { FeatureKey } from '../components/canvas/CvAllFeatures';
import CvComposer from '../components/canvas/CvComposer';
import CvNode from '../components/canvas/CvNode';
import CvEdges from '../components/canvas/CvEdges';
import CvGroupFrame from '../components/canvas/CvGroupFrame';
import CvSelectionBar from '../components/canvas/CvSelectionBar';
import CvDrawers from '../components/canvas/CvDrawers';
import type { AgentAction } from '../components/canvas/CvDrawers';
import CvAddNode from '../components/canvas/CvAddNode';
import CvEmptyState from '../components/canvas/CvEmptyState';
import type { EmptyAction } from '../components/canvas/CvEmptyState';
import CvMinimap from '../components/canvas/CvMinimap';
import CvShortcuts from '../components/canvas/CvShortcuts';
import { snapMove } from '../components/canvas/cvSnap';
import type { SnapRect } from '../components/canvas/cvSnap';
import CvContextMenu from '../components/canvas/CvContextMenu';
import CvImageToolbar from '../components/canvas/CvImageToolbar';
import CvSplitDialog from '../components/canvas/CvSplitDialog';
import type { ContextMenuItem } from '../components/canvas/CvContextMenu';
import { CvPanoramaViewer } from '../components/canvas/CvPanoramaViewer';
import CvCropDialog from '../components/canvas/CvCropDialog';
import { fetchCanvasAgentStatus, requestCanvasAgent } from '../components/canvas/cvAgent';
import type { AgentChatMessage, AgentToolAction, AgentToolResult, CanvasAgentStatus } from '../components/canvas/cvAgent';
import { ALIGN_LABELS, ALIGN_MODES, canAlign, computeAlign } from '../components/canvas/cvAlign';
import type { AlignMode } from '../components/canvas/cvAlign';
import {
  MAX_PROMPT_LEN, MAX_ZOOM, MEDIA_WIDTH, MIN_ZOOM, TEXT_WIDTH, UNDO_LIMIT,
  autoPickVideoMode, buildNodeComposer, canConnect, checkComposer, clamp, clone, composerModeForNode,
  composerUpstreamRefs, composerWidth, createDefaultComposer, errorMessage,
  estimateNodeHeight, extFromMime, flatModels, imageCredits, isActiveGenStatus, isGenNodeType, isTypingTarget,
  layoutNodes, nodeLabel, nodeToAssetRef, nodeWidth, normalizeDoc, normalizeGenStatus, pickModelDefaults,
  reconcileComposer, serializeDoc, summaryOf, uid, upstreamRefs, videoCredits,
} from '../components/canvas/cvDoc';
import { getNodeHeight } from '../components/canvas/cvNodeMetrics';
import { buildExchangeFile, countDocSummary, downloadExchangeFile, parseCanvasImport } from '../components/canvas/cvExchange';
import type {
  AgentLogEntry, AssetFilterType, CanvasDoc, CanvasEdge, CanvasFull, CanvasGroup, CanvasNode, CanvasNodeType, CanvasSummary, ComposerMode,
  ComposerState, CvTool, DrawerState, GenStatus, HubCounts, SaveState, TempLink, UploadTarget, VideoMode, Viewport,
} from '../components/canvas/cvTypes';

interface Snapshot {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  groups: CanvasGroup[];
}

const LAST_KEY = 'mg_canvas_last';
const HUB_PIN_KEY = 'mg_canvas_hub_pinned';
const SAVE_DEBOUNCE = 1500;
const VIEWPORT_DEBOUNCE = 2000;
const KEEPALIVE_MAX_BYTES = 60000;
const POLL_TIMEOUT_MS = 15000;
const POLL_MAX_FAILS = 5;

function sortCanvases(list: CanvasSummary[]): CanvasSummary[] {
  return [...list].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

function parseTime(s?: string | null): number {
  if (!s) return NaN;
  return Date.parse(String(s).replace(' ', 'T'));
}

function buildSaveBody(title: string, nodes: CanvasNode[], edges: CanvasEdge[], viewport: Viewport, groups: CanvasGroup[]): string {
  return JSON.stringify({ title, data: serializeDoc(nodes, edges, viewport, groups) });
}

// Best-effort persistence when the tab is closing / the page unmounts with unsaved edits.
// Browsers silently reject keepalive requests whose body exceeds 64 KiB, so larger payloads are sent
// as normal requests and the caller keeps the user on the page until the debounced save lands.
// Returns true when the request fits the keepalive quota.
function saveKeepalive(id: string, body: string): boolean {
  const keepalive = new Blob([body]).size <= KEEPALIVE_MAX_BYTES;
  try {
    void fetch(`/api/canvases/${encodeURIComponent(id)}`, {
      method: 'PATCH', credentials: 'include', keepalive,
      headers: { 'Content-Type': 'application/json' }, body,
    }).catch(() => undefined);
    return keepalive;
  } catch {
    return false;
  }
}

export default function CanvasPage() {
  const navigate = useNavigate();
  const { id: routeId } = useParams<{ id: string }>();
  const routeIdRef = useRef(routeId);
  routeIdRef.current = routeId;
  const { user, notify, refreshUser } = useApp();

  // ---------- canvas library ----------
  const [canvases, setCanvases] = useState<CanvasSummary[]>([]);
  const canvasesRef = useRef<CanvasSummary[]>([]);
  canvasesRef.current = canvases;
  const [currentId, setCurrentId] = useState('');
  const currentIdRef = useRef('');
  currentIdRef.current = currentId;
  const [title, setTitle] = useState('画布');
  const titleRef = useRef('画布');
  titleRef.current = title;
  const [booting, setBooting] = useState(true);
  const [loadError, setLoadError] = useState('');
  const loadedRef = useRef(false);
  const creatingRef = useRef(false);

  // ---------- document ----------
  const [nodes, setNodes] = useState<CanvasNode[]>([]);
  const nodesRef = useRef<CanvasNode[]>([]);
  nodesRef.current = nodes;
  const [edges, setEdges] = useState<CanvasEdge[]>([]);
  const edgesRef = useRef<CanvasEdge[]>([]);
  edgesRef.current = edges;
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 });
  const viewportRef = useRef<Viewport>(viewport);
  viewportRef.current = viewport;
  const [showGrid, setShowGrid] = useState(true);

  // ---------- selection / tools ----------
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const selectedEdgeIdRef = useRef<string | null>(null);
  selectedEdgeIdRef.current = selectedEdgeId;
  // Multi-selection: selectedId is always the primary of selectedIds (and is what the composer anchors to).
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const selectedIdsRef = useRef<string[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const selectedGroupIdRef = useRef<string | null>(null);
  const [groups, setGroups] = useState<CanvasGroup[]>([]);
  const groupsRef = useRef<CanvasGroup[]>([]);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);
  const batchRunningRef = useRef(false);
  // Alignment guides shown while dragging (world coordinates), minimap visibility, shortcut sheet, and the in-memory node clipboard.
  const [guides, setGuides] = useState<{ v: number[]; h: number[] }>({ v: [], h: [] });
  const [showMinimap, setShowMinimap] = useState(true);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const clipRef = useRef<{ nodes: CanvasNode[]; edges: CanvasEdge[]; seq: number } | null>(null);
  const [linking, setLinking] = useState(false);
  const [tempLink, setTempLink] = useState<TempLink | null>(null);
  const linkingRef = useRef<string | null>(null);
  const linkMoveRef = useRef<((ev: PointerEvent) => void) | null>(null);
  const linkUpRef = useRef<((ev: PointerEvent) => void) | null>(null);
  const [tool, setTool] = useState<CvTool>('select');
  const toolRef = useRef<CvTool>('select');
  toolRef.current = tool;
  const [spaceHeld, setSpaceHeld] = useState(false);
  const spaceHeldRef = useRef(false);
  const [panning, setPanning] = useState(false);
  const panningRef = useRef(false);

  // ---------- undo / redo ----------
  const undoRef = useRef<Snapshot[]>([]);
  const redoRef = useRef<Snapshot[]>([]);
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);
  const textSessionRef = useRef<{ id: string; pushed: boolean } | null>(null);
  const cascadeRef = useRef(0);

  // ---------- save ----------
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveAt, setSaveAt] = useState<number | null>(null);
  const saveAtRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const saveAgainRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const vpTimerRef = useRef<number | null>(null);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  // ---------- chrome ----------
  const [hubPinned, setHubPinned] = useState<boolean>(() => {
    try { return localStorage.getItem(HUB_PIN_KEY) !== '0'; } catch { return true; }
  });
  const [hubCollapsed, setHubCollapsed] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const addOpenRef = useRef(false);
  addOpenRef.current = addOpen;
  // Double-click on blank canvas → add-node popover pinned at the cursor; the picked node lands on that world point.
  const [quickAdd, setQuickAdd] = useState<{ left: number; top: number } | null>(null);
  const quickAddPosRef = useRef<{ x: number; y: number } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchOpenRef = useRef(false);
  searchOpenRef.current = searchOpen;
  const [allOpen, setAllOpen] = useState(false);
  const allOpenRef = useRef(false);
  allOpenRef.current = allOpen;
  const [clearAsk, setClearAsk] = useState(false);
  const [importAsk, setImportAsk] = useState<{ doc: CanvasDoc; title?: string } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [panoView, setPanoView] = useState<CanvasNode | null>(null);
  const [cropTarget, setCropTarget] = useState<{ nodeId: string; src: string; name: string } | null>(null);
  const [cropBusy, setCropBusy] = useState(false);
  const [splitTarget, setSplitTarget] = useState<{ nodeId: string; src: string; name: string } | null>(null);
  const [imgToolBusy, setImgToolBusy] = useState(false);
  const [agentMessages, setAgentMessages] = useState<AgentChatMessage[]>([]);
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentStatus, setAgentStatus] = useState<CanvasAgentStatus | null>(null);
  const agentBusyRef = useRef(false);
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  const drawerRef = useRef<DrawerState | null>(null);
  drawerRef.current = drawer;
  const drawerNonceRef = useRef(0);

  // ---------- remote data ----------
  const [channels, setChannels] = useState<Channel[]>([]);
  const channelsRef = useRef<Channel[]>([]);
  channelsRef.current = channels;
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const modelsLoadedRef = useRef(false);
  modelsLoadedRef.current = modelsLoaded;
  const [assetsTotal, setAssetsTotal] = useState(0);
  const [templateCount, setTemplateCount] = useState(0);
  const [assetVersion, setAssetVersion] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [busyNodeId, setBusyNodeId] = useState<string | null>(null);

  // ---------- per-node composer drafts (one anchored composer under the selected node) ----------
  const [composers, setComposers] = useState<Record<string, ComposerState>>({});
  const composersRef = useRef<Record<string, ComposerState>>({});
  const applyComposers = useCallback((next: Record<string, ComposerState>) => { composersRef.current = next; setComposers(next); }, []);
  const [submittingIds, setSubmittingIds] = useState<string[]>([]);
  const submittingIdsRef = useRef<Set<string>>(new Set());
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null);
  const [focusSeq, setFocusSeq] = useState(0);
  const [extraHint, setExtraHint] = useState('');

  // ---------- agent log ----------
  const [agentLog, setAgentLog] = useState<AgentLogEntry[]>([]);
  const addAgentLog = (text: string) => setAgentLog((prev) => [{ at: new Date().toISOString(), text }, ...prev].slice(0, 14));

  // ---------- refs for DOM ----------
  const surfaceRef = useRef<HTMLDivElement>(null);
  const pageFileRef = useRef<HTMLInputElement>(null);
  const pollInflightRef = useRef<Set<string>>(new Set());
  const pollFailsRef = useRef<Map<string, number>>(new Map());

  // ======================================================================
  // Stable document mutators
  // ======================================================================
  const applyNodes = useCallback((next: CanvasNode[]) => { nodesRef.current = next; setNodes(next); }, []);
  const applyEdges = useCallback((next: CanvasEdge[]) => { edgesRef.current = next; setEdges(next); }, []);
  const applyGroups = useCallback((next: CanvasGroup[]) => { groupsRef.current = next; setGroups(next); }, []);
  const applyViewport = useCallback((next: Viewport) => { viewportRef.current = next; setViewport(next); }, []);
  const syncHistory = useCallback(() => { setUndoCount(undoRef.current.length); setRedoCount(redoRef.current.length); }, []);
  const pushHistory = useCallback(() => {
    undoRef.current = [...undoRef.current, { nodes: clone(nodesRef.current), edges: clone(edgesRef.current), groups: clone(groupsRef.current) }].slice(-UNDO_LIMIT);
    redoRef.current = [];
    syncHistory();
  }, [syncHistory]);

  const clearSaveTimers = useCallback(() => {
    if (saveTimerRef.current !== null) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
    if (vpTimerRef.current !== null) { window.clearTimeout(vpTimerRef.current); vpTimerRef.current = null; }
  }, []);

  const doSave = useCallback(async (): Promise<boolean> => {
    const id = currentIdRef.current;
    if (!id || !loadedRef.current) return true;
    if (saveTimerRef.current !== null) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
    if (vpTimerRef.current !== null) { window.clearTimeout(vpTimerRef.current); vpTimerRef.current = null; }
    if (savingRef.current) { saveAgainRef.current = true; return false; }
    savingRef.current = true;
    dirtyRef.current = false;
    setSaveState('saving');
    const payload = { title: titleRef.current, data: serializeDoc(nodesRef.current, edgesRef.current, viewportRef.current, groupsRef.current) };
    const savingId = id;
    const stillCurrent = (): boolean => currentIdRef.current === savingId;
    try {
      const res = await patch<{ canvas: CanvasSummary }>(`/canvases/${encodeURIComponent(id)}`, payload);
      if (res?.canvas) {
        const s = res.canvas;
        setCanvases((list) => sortCanvases(list.map((c) => (c.id === s.id ? { ...c, ...s, title: payload.title } : c))));
      }
      savingRef.current = false;
      // A late reply for a canvas that is no longer open must not touch the new canvas's save state.
      if (!stillCurrent()) return true;
      const at = Date.now();
      saveAtRef.current = at;
      setSaveAt(at);
      if (dirtyRef.current || saveAgainRef.current) {
        saveAgainRef.current = false;
        dirtyRef.current = true;
        setSaveState('dirty');
        if (saveTimerRef.current === null && vpTimerRef.current === null) {
          saveTimerRef.current = window.setTimeout(() => { saveTimerRef.current = null; void doSaveRef.current(); }, 400);
        }
      } else {
        setSaveState('saved');
      }
      return true;
    } catch (e) {
      savingRef.current = false;
      if (!stillCurrent()) return false;
      dirtyRef.current = true;
      setSaveState('dirty');
      notifyRef.current(errorMessage(e, '保存画布失败'), 'error');
      return false;
    }
  }, []);
  const doSaveRef = useRef(doSave);
  doSaveRef.current = doSave;

  const markDirty = useCallback((delay: number = SAVE_DEBOUNCE) => {
    if (!loadedRef.current) return;
    dirtyRef.current = true;
    setSaveState('dirty');
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => { saveTimerRef.current = null; void doSaveRef.current(); }, delay);
  }, []);

  const markViewportDirty = useCallback(() => {
    if (!loadedRef.current) return;
    dirtyRef.current = true;
    setSaveState('dirty');
    if (vpTimerRef.current !== null) window.clearTimeout(vpTimerRef.current);
    vpTimerRef.current = window.setTimeout(() => { vpTimerRef.current = null; void doSaveRef.current(); }, VIEWPORT_DEBOUNCE);
  }, []);

  // Resolves true only when every pending edit of the current canvas has reached the server.
  const flushSave = async (): Promise<boolean> => {
    if (!currentIdRef.current || !loadedRef.current) return true;
    if (savingRef.current) {
      saveAgainRef.current = true;
      for (let i = 0; i < 80 && savingRef.current; i++) await new Promise((r) => setTimeout(r, 50));
      if (savingRef.current) return false;
    }
    if (dirtyRef.current) return doSaveRef.current();
    return true;
  };

  // ======================================================================
  // Canvas library operations
  // ======================================================================
  const openSeqRef = useRef(0);
  const openCanvas = async (id: string, opts?: { skipFlush?: boolean }): Promise<void> => {
    const seq = ++openSeqRef.current;
    const hadLoaded = loadedRef.current;
    if (!opts?.skipFlush && loadedRef.current) {
      if (id === currentIdRef.current) return;
      const ok = await flushSave();
      if (!ok) { notifyRef.current('画布仍在保存，请稍后重试', 'info'); return; }
      // A newer open request superseded this one while we were waiting for the save.
      if (seq !== openSeqRef.current) return;
    }
    loadedRef.current = false;
    clearSaveTimers();
    setBooting(true);
    try {
      const res = await api<{ canvas: CanvasFull }>(`/canvases/${encodeURIComponent(id)}`);
      if (seq !== openSeqRef.current) return;
      const c = res.canvas;
      const doc = normalizeDoc(c.data);
      currentIdRef.current = c.id;
      setCurrentId(c.id);
      const t = c.title || '未命名画布';
      titleRef.current = t;
      setTitle(t);
      applyNodes(doc.nodes);
      applyEdges(doc.edges);
      applyGroups(doc.groups);
      applyViewport(doc.viewport);
      undoRef.current = [];
      redoRef.current = [];
      syncHistory();
      textSessionRef.current = null;
      selectedIdRef.current = null; setSelectedId(null);
      selectedIdsRef.current = []; setSelectedIds([]);
      selectedEdgeIdRef.current = null; setSelectedEdgeId(null);
      selectedGroupIdRef.current = null; setSelectedGroupId(null);
      setMarquee(null);
      applyComposers({});
      setPanoView(null);
      setMenu(null);
      setAgentMessages([]);
      agentBusyRef.current = false;
      setAgentBusy(false);
      dirtyRef.current = false; saveAgainRef.current = false;
      setSaveState('saved');
      const parsed = parseTime(c.updatedAt);
      const at = Number.isFinite(parsed) ? parsed : Date.now();
      saveAtRef.current = at; setSaveAt(at);
      try { localStorage.setItem(LAST_KEY, c.id); } catch { /* ignore */ }
      setLoadError('');
      loadedRef.current = true;
      // Keep the address bar in step with the canvas that is actually open (/canvas/:id).
      if (routeIdRef.current !== c.id) navigate(`/canvas/${encodeURIComponent(c.id)}`, { replace: true });
    } catch (e) {
      if (seq !== openSeqRef.current) return;
      // Keep the previously opened canvas saveable when a switch fails; only a failed first boot
      // leaves the editor without a loaded canvas.
      loadedRef.current = hadLoaded;
      const msg = errorMessage(e, '打开画布失败');
      setLoadError(msg);
      notifyRef.current(msg, 'error');
    } finally {
      if (seq === openSeqRef.current) setBooting(false);
    }
  };
  const openCanvasRef = useRef(openCanvas);
  openCanvasRef.current = openCanvas;

  const boot = async (): Promise<void> => {
    setBooting(true);
    setLoadError('');
    try {
      const res = await api<{ canvases: CanvasSummary[] }>('/canvases');
      let list = Array.isArray(res.canvases) ? res.canvases : [];
      if (list.length === 0) {
        const created = await post<{ canvas: CanvasFull }>('/canvases', { title: '默认画布' });
        list = [summaryOf(created.canvas)];
      }
      setCanvases(sortCanvases(list));
      let last = '';
      try { last = localStorage.getItem(LAST_KEY) || ''; } catch { /* ignore */ }
      const wanted = routeIdRef.current || last;
      const pick = list.find((c) => c.id === wanted) || list[0];
      await openCanvasRef.current(pick.id, { skipFlush: true });
    } catch (e) {
      setBooting(false);
      const msg = errorMessage(e, '画布初始化失败');
      setLoadError(msg);
      notifyRef.current(msg, 'error');
    }
  };
  const bootRef = useRef(boot);
  bootRef.current = boot;

  const createCanvas = async (): Promise<void> => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    try {
      if (!(await flushSave())) { notify('画布仍在保存，请稍后重试', 'info'); return; }
      const n = canvasesRef.current.length + 1;
      const nextTitle = `新画布 ${n}`;
      const res = await post<{ canvas: CanvasFull }>('/canvases', { title: nextTitle });
      const sum = summaryOf(res.canvas);
      setCanvases((list) => sortCanvases([sum, ...list.filter((c) => c.id !== sum.id)]));
      await openCanvasRef.current(sum.id, { skipFlush: true });
      addAgentLog(`新建画布「${sum.title}」`);
      notify('已新建画布', 'success');
    } catch (e) {
      notify(errorMessage(e, '新建画布失败'), 'error');
    } finally {
      creatingRef.current = false;
    }
  };

  const renameCanvas = (nextTitle: string): void => {
    const t = nextTitle.trim().slice(0, 60);
    if (!t) { notify('画布名称不能为空', 'error'); return; }
    if (t === titleRef.current) return;
    titleRef.current = t;
    setTitle(t);
    setCanvases((list) => list.map((c) => (c.id === currentIdRef.current ? { ...c, title: t } : c)));
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`重命名为「${t}」`);
  };

  const duplicateCanvas = async (): Promise<void> => {
    const id = currentIdRef.current;
    if (!id) return;
    try {
      if (!(await flushSave())) { notify('画布仍在保存，请稍后重试', 'info'); return; }
      const res = await post<{ canvas: CanvasFull }>(`/canvases/${encodeURIComponent(id)}/duplicate`);
      const sum = summaryOf(res.canvas);
      setCanvases((list) => sortCanvases([sum, ...list.filter((c) => c.id !== sum.id)]));
      await openCanvasRef.current(sum.id, { skipFlush: true });
      addAgentLog(`创建副本「${sum.title}」`);
      notify(`已创建副本「${sum.title}」`, 'success');
    } catch (e) {
      notify(errorMessage(e, '创建副本失败'), 'error');
    }
  };

  const deleteCanvas = async (): Promise<void> => {
    const id = currentIdRef.current;
    if (!id) return;
    // Persist pending edits first; only a confirmed delete is allowed to discard them.
    if (!(await flushSave())) { notify('画布仍在保存，请稍后重试', 'info'); return; }
    clearSaveTimers();
    dirtyRef.current = false; saveAgainRef.current = false;
    loadedRef.current = false;
    try {
      await del(`/canvases/${encodeURIComponent(id)}`);
      const rest = canvasesRef.current.filter((c) => c.id !== id);
      setCanvases(rest);
      try { localStorage.removeItem(LAST_KEY); } catch { /* ignore */ }
      addAgentLog('删除画布');
      notify('已删除画布', 'success');
      if (rest.length > 0) {
        await openCanvasRef.current(rest[0].id, { skipFlush: true });
      } else {
        const created = await post<{ canvas: CanvasFull }>('/canvases', { title: '默认画布' });
        const sum = summaryOf(created.canvas);
        setCanvases([sum]);
        await openCanvasRef.current(sum.id, { skipFlush: true });
      }
    } catch (e) {
      loadedRef.current = true;
      dirtyRef.current = true;
      setSaveState('dirty');
      markDirty(400);
      notify(errorMessage(e, '删除画布失败'), 'error');
    }
  };

  // ======================================================================
  // Mount: boot + remote data + timers + global listeners
  // ======================================================================
  useEffect(() => {
    void bootRef.current();
  }, []);

  useEffect(() => {
    let cancelled = false;
    api<{ channels: Channel[]; defaultChannelId?: number }>('/channels')
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res.channels) ? res.channels : [];
        channelsRef.current = list;
        setChannels(list);
        setModelsLoaded(true);
        // Drafts created before the channel list arrived get re-reconciled against the loaded models.
        const drafts = composersRef.current;
        const keys = Object.keys(drafts);
        if (keys.length > 0) {
          const nextDrafts: Record<string, ComposerState> = {};
          for (const k of keys) nextDrafts[k] = reconcileComposer(drafts[k], list);
          applyComposers(nextDrafts);
        }
      })
      .catch(() => { if (!cancelled) setModelsLoaded(true); });
    api<{ assets: Asset[] }>('/assets')
      .then((res) => { if (!cancelled) setAssetsTotal(Array.isArray(res.assets) ? res.assets.length : 0); })
      .catch(() => undefined);
    api<{ templates: PromptTemplate[] }>('/prompt-templates')
      .then((res) => { if (!cancelled) setTemplateCount(Array.isArray(res.templates) ? res.templates.length : 0); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const flushOnHide = (): void => {
      if (!dirtyRef.current || !loadedRef.current || !currentIdRef.current) return;
      const body = buildSaveBody(titleRef.current, nodesRef.current, edgesRef.current, viewportRef.current, groupsRef.current);
      saveKeepalive(currentIdRef.current, body);
    };
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      if (!dirtyRef.current || !loadedRef.current || !currentIdRef.current) return;
      const body = buildSaveBody(titleRef.current, nodesRef.current, edgesRef.current, viewportRef.current, groupsRef.current);
      if (!saveKeepalive(currentIdRef.current, body)) {
        // Above the keepalive quota: ask the browser to confirm leaving so the regular save can finish.
        e.preventDefault();
        e.returnValue = '';
      }
    };
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden' && dirtyRef.current && loadedRef.current) void doSaveRef.current();
    };
    const onPageHide = (): void => { flushOnHide(); };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      flushOnHide();
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (vpTimerRef.current !== null) window.clearTimeout(vpTimerRef.current);
    };
  }, []);

  // ======================================================================
  // Selection helpers
  // ======================================================================
  const setSelection = (ids: string[], primary: string | null = null): void => {
    const alive = new Set(nodesRef.current.map((n) => n.id));
    const uniq = Array.from(new Set(ids)).filter((id) => alive.has(id));
    const nextPrimary = uniq.length === 0 ? null : (primary && uniq.includes(primary) ? primary : uniq[0]);
    if (selectedIdRef.current !== nextPrimary) setFocusNodeId(null);
    selectedIdRef.current = nextPrimary;
    setSelectedId(nextPrimary);
    selectedIdsRef.current = uniq;
    setSelectedIds(uniq);
    if (uniq.length > 0) {
      selectedEdgeIdRef.current = null;
      setSelectedEdgeId(null);
      selectedGroupIdRef.current = null;
      setSelectedGroupId(null);
    }
  };
  const selectNode = (id: string | null): void => { setSelection(id ? [id] : [], id); };
  const toggleSelectNode = (id: string): void => {
    const cur = selectedIdsRef.current;
    if (cur.includes(id)) {
      const next = cur.filter((x) => x !== id);
      setSelection(next, next[0] ?? null);
    } else {
      setSelection([...cur, id], id);
    }
  };
  const clearSelection = (): void => {
    setSelection([], null);
    selectedEdgeIdRef.current = null;
    setSelectedEdgeId(null);
    selectedGroupIdRef.current = null;
    setSelectedGroupId(null);
  };
  const selectEdge = (id: string | null): void => {
    selectedEdgeIdRef.current = id;
    setSelectedEdgeId(id);
    if (id) {
      selectedIdRef.current = null;
      setSelectedId(null);
      selectedIdsRef.current = [];
      setSelectedIds([]);
      selectedGroupIdRef.current = null;
      setSelectedGroupId(null);
    }
  };
  const selectGroup = (id: string | null): void => {
    selectedGroupIdRef.current = id;
    setSelectedGroupId(id);
    if (id) {
      selectedEdgeIdRef.current = null;
      setSelectedEdgeId(null);
      selectedIdRef.current = null;
      setSelectedId(null);
      selectedIdsRef.current = [];
      setSelectedIds([]);
    }
  };
  // After undo/redo (or any bulk delete) drop selections whose targets no longer exist.
  const pruneSelection = (ns: CanvasNode[], es: CanvasEdge[], gs: CanvasGroup[]): void => {
    const alive = new Set(ns.map((n) => n.id));
    const kept = selectedIdsRef.current.filter((id) => alive.has(id));
    const primary = selectedIdRef.current && alive.has(selectedIdRef.current) ? selectedIdRef.current : (kept[0] ?? null);
    if (primary !== selectedIdRef.current) {
      setFocusNodeId(null);
      selectedIdRef.current = primary;
      setSelectedId(primary);
    }
    if (kept.length !== selectedIdsRef.current.length) {
      selectedIdsRef.current = kept;
      setSelectedIds(kept);
    }
    if (selectedEdgeIdRef.current && !es.some((e) => e.id === selectedEdgeIdRef.current)) {
      selectedEdgeIdRef.current = null; setSelectedEdgeId(null);
    }
    if (selectedGroupIdRef.current && !gs.some((g) => g.id === selectedGroupIdRef.current)) {
      selectedGroupIdRef.current = null; setSelectedGroupId(null);
    }
  };

  // ======================================================================
  // Undo / redo
  // ======================================================================
  const undo = (): void => {
    const stack = undoRef.current;
    if (stack.length === 0) return;
    const prev = stack[stack.length - 1];
    undoRef.current = stack.slice(0, -1);
    redoRef.current = [...redoRef.current, { nodes: clone(nodesRef.current), edges: clone(edgesRef.current), groups: clone(groupsRef.current) }].slice(-UNDO_LIMIT);
    applyNodes(clone(prev.nodes));
    applyEdges(clone(prev.edges));
    applyGroups(clone(prev.groups || []));
    pruneSelection(prev.nodes, prev.edges, prev.groups || []);
    textSessionRef.current = null;
    syncHistory();
    markDirty(SAVE_DEBOUNCE);
  };

  const redo = (): void => {
    const stack = redoRef.current;
    if (stack.length === 0) return;
    const next = stack[stack.length - 1];
    redoRef.current = stack.slice(0, -1);
    undoRef.current = [...undoRef.current, { nodes: clone(nodesRef.current), edges: clone(edgesRef.current), groups: clone(groupsRef.current) }].slice(-UNDO_LIMIT);
    applyNodes(clone(next.nodes));
    applyEdges(clone(next.edges));
    applyGroups(clone(next.groups || []));
    pruneSelection(next.nodes, next.edges, next.groups || []);
    textSessionRef.current = null;
    syncHistory();
    markDirty(SAVE_DEBOUNCE);
  };

  // ======================================================================
  // Node placement
  // ======================================================================
  const visibleArea = () => {
    const w = window.innerWidth, h = window.innerHeight;
    const drawerOpen = drawerRef.current !== null;
    const left = 92;
    const right = w - (drawerOpen ? 368 : 24);
    const top = 84;
    const bottom = h - 224;
    return { left, right, top, bottom, width: Math.max(220, right - left), height: Math.max(160, bottom - top) };
  };
  const visibleCenterWorld = () => {
    const vp = viewportRef.current;
    const a = visibleArea();
    const sx = (a.left + a.right) / 2;
    const sy = (a.top + a.bottom) / 2;
    return { x: (sx - vp.x) / vp.zoom, y: (sy - vp.y) / vp.zoom };
  };
  const nextNodePos = (width: number, height = 200, at?: { x: number; y: number } | null) => {
    // Saved boards may already hold nodes where the cascade lands, so step past any occupied slot.
    const occupied = (px: number, py: number) => nodesRef.current.some((n) => Math.abs(n.x - px) < 48 && Math.abs(n.y - py) < 48);
    if (at) {
      // Double-click placement: centre the new node on the clicked world point, nudging off any occupied slot.
      let x = Math.round(at.x - width / 2);
      let y = Math.round(at.y - height / 2);
      for (let step = 0; step < 24 && occupied(x, y); step++) { x += 40; y += 40; }
      return { x, y };
    }
    const c = visibleCenterWorld();
    const k = cascadeRef.current++ % 8;
    let x = Math.round(c.x - width / 2 + k * 32);
    let y = Math.round(c.y - height / 2 + k * 32);
    for (let step = 0; step < 24 && occupied(x, y); step++) { x += 40; y += 40; }
    return { x, y };
  };

  // ======================================================================
  // Mutations: add / delete / duplicate / text
  // ======================================================================
  const addTextNode = (text = '', nodeTitle?: string, at?: { x: number; y: number } | null): CanvasNode => {
    pushHistory();
    const node: CanvasNode = { id: uid('txt'), type: 'text', ...nextNodePos(TEXT_WIDTH, 170, at), text, ...(nodeTitle ? { title: nodeTitle } : {}) };
    applyNodes([...nodesRef.current, node]);
    selectNode(node.id);
    markDirty(SAVE_DEBOUNCE);
    addAgentLog('添加文本节点');
    return node;
  };

  const addMediaNodeFromAsset = (asset: Asset): CanvasNode => {
    const type: CanvasNodeType = asset.type === 'video' ? 'video' : asset.type === 'audio' ? 'audio' : 'image';
    const prefix = type === 'image' ? 'img' : type === 'video' ? 'vid' : 'aud';
    pushHistory();
    const node: CanvasNode = {
      id: uid(prefix), type, ...nextNodePos(MEDIA_WIDTH, 220),
      assetId: asset.id, url: asset.filePath, name: asset.name, mediaType: asset.type, category: asset.category,
      size: asset.size, width: asset.width ?? undefined, height: asset.height ?? undefined,
      thumbPath: asset.thumbPath || '', mime: asset.mime,
    };
    applyNodes([...nodesRef.current, node]);
    selectNode(node.id);
    markDirty(SAVE_DEBOUNCE);
    return node;
  };

  const deleteNodes = (ids: string[], opts?: { silent?: boolean }): void => {
    const idSet = new Set(ids);
    const targets = nodesRef.current.filter((n) => idSet.has(n.id));
    if (targets.length === 0) return;
    pushHistory();
    applyNodes(nodesRef.current.filter((n) => !idSet.has(n.id)));
    applyEdges(edgesRef.current.filter((e) => !idSet.has(e.from) && !idSet.has(e.to)));
    if (groupsRef.current.some((g) => g.memberIds.some((m) => idSet.has(m)))) {
      const kept = groupsRef.current
        .map((g) => ({ ...g, memberIds: g.memberIds.filter((m) => !idSet.has(m)) }))
        .filter((g) => g.memberIds.length > 0);
      applyGroups(kept);
    }
    if (linkingRef.current && idSet.has(linkingRef.current)) cancelLink();
    const drafts = { ...composersRef.current };
    let draftsChanged = false;
    for (const id of ids) { if (drafts[id]) { delete drafts[id]; draftsChanged = true; } }
    if (draftsChanged) applyComposers(drafts);
    pruneSelection(nodesRef.current, edgesRef.current, groupsRef.current);
    markDirty(SAVE_DEBOUNCE);
    if (!opts?.silent) {
      addAgentLog(targets.length === 1 ? `删除${nodeLabel(targets[0].type)}节点` : `删除 ${targets.length} 个节点`);
    }
  };
  const deleteNode = (id: string): void => { deleteNodes([id]); };

  const deleteGroup = (gid: string): void => {
    const g = groupsRef.current.find((x) => x.id === gid);
    if (!g) return;
    if (selectedGroupIdRef.current === gid) { selectedGroupIdRef.current = null; setSelectedGroupId(null); }
    deleteNodes(g.memberIds);
  };

  const groupSelected = (): void => {
    const ids = selectedIdsRef.current.filter((id) => nodesRef.current.some((n) => n.id === id));
    if (ids.length < 2) { notify('请先按住 Ctrl 点击或框选至少 2 个节点再打组', 'info'); return; }
    pushHistory();
    const usedTitles = new Set(groupsRef.current.map((g) => g.title));
    let n = groupsRef.current.length + 1;
    while (usedTitles.has(`分组 ${n}`)) n += 1;
    const id = uid('grp');
    const next: CanvasGroup[] = [
      ...groupsRef.current
        .map((g) => ({ ...g, memberIds: g.memberIds.filter((m) => !ids.includes(m)) }))
        .filter((g) => g.memberIds.length > 0),
      { id, title: `分组 ${n}`, memberIds: ids },
    ];
    applyGroups(next);
    // A group selection is exclusive: clear node selection and hand focus to the new frame.
    setSelection([], null);
    selectedGroupIdRef.current = id;
    setSelectedGroupId(id);
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`打组 ${ids.length} 个节点`);
    notify('已打组，拖动分组标题可整体移动', 'success');
  };

  const ungroupGroup = (gid: string): void => {
    if (!groupsRef.current.some((g) => g.id === gid)) return;
    pushHistory();
    applyGroups(groupsRef.current.filter((g) => g.id !== gid));
    if (selectedGroupIdRef.current === gid) { selectedGroupIdRef.current = null; setSelectedGroupId(null); }
    markDirty(SAVE_DEBOUNCE);
    addAgentLog('取消编组');
  };

  const deleteEdge = (id: string): void => {
    if (!edgesRef.current.some((e) => e.id === id)) return;
    pushHistory();
    applyEdges(edgesRef.current.filter((e) => e.id !== id));
    if (selectedEdgeIdRef.current === id) { selectedEdgeIdRef.current = null; setSelectedEdgeId(null); }
    markDirty(SAVE_DEBOUNCE);
    addAgentLog('删除连线');
  };

  const makeCopyNode = (src: CanvasNode, x: number, y: number): CanvasNode => {
    if (isGenNodeType(src.type)) {
      return {
        ...clone(src), id: uid(src.type === 'image_gen' ? 'imgg' : 'vidg'), x, y,
        genId: undefined, genStatus: 'draft', genProgress: 0, genStage: '', genError: undefined,
        imageUrl: undefined, videoUrl: undefined, thumbUrl: undefined, assetId: undefined, name: undefined, createdAt: undefined,
      };
    }
    const prefix = src.type === 'text' ? 'txt' : src.type === 'image' ? 'img' : src.type === 'video' ? 'vid' : 'aud';
    return { ...clone(src), id: uid(prefix), x, y };
  };

  const duplicateNode = (id: string): void => {
    const src = nodesRef.current.find((n) => n.id === id);
    if (!src) return;
    pushHistory();
    const copy = makeCopyNode(src, src.x + 40, src.y + 40);
    applyNodes([...nodesRef.current, copy]);
    selectNode(copy.id);
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`复制${nodeLabel(src.type)}节点`);
  };

  // In-memory clipboard for nodes (+ edges between copied nodes); Ctrl+C / Ctrl+V / Ctrl+D.
  const copySelected = (silent = false): boolean => {
    const picked = new Set(selectedIdsRef.current);
    const pickedNodes = nodesRef.current.filter((n) => picked.has(n.id));
    if (pickedNodes.length === 0) return false;
    const pickedEdges = edgesRef.current.filter((e) => picked.has(e.from) && picked.has(e.to));
    clipRef.current = { nodes: pickedNodes.map((n) => clone(n)), edges: pickedEdges.map((e) => clone(e)), seq: 0 };
    if (!silent) addAgentLog(`复制 ${pickedNodes.length} 个节点`);
    return true;
  };
  const pasteClipboard = (): boolean => {
    const clip = clipRef.current;
    if (!clip || clip.nodes.length === 0) return false;
    pushHistory();
    clip.seq += 1;
    const off = 28 * clip.seq;
    const idMap = new Map<string, string>();
    const copies = clip.nodes.map((n) => {
      const c = makeCopyNode(n, Math.round(n.x + off), Math.round(n.y + off));
      idMap.set(n.id, c.id);
      return c;
    });
    const newEdges: CanvasEdge[] = [];
    for (const e of clip.edges) {
      const from = idMap.get(e.from), to = idMap.get(e.to);
      if (from && to) newEdges.push({ id: uid('edge'), from, to });
    }
    applyNodes([...nodesRef.current, ...copies]);
    if (newEdges.length) applyEdges([...edgesRef.current, ...newEdges]);
    setSelection(copies.map((c) => c.id), copies[0]?.id ?? null);
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`粘贴 ${copies.length} 个节点${newEdges.length ? `、${newEdges.length} 条连线` : ''}`);
    return true;
  };

  const onTextFocus = (id: string): void => {
    textSessionRef.current = { id, pushed: false };
  };
  const onTextChange = (id: string, text: string): void => {
    const s = textSessionRef.current;
    if (!s || s.id !== id || !s.pushed) {
      pushHistory();
      textSessionRef.current = { id, pushed: true };
    }
    applyNodes(nodesRef.current.map((n) => (n.id === id ? { ...n, text } : n)));
    markDirty(SAVE_DEBOUNCE);
  };

  const clearCanvas = (): void => {
    if (nodesRef.current.length === 0 && edgesRef.current.length === 0 && groupsRef.current.length === 0) { notify('画布已经是空的', 'info'); return; }
    pushHistory();
    applyNodes([]);
    applyEdges([]);
    applyGroups([]);
    clearSelection();
    textSessionRef.current = null;
    applyComposers({});
    markDirty(SAVE_DEBOUNCE);
    addAgentLog('清空画布');
    notify('已清空画布，可通过撤销恢复', 'success');
  };

  const runLayout = (): void => {
    if (nodesRef.current.length === 0) { notify('画布上还没有节点', 'info'); return; }
    pushHistory();
    applyNodes(layoutNodes(nodesRef.current, edgesRef.current));
    markDirty(SAVE_DEBOUNCE);
    addAgentLog('自动整理画布');
    notify('已按连线关系从左到右整理节点', 'success');
  };

  // ======================================================================
  // Viewport: pan / zoom / fit
  // ======================================================================
  const zoomAtCenter = (factor: number): void => {
    const vp = viewportRef.current;
    const z = clamp(vp.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    if (z === vp.zoom) return;
    const w = window.innerWidth, h = window.innerHeight;
    const cx = w / 2, cy = Math.max(160, (h - 200) / 2);
    const wx = (cx - vp.x) / vp.zoom, wy = (cy - vp.y) / vp.zoom;
    applyViewport({ x: cx - wx * z, y: cy - wy * z, zoom: z });
    markViewportDirty();
  };
  const zoomTo = (target: number): void => {
    const vp = viewportRef.current;
    const z = clamp(target, MIN_ZOOM, MAX_ZOOM);
    if (z === vp.zoom) return;
    zoomAtCenter(z / vp.zoom);
  };
  // Center the viewport on a world point (minimap click / drag).
  const jumpToWorld = (wx: number, wy: number): void => {
    const vp = viewportRef.current;
    const cx = window.innerWidth / 2, cy = window.innerHeight / 2;
    applyViewport({ x: cx - wx * vp.zoom, y: cy - wy * vp.zoom, zoom: vp.zoom });
    markViewportDirty();
  };
  const fitView = (silent = false): void => {
    const list = nodesRef.current;
    const a = visibleArea();
    if (list.length === 0) {
      applyViewport({ x: a.left + a.width / 2, y: a.top + a.height / 2, zoom: 1 });
      markViewportDirty();
      if (!silent) notify('画布为空，已重置视图', 'info');
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of list) {
      const nw = nodeWidth(n.type);
      const nh = estimateNodeHeight(n);
      minX = Math.min(minX, n.x); minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + nw); maxY = Math.max(maxY, n.y + nh);
    }
    const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);
    const pad = 80;
    const zoom = clamp(Math.min(a.width / (bw + pad * 2), a.height / (bh + pad * 2)), MIN_ZOOM, 1.5);
    const vx = a.left + (a.width - bw * zoom) / 2 - minX * zoom;
    const vy = a.top + (a.height - bh * zoom) / 2 - minY * zoom;
    applyViewport({ x: vx, y: vy, zoom });
    markViewportDirty();
    if (!silent) addAgentLog('适配视图');
  };

  const centerOnNode = (id: string): void => {
    const n = nodesRef.current.find((x) => x.id === id);
    setSearchOpen(false);
    if (!n) return;
    const vp = viewportRef.current;
    const a = visibleArea();
    const zoom = clamp(Math.max(vp.zoom, 0.9), MIN_ZOOM, MAX_ZOOM);
    const cx = (a.left + a.right) / 2, cy = (a.top + a.bottom) / 2;
    const nw = nodeWidth(n.type), nh = estimateNodeHeight(n);
    applyViewport({ x: cx - (n.x + nw / 2) * zoom, y: cy - (n.y + nh / 2) * zoom, zoom });
    markViewportDirty();
    selectNode(id);
    addAgentLog(`定位到${nodeLabel(n.type)}节点`);
  };

  // Wheel zoom: native non-passive listener on the surface so the page never scrolls / browser zooms.
  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // Composer (prompt textarea, mention list, selects) keeps native wheel scrolling.
      const target = e.target as Element | null;
      if (target && typeof target.closest === 'function' && target.closest('.cv-composer-anchor')) return;
      e.preventDefault();
      if (allOpenRef.current) return;
      const vp = viewportRef.current;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left, py = e.clientY - rect.top;
      const factor = Math.exp(-e.deltaY * 0.0015);
      const nextZoom = clamp(vp.zoom * factor, MIN_ZOOM, MAX_ZOOM);
      if (nextZoom === vp.zoom) return;
      const wx = (px - vp.x) / vp.zoom, wy = (py - vp.y) / vp.zoom;
      const next = { x: px - wx * nextZoom, y: py - wy * nextZoom, zoom: nextZoom };
      viewportRef.current = next;
      setViewport(next);
      if (!loadedRef.current) return;
      dirtyRef.current = true;
      setSaveState('dirty');
      if (vpTimerRef.current !== null) window.clearTimeout(vpTimerRef.current);
      vpTimerRef.current = window.setTimeout(() => { vpTimerRef.current = null; void doSaveRef.current(); }, VIEWPORT_DEBOUNCE);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // ======================================================================
  // Pointer interactions: pan / node drag / link
  // ======================================================================
  const onSurfacePointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button === 2) return;
    const target = e.target as HTMLElement;
    const onNode = Boolean(target.closest('.cv-node'));
    const onEdgeHit = Boolean(target.closest('.cv-edge-hit'));
    const onEdgeDel = Boolean(target.closest('.cv-edge-del'));
    const space = spaceHeldRef.current;
    const hand = toolRef.current === 'hand';
    const middle = e.button === 1;
    const backgroundLeft = e.button === 0 && !onNode && !onEdgeHit && !onEdgeDel && toolRef.current === 'select';
    // Ctrl/Cmd + drag on empty canvas → marquee selection (adds to the current node selection).
    if ((e.ctrlKey || e.metaKey) && backgroundLeft && !space) {
      e.preventDefault();
      const rect0 = surfaceRef.current?.getBoundingClientRect();
      const left0 = rect0?.left ?? 0, top0 = rect0?.top ?? 0;
      const vp0 = viewportRef.current;
      const wx0 = (e.clientX - left0 - vp0.x) / vp0.zoom;
      const wy0 = (e.clientY - top0 - vp0.y) / vp0.zoom;
      const baseSelection = [...selectedIdsRef.current];
      const basePrimary = selectedIdRef.current;
      let moved = false;
      const onMove = (ev: PointerEvent) => {
        const vp = viewportRef.current;
        const rect = surfaceRef.current?.getBoundingClientRect();
        const left = rect?.left ?? 0, top = rect?.top ?? 0;
        const wx = (ev.clientX - left - vp.x) / vp.zoom;
        const wy = (ev.clientY - top - vp.y) / vp.zoom;
        if (!moved && Math.hypot(wx - wx0, wy - wy0) * vp.zoom < 3) return;
        moved = true;
        const bx = Math.min(wx0, wx), by = Math.min(wy0, wy);
        const bw = Math.abs(wx - wx0), bh = Math.abs(wy - wy0);
        setMarquee({ x: bx, y: by, w: bw, h: bh });
        const hits = nodesRef.current.filter((n) => {
          const nw = nodeWidth(n.type), nh = getNodeHeight(n.id) ?? estimateNodeHeight(n);
          return n.x < bx + bw && n.x + nw > bx && n.y < by + bh && n.y + nh > by;
        }).map((n) => n.id);
        const merged = Array.from(new Set([...baseSelection, ...hits]));
        const primary = basePrimary && merged.includes(basePrimary) ? basePrimary : (hits[hits.length - 1] ?? basePrimary);
        setSelection(merged, primary);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        setMarquee(null);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      return;
    }
    if (!(middle || space || hand || backgroundLeft)) return;
    e.preventDefault();
    const startX = e.clientX, startY = e.clientY;
    const startVp = viewportRef.current;
    const deselectOnClick = backgroundLeft && !space && !middle;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      if (!moved) { moved = true; panningRef.current = true; setPanning(true); }
      applyViewport({ x: startVp.x + dx, y: startVp.y + dy, zoom: startVp.zoom });
      markViewportDirty();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      panningRef.current = false;
      setPanning(false);
      if (!moved && deselectOnClick) {
        clearSelection();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const startNodeDrag = (e: ReactPointerEvent<HTMLDivElement>, id: string): void => {
    if (e.button !== 0) return;
    e.stopPropagation();
    // Ctrl/Cmd + click toggles membership in the multi-selection without starting a drag.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      toggleSelectNode(id);
      return;
    }
    const t = e.target as HTMLElement;
    if (t.closest('button, textarea, input, a, video, audio, [data-no-drag]')) {
      // Interactive controls keep focus/typing, but clicking inside a node still targets that node.
      if (selectedIdsRef.current.length > 1 || selectedIdRef.current !== id) selectNode(id);
      return;
    }
    const node = nodesRef.current.find((n) => n.id === id);
    if (!node) return;
    e.preventDefault();
    const wasMulti = selectedIdsRef.current.length > 1 && selectedIdsRef.current.includes(id);
    if (!wasMulti) selectNode(id);
    const movingIds = wasMulti ? selectedIdsRef.current : [id];
    const origins = new Map(nodesRef.current.filter((n) => movingIds.includes(n.id)).map((n) => [n.id, { x: n.x, y: n.y }]));
    const snapOf = (n: CanvasNode): SnapRect => ({ x: n.x, y: n.y, w: nodeWidth(n.type), h: getNodeHeight(n.id) ?? estimateNodeHeight(n) });
    const box = nodesRef.current.filter((n) => movingIds.includes(n.id)).map(snapOf);
    const bx = Math.min(...box.map((b) => b.x)), by = Math.min(...box.map((b) => b.y));
    const origBox = { x: bx, y: by, w: Math.max(...box.map((b) => b.x + b.w)) - bx, h: Math.max(...box.map((b) => b.y + b.h)) - by };
    const statics: SnapRect[] = nodesRef.current.filter((n) => !movingIds.includes(n.id)).map(snapOf);
    const startX = e.clientX, startY = e.clientY;
    const zoom = viewportRef.current.zoom || 1;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom, dy = (ev.clientY - startY) / zoom;
      if (!moved && Math.hypot(dx, dy) * zoom < 3) return;
      if (!moved) { moved = true; pushHistory(); }
      let sx = 0, sy = 0;
      if (!ev.altKey && statics.length > 0) {
        const snap = snapMove({ x: origBox.x + dx, y: origBox.y + dy, w: origBox.w, h: origBox.h }, statics, 6 / zoom);
        sx = snap.dx; sy = snap.dy;
        setGuides((cur) => (cur.v.length === snap.v.length && cur.h.length === snap.h.length && cur.v.every((v, i) => v === snap.v[i]) && cur.h.every((v, i) => v === snap.h[i]) ? cur : { v: snap.v, h: snap.h }));
      } else {
        setGuides((cur) => (cur.v.length || cur.h.length ? { v: [], h: [] } : cur));
      }
      applyNodes(nodesRef.current.map((n) => {
        const o = origins.get(n.id);
        if (!o) return n;
        const nx = o.x + dx + sx, ny = o.y + dy + sy;
        return { ...n, x: sx ? nx : Math.round(nx), y: sy ? ny : Math.round(ny) };
      }));
      markDirty(SAVE_DEBOUNCE);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (moved) setGuides((cur) => (cur.v.length || cur.h.length ? { v: [], h: [] } : cur));
      // A plain click on one member of a multi-selection collapses the selection to that node.
      if (!moved && wasMulti) selectNode(id);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const startGroupDrag = (e: ReactPointerEvent<HTMLDivElement>, gid: string): void => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (t.closest('button, [data-no-drag]')) return;
    const g = groupsRef.current.find((x) => x.id === gid);
    if (!g) return;
    e.preventDefault();
    e.stopPropagation();
    selectGroup(gid);
    const memberIds = g.memberIds;
    const origins = new Map(nodesRef.current.filter((n) => memberIds.includes(n.id)).map((n) => [n.id, { x: n.x, y: n.y }]));
    const snapOf = (n: CanvasNode): SnapRect => ({ x: n.x, y: n.y, w: nodeWidth(n.type), h: getNodeHeight(n.id) ?? estimateNodeHeight(n) });
    const box = nodesRef.current.filter((n) => memberIds.includes(n.id)).map(snapOf);
    const bx = box.length ? Math.min(...box.map((b) => b.x)) : 0, by = box.length ? Math.min(...box.map((b) => b.y)) : 0;
    const origBox = box.length ? { x: bx, y: by, w: Math.max(...box.map((b) => b.x + b.w)) - bx, h: Math.max(...box.map((b) => b.y + b.h)) - by } : null;
    const statics: SnapRect[] = nodesRef.current.filter((n) => !memberIds.includes(n.id)).map(snapOf);
    const startX = e.clientX, startY = e.clientY;
    const zoom = viewportRef.current.zoom || 1;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom, dy = (ev.clientY - startY) / zoom;
      if (!moved && Math.hypot(dx, dy) * zoom < 3) return;
      if (!moved) { moved = true; pushHistory(); }
      let sx = 0, sy = 0;
      if (!ev.altKey && origBox && statics.length > 0) {
        const snap = snapMove({ x: origBox.x + dx, y: origBox.y + dy, w: origBox.w, h: origBox.h }, statics, 6 / zoom);
        sx = snap.dx; sy = snap.dy;
        setGuides((cur) => (cur.v.length === snap.v.length && cur.h.length === snap.h.length && cur.v.every((v, i) => v === snap.v[i]) && cur.h.every((v, i) => v === snap.h[i]) ? cur : { v: snap.v, h: snap.h }));
      } else {
        setGuides((cur) => (cur.v.length || cur.h.length ? { v: [], h: [] } : cur));
      }
      applyNodes(nodesRef.current.map((n) => {
        const o = origins.get(n.id);
        if (!o) return n;
        const nx = o.x + dx + sx, ny = o.y + dy + sy;
        return { ...n, x: sx ? nx : Math.round(nx), y: sy ? ny : Math.round(ny) };
      }));
      markDirty(SAVE_DEBOUNCE);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (moved) setGuides((cur) => (cur.v.length || cur.h.length ? { v: [], h: [] } : cur));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const removeLinkListeners = (): void => {
    if (linkMoveRef.current) { window.removeEventListener('pointermove', linkMoveRef.current); linkMoveRef.current = null; }
    if (linkUpRef.current) {
      window.removeEventListener('pointerup', linkUpRef.current);
      window.removeEventListener('pointercancel', linkUpRef.current);
      linkUpRef.current = null;
    }
  };
  const cancelLink = (): void => {
    removeLinkListeners();
    linkingRef.current = null;
    setLinking(false);
    setTempLink(null);
  };

  const startLink = (e: ReactPointerEvent<HTMLDivElement>, id: string): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    selectNode(id);
    removeLinkListeners();
    linkingRef.current = id;
    setLinking(true);
    const toWorld = (clientX: number, clientY: number) => {
      const vp = viewportRef.current;
      const rect = surfaceRef.current?.getBoundingClientRect();
      const left = rect?.left ?? 0, top = rect?.top ?? 0;
      return { x: (clientX - left - vp.x) / vp.zoom, y: (clientY - top - vp.y) / vp.zoom };
    };
    const p0 = toWorld(e.clientX, e.clientY);
    setTempLink({ from: id, x: p0.x, y: p0.y });
    const onMove = (ev: PointerEvent) => {
      const p = toWorld(ev.clientX, ev.clientY);
      setTempLink({ from: id, x: p.x, y: p.y });
    };
    const onUp = (ev: PointerEvent) => {
      const p = toWorld(ev.clientX, ev.clientY);
      removeLinkListeners();
      linkingRef.current = null;
      setLinking(false);
      setTempLink(null);
      const list = nodesRef.current;
      let hit: CanvasNode | null = null;
      for (let i = list.length - 1; i >= 0; i--) {
        const n = list[i];
        if (n.id === id) continue;
        const nw = nodeWidth(n.type), nh = getNodeHeight(n.id) ?? estimateNodeHeight(n);
        if (p.x >= n.x && p.x <= n.x + nw && p.y >= n.y && p.y <= n.y + nh) { hit = n; break; }
      }
      if (!hit) return;
      const check = canConnect(edgesRef.current, id, hit.id);
      if (!check.ok) {
        if (check.reason === 'cycle') notify('不能形成循环连接', 'error');
        else if (check.reason === 'duplicate') notify('这两个节点已经连接', 'info');
        return;
      }
      pushHistory();
      applyEdges([...edgesRef.current, { id: uid('edge'), from: id, to: hit.id }]);
      markDirty(SAVE_DEBOUNCE);
      addAgentLog(`连接 ${nodeLabel(list.find((n) => n.id === id)?.type || 'text')} → ${nodeLabel(hit.type)}`);
    };
    linkMoveRef.current = onMove;
    linkUpRef.current = onUp;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };
  const cancelLinkRef = useRef(cancelLink);
  cancelLinkRef.current = cancelLink;

  // ======================================================================
  // Composer helpers (per-node drafts anchored under the selected node)
  // ======================================================================
  const composerFor = (node: CanvasNode | null | undefined): ComposerState | null => {
    if (!node) return null;
    return composersRef.current[node.id] || buildNodeComposer(node, channelsRef.current);
  };
  const composerForSelected = (): ComposerState | null =>
    composerFor(nodesRef.current.find((n) => n.id === selectedIdRef.current) || null);
  const writeComposer = (nodeId: string, next: ComposerState): void => {
    applyComposers({ ...composersRef.current, [nodeId]: next });
  };
  const focusOnNode = (nodeId: string): void => {
    setFocusNodeId(nodeId);
    setFocusSeq((v) => v + 1);
  };
  // Mirror the draft's generation settings onto its gen node so autosave keeps them.
  const syncNodeFromComposer = (nodeId: string, c: ComposerState): void => {
    const node = nodesRef.current.find((n) => n.id === nodeId);
    if (!node || !isGenNodeType(node.type)) return;
    const kind: ComposerMode = node.type === 'image_gen' ? 'image' : 'video';
    if (c.mode !== kind) return;
    const fm = flatModels(channelsRef.current, kind).find((f) => f.channelId === c.channelId && f.model.key === c.modelKey);
    const patched: CanvasNode = {
      ...node, prompt: c.prompt.slice(0, MAX_PROMPT_LEN), channelId: c.channelId, modelKey: c.modelKey,
      modelName: fm?.model.name || node.modelName || '', ratio: c.ratio, resolution: c.resolution,
      duration: kind === 'video' ? c.duration : undefined, mode: kind === 'video' ? c.videoMode : 'image',
      outputFormat: kind === 'image' ? c.outputFormat : undefined,
      panorama: kind === 'image' && c.panorama === true ? true : undefined,
    };
    if (patched.prompt === node.prompt && patched.channelId === node.channelId && patched.modelKey === node.modelKey
      && patched.modelName === node.modelName && patched.ratio === node.ratio && patched.resolution === node.resolution
      && patched.duration === node.duration && patched.mode === node.mode && patched.outputFormat === node.outputFormat
      && Boolean(patched.panorama) === Boolean(node.panorama)) return;
    applyNodes(nodesRef.current.map((n) => (n.id === nodeId ? patched : n)));
  };
  const makeGenDraftNode = (kind: ComposerMode, c: ComposerState, at?: { x: number; y: number } | null): CanvasNode => {
    const fm = flatModels(channelsRef.current, kind).find((f) => f.channelId === c.channelId && f.model.key === c.modelKey);
    return {
      id: uid(kind === 'image' ? 'imgg' : 'vidg'), type: kind === 'image' ? 'image_gen' : 'video_gen',
      ...nextNodePos(MEDIA_WIDTH, 250, at), genStatus: 'draft', genKind: kind, prompt: '',
      channelId: c.channelId, modelKey: c.modelKey, modelName: fm?.model.name || '',
      ratio: c.ratio || (kind === 'image' ? '1:1' : '16:9'), resolution: c.resolution || '',
      duration: kind === 'video' ? c.duration : undefined, outputFormat: kind === 'image' ? c.outputFormat : undefined,
      ...(kind === 'image' && c.panorama === true ? { panorama: true } : {}),
    };
  };

  const updateComposer = (patchFields: Partial<ComposerState>): void => {
    const node = nodesRef.current.find((n) => n.id === selectedIdRef.current) || null;
    if (!node) return;
    const cur = composerFor(node);
    if (!cur) return;
    // A generation node's kind is fixed; switching image/video happens on a fresh draft node.
    if (isGenNodeType(node.type) && patchFields.mode !== undefined && patchFields.mode !== cur.mode) return;
    const next = reconcileComposer({ ...cur, ...patchFields }, channelsRef.current);
    writeComposer(node.id, next);
    syncNodeFromComposer(node.id, next);
    if (isGenNodeType(node.type) && (patchFields.prompt !== undefined || patchFields.modelKey !== undefined || patchFields.ratio !== undefined
      || patchFields.resolution !== undefined || patchFields.duration !== undefined || patchFields.videoMode !== undefined
      || patchFields.outputFormat !== undefined || patchFields.channelId !== undefined || patchFields.panorama !== undefined)) markDirty(SAVE_DEBOUNCE);
    if (patchFields.mode !== undefined || patchFields.refs !== undefined) setExtraHint('');
  };

  const addRefsToComposer = (incoming: AssetRef[], modeOverride?: ComposerMode, targetNode?: CanvasNode | null): boolean => {
    const sel = targetNode !== undefined ? targetNode : (nodesRef.current.find((n) => n.id === selectedIdRef.current) || null);
    let node = sel;
    let cur = composerFor(node);
    const wantMode: ComposerMode = modeOverride ?? cur?.mode ?? 'image';
    const selKind: ComposerMode | null = node ? (isGenNodeType(node.type) ? (node.type === 'image_gen' ? 'image' : 'video') : composerModeForNode(node.type)) : null;
    // No usable target (nothing selected, or a gen node of the other kind): spin up a draft node for the requested kind.
    if (!node || !cur || (isGenNodeType(node.type) && selKind !== wantMode)) {
      const fresh = reconcileComposer({ ...(cur || createDefaultComposer(wantMode)), mode: wantMode, videoMode: '', prompt: '', refs: [] }, channelsRef.current);
      node = makeGenDraftNode(wantMode, fresh);
      cur = fresh;
      pushHistory();
      applyNodes([...nodesRef.current, node]);
      writeComposer(node.id, fresh);
      selectNode(node.id);
      markDirty(SAVE_DEBOUNCE);
      addAgentLog(`添加${wantMode === 'image' ? '图片' : '视频'}生成节点（草稿）`);
    }
    const target = node;
    let draft = cur;
    if (draft.mode !== wantMode) draft = reconcileComposer({ ...draft, mode: wantMode, videoMode: '' }, channelsRef.current);
    if (wantMode === 'image') {
      const imgs = incoming.filter((r) => r.mediaType === 'image');
      if (imgs.length === 0) { notify('图片生成仅支持图片作为参考素材', 'info'); return false; }
      if (imgs.length < incoming.length) notify('已忽略非图片素材（图片生成仅支持图片参考）', 'info');
      const candidate = reconcileComposer({ ...draft, refs: [...draft.refs, ...imgs], mode: 'image', videoMode: '' }, channelsRef.current);
      const model = flatModels(channelsRef.current, 'image').find((f) => f.channelId === candidate.channelId && f.model.key === candidate.modelKey)?.model;
      if (!model || !model.supportsEdit) { notify('当前没有支持参考图编辑的图片模型', 'error'); return false; }
      const limit = Math.max(0, model.maxRefs ?? 0);
      if (limit === 0) { notify('当前模型不支持参考图编辑', 'error'); return false; }
      if (draft.refs.length >= limit) { notify(`当前模型最多支持 ${limit} 张参考图`, 'info'); return false; }
      const { refs, added, overflow } = mergeRefs(draft.refs, imgs, limit);
      if (added === 0) { notify('素材已在引用列表中', 'info'); return false; }
      if (overflow > 0) notify(`最多支持 ${limit} 张参考图，已忽略 ${overflow} 张`, 'info');
      const next = reconcileComposer({ ...draft, refs, mode: 'image', videoMode: '' }, channelsRef.current);
      writeComposer(target.id, next);
      syncNodeFromComposer(target.id, next);
      setExtraHint('');
      return true;
    }
    const list = flatModels(channelsRef.current, 'video');
    const model = list.find((f) => f.channelId === draft.channelId && f.model.key === draft.modelKey)?.model;
    let limit = MAX_STUDIO_REFS;
    if (model && typeof model.maxRefs === 'number' && model.maxRefs > 0) limit = Math.min(MAX_STUDIO_REFS, model.maxRefs);
    if (draft.refs.length >= limit) { notify(`当前模型最多支持 ${limit} 个参考素材`, 'info'); return false; }
    const { refs, added, overflow } = mergeRefs(draft.refs, incoming, limit);
    if (added === 0) { notify('素材已在引用列表中', 'info'); return false; }
    if (overflow > 0) notify(`最多支持 ${limit} 个参考素材，已忽略 ${overflow} 个`, 'info');
    const next = reconcileComposer({ ...draft, refs, videoMode: '' }, channelsRef.current);
    writeComposer(target.id, next);
    syncNodeFromComposer(target.id, next);
    setExtraHint('');
    return true;
  };

  // ======================================================================
  // Asset upload / materialization
  // ======================================================================
  const uploadAssetFile = async (file: File, projectId?: number): Promise<Asset> => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('category', 'other');
    fd.append('name', file.name);
    if (projectId && projectId > 0) fd.append('projectId', String(projectId));
    const res = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
    if (!res?.asset?.id) throw new Error('上传返回为空');
    return res.asset;
  };

  // Crop result: replaces an image node's pixels, or becomes a new image node when cropping a generated result.
  const applyCrop = async (file: File): Promise<void> => {
    const target = cropTarget;
    if (!target) return;
    setCropBusy(true);
    try {
      const asset = await uploadAssetFile(file);
      const cur = nodesRef.current.find((n) => n.id === target.nodeId);
      if (!cur) { notify('节点已不存在，裁剪结果未应用', 'error'); return; }
      if (cur.type === 'image') {
        pushHistory();
        applyNodes(nodesRef.current.map((n) => (n.id === target.nodeId ? {
          ...n, assetId: asset.id, url: asset.filePath, name: asset.name || n.name,
          width: asset.width ?? n.width, height: asset.height ?? n.height,
          thumbPath: asset.thumbPath || '', mime: asset.mime, size: asset.size,
        } : n)));
        markDirty(SAVE_DEBOUNCE);
        addAgentLog(`裁剪图片：${asset.name}`);
        notify('已应用裁剪结果', 'success');
      } else {
        addMediaNodeFromAsset(asset);
        addAgentLog(`裁剪生成图片：${asset.name}`);
        notify('裁剪结果已保存为新图片节点', 'success');
      }
      setCropTarget(null);
    } catch (err) {
      notify(errorMessage(err, '保存裁剪结果失败'), 'error');
    } finally {
      setCropBusy(false);
    }
  };

  // Toolbar「修改图片」：上传新文件并替换该图片节点的像素 / 名称 / 尺寸。
  const replaceImageNode = async (nodeId: string, file: File): Promise<void> => {
    setImgToolBusy(true);
    try {
      const asset = await uploadAssetFile(file);
      const cur = nodesRef.current.find((n) => n.id === nodeId);
      if (!cur) { notify('节点已不存在', 'error'); return; }
      pushHistory();
      applyNodes(nodesRef.current.map((n) => (n.id === nodeId ? {
        ...n, assetId: asset.id, url: asset.filePath, name: asset.name || n.name,
        width: asset.width ?? n.width, height: asset.height ?? n.height,
        thumbPath: asset.thumbPath || '', mime: asset.mime, size: asset.size,
      } : n)));
      setAssetVersion((v) => v + 1);
      markDirty(SAVE_DEBOUNCE);
      addAgentLog(`修改图片：${asset.name}`);
      notify('已替换图片', 'success');
    } catch (err) {
      notify(errorMessage(err, '替换图片失败'), 'error');
    } finally {
      setImgToolBusy(false);
    }
  };

  // Toolbar「下载」：同源 fetch 成 blob 再触发 a[download]，失败则新窗口打开原图。
  const downloadImageNode = async (node: CanvasNode): Promise<void> => {
    const src = node.url || '';
    if (!src) return;
    try {
      const r = await fetch(src, { credentials: 'include' });
      if (!r.ok) throw new Error(String(r.status));
      const blob = await r.blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = node.name || `${node.title || 'image'}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 4000);
    } catch {
      window.open(src, '_blank', 'noopener');
    }
  };

  // 切分对话框确认：每个切分结果作为独立资产上传并落成新的图片节点。
  const applySplit = async (files: File[]): Promise<void> => {
    const target = splitTarget;
    if (!target || files.length === 0) { setSplitTarget(null); return; }
    setImgToolBusy(true);
    let ok = 0;
    pushHistory();
    try {
      for (const f of files) {
        try {
          const asset = await uploadAssetFile(f);
          addMediaNodeFromAsset(asset);
          ok++;
          setAssetVersion((v) => v + 1);
        } catch (err) {
          notify(errorMessage(err, `「${f.name}」上传失败`), 'error');
        }
      }
      if (ok > 0) {
        markDirty(SAVE_DEBOUNCE);
        addAgentLog(`切分图片：${target.name} → ${ok} 张`);
        notify(`已切分为 ${ok} 张图片并加入画布`, 'success');
      }
    } finally {
      setImgToolBusy(false);
      setSplitTarget(null);
    }
  };

  const uploadFiles = async (files: File[], target: UploadTarget, projectId?: number): Promise<void> => {
    if (files.length === 0 || uploading) return;
    const folderId = projectId && projectId > 0 ? projectId : undefined;
    if (target === 'refs') {
      const cur = composerForSelected() || reconcileComposer(createDefaultComposer('image'), channelsRef.current);
      const list = flatModels(channelsRef.current, cur.mode);
      const model = list.find((f) => f.channelId === cur.channelId && f.model.key === cur.modelKey)?.model;
      let take: File[];
      if (cur.mode === 'image') {
        if (!model || !model.supportsEdit) { notify('当前模型不支持参考图编辑，请切换支持参考图的模型', 'error'); return; }
        const limit = Math.max(0, model.maxRefs ?? 0);
        const images = files.filter((f) => f.type.startsWith('image/'));
        if (images.length === 0) { notify('图片模型仅支持上传图片作为参考', 'info'); return; }
        if (images.length < files.length) notify('已忽略非图片文件', 'info');
        const room = Math.max(0, limit - cur.refs.length);
        if (room === 0) { notify(`当前模型最多支持 ${limit} 张参考图`, 'info'); return; }
        take = images.slice(0, room);
        if (images.length > room) notify(`最多再添加 ${room} 张参考图，多余的已忽略`, 'info');
      } else {
        const limit = model && typeof model.maxRefs === 'number' && model.maxRefs > 0 ? Math.min(MAX_STUDIO_REFS, model.maxRefs) : MAX_STUDIO_REFS;
        const room = Math.max(0, limit - cur.refs.length);
        if (room === 0) { notify(`当前模型最多支持 ${limit} 个参考素材`, 'info'); return; }
        take = files.slice(0, room);
        if (files.length > room) notify(`最多再添加 ${room} 个参考素材，多余的已忽略`, 'info');
      }
      setUploading(true);
      try {
        const refs: AssetRef[] = [];
        for (const f of take) {
          const asset = await uploadAssetFile(f, folderId);
          refs.push(assetToRef(asset));
          setAssetVersion((v) => v + 1);
        }
        if (addRefsToComposer(refs)) notify(`已添加 ${refs.length} 个参考素材`, 'success');
      } catch (e) {
        notify(errorMessage(e, '上传失败'), 'error');
      } finally {
        setUploading(false);
      }
      return;
    }
    setUploading(true);
    let ok = 0;
    try {
      for (const f of files) {
        try {
          const asset = await uploadAssetFile(f, folderId);
          ok++;
          setAssetVersion((v) => v + 1);
          if (target === 'nodes') addMediaNodeFromAsset(asset);
        } catch (e) {
          notify(errorMessage(e, `「${f.name}」上传失败`), 'error');
        }
      }
      if (ok > 0) {
        setAssetsTotal((n) => n + ok);
        notify(target === 'nodes' ? `已上传 ${ok} 个素材并添加到画布` : `已上传 ${ok} 个素材`, 'success');
      }
    } finally {
      setUploading(false);
    }
  };

  // Turns refs into the backend's reference shape: assetId refs stay as-is, remote http(s) URLs pass through,
  // local /media files are uploaded into the asset library first and cached back onto the composer / node.
  const materializeRefs = async (refs: AssetRef[], nodeId: string): Promise<AssetRef[]> => {
    const out: AssetRef[] = [];
    let nodeRefs: AssetRef[] | null = null;
    for (const r of refs) {
      if (r.assetId) { out.push({ assetId: r.assetId, name: r.name, mediaType: r.mediaType }); continue; }
      const url = r.url || r.filePath || '';
      if (/^https?:\/\//i.test(url) && !/\/media\//i.test(url)) { out.push({ name: r.name, mediaType: r.mediaType, url }); continue; }
      if (!url) throw new Error(`素材「${r.name}」缺少可用的文件地址`);
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`素材「${r.name}」读取失败（${resp.status}）`);
      const blob = await resp.blob();
      const ext = extFromMime(blob.type || r.mime, r.mediaType);
      const safeName = (r.name || 'ref').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'ref';
      const fd = new FormData();
      fd.append('file', new File([blob], `${safeName}.${ext}`, { type: blob.type || r.mime || 'application/octet-stream' }));
      fd.append('category', 'other');
      fd.append('name', r.name || safeName);
      const res = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
      const asset = res.asset;
      if (!asset?.id) throw new Error(`素材「${r.name}」入库失败`);
      out.push({ assetId: asset.id, name: r.name || asset.name, mediaType: r.mediaType });
      setAssetVersion((v) => v + 1);
      const same = (x: AssetRef) => !x.assetId && (x.url === r.url || x.name === r.name);
      // Cache the uploaded asset id back onto every draft that still holds this local file.
      const drafts = composersRef.current;
      let draftsChanged = false;
      const nextDrafts: Record<string, ComposerState> = { ...drafts };
      for (const key of Object.keys(drafts)) {
        const d = drafts[key];
        if (!d.refs.some(same)) continue;
        nextDrafts[key] = { ...d, refs: d.refs.map((x) => (same(x) ? { ...x, assetId: asset.id } : x)) };
        draftsChanged = true;
      }
      if (draftsChanged) applyComposers(nextDrafts);
      const n = nodesRef.current.find((x) => x.id === nodeId);
      if (n && n.references) nodeRefs = (nodeRefs || n.references).map((x) => (same(x) ? { ...x, assetId: asset.id } : x));
    }
    if (nodeRefs) applyNodes(nodesRef.current.map((x) => (x.id === nodeId ? { ...x, references: nodeRefs as AssetRef[] } : x)));
    return out;
  };

  const pickUsedRefs = (kind: ComposerMode, videoMode: VideoMode | '', base: AssetRef[]): AssetRef[] => {
    if (kind === 'image') return base.filter((r) => r.mediaType === 'image');
    if (videoMode === 'text') return [];
    if (videoMode === 'first_last') return base.filter((r) => r.mediaType === 'image').slice(0, 2);
    return base;
  };

  // ======================================================================
  // Generation: submit (composer) / regenerate (node)
  // ======================================================================
  const submitNode = async (id: string, opts?: { keepSelection?: boolean }): Promise<boolean> => {
    if (submittingIdsRef.current.has(id)) return false;
    const sel = nodesRef.current.find((n) => n.id === id) || null;
    if (!sel) { notify('请先选中一个节点，或在画布上添加生成节点', 'error'); return false; }
    const c = composerFor(sel);
    if (!c) return false;
    if (!modelsLoadedRef.current) { notify('模型列表尚未加载完成，请稍候', 'error'); return false; }
    const list = flatModels(channelsRef.current, c.mode);
    const fm = list.find((f) => f.channelId === c.channelId && f.model.key === c.modelKey);
    if (!fm) { notify('请选择生成模型', 'error'); return false; }
    const prompt = c.prompt.trim();
    if (prompt.length < 2) { notify('请输入提示词（至少 2 个字）', 'error'); return false; }
    if (prompt.length > MAX_PROMPT_LEN) { notify(`提示词不能超过 ${MAX_PROMPT_LEN} 个字符`, 'error'); return false; }

    const kind: ComposerMode = c.mode;
    const model = fm.model;
    const genType: CanvasNodeType = kind === 'image' ? 'image_gen' : 'video_gen';
    const selIsGen = isGenNodeType(sel.type);
    if (selIsGen && sel.type !== genType) {
      notify(`当前节点是${sel.type === 'image_gen' ? '图片' : '视频'}生成节点，请新建${kind === 'image' ? '图片' : '视频'}生成节点`, 'error');
      return false;
    }
    // Connected upstream materials always ride along with the draft's own refs.
    const upstream = composerUpstreamRefs(nodesRef.current, edgesRef.current, sel.id);
    const base = mergeRefs(c.refs, upstream, MAX_STUDIO_REFS).refs;
    const used = pickUsedRefs(kind, c.videoMode, base);
    const chk = checkComposer({ ...c, refs: base }, model, list.length > 0);
    if (!chk.canSubmit) { notify(chk.hint || '当前配置无法提交，请检查模型与参数', 'error'); return false; }
    const maxRefs = typeof model.maxRefs === 'number' && model.maxRefs > 0 ? model.maxRefs : 0;
    if (kind === 'image') {
      if (used.length > 0 && !model.supportsEdit) { notify('当前模型不支持参考图编辑', 'error'); return false; }
      if (maxRefs > 0 && used.length > maxRefs) { notify(`当前模型最多支持 ${maxRefs} 张参考图（含连线素材 ${upstream.length} 张）`, 'error'); return false; }
    } else if (c.videoMode !== 'text' && maxRefs > 0 && used.length > maxRefs) {
      notify(`当前模型最多支持 ${maxRefs} 个参考素材（含连线素材 ${upstream.length} 个）`, 'error'); return false;
    }

    // 生成数量：仅图片节点支持 1-4 张；多张时各自落成一个独立生成节点，互不覆盖。
    const count = kind === 'image' ? Math.max(1, Math.min(4, Math.round(Number(c.count) || 1))) : 1;
    const reuse = selIsGen && sel.type === genType && count === 1;
    const targetId = reuse ? sel.id : uid(kind === 'image' ? 'imgg' : 'vidg');
    // The guard above keyed on the clicked node; the lock itself is keyed on the generation node
    // that will actually receive the task, so a double click on a draft cannot submit twice.
    if (submittingIdsRef.current.has(targetId)) return false;
    submittingIdsRef.current.add(targetId);
    setSubmittingIds(Array.from(submittingIdsRef.current));
    const unitCost = count > 1 ? Math.round((chk.costCredits / count) * 100) / 100 : chk.costCredits;
    const params: Partial<CanvasNode> = kind === 'image'
      ? {
          genKind: 'image', prompt, modelName: model.name, channelId: fm.channelId, modelKey: model.key,
          ratio: c.ratio, resolution: c.resolution, outputFormat: c.outputFormat, quality: c.quality, transparent: c.transparent,
          duration: undefined, mode: 'image', negativePrompt: undefined, costCredits: unitCost,
          panorama: c.panorama === true ? true : undefined,
        }
      : {
          genKind: 'video', prompt, modelName: model.name, channelId: fm.channelId, modelKey: model.key,
          ratio: c.ratio, resolution: c.resolution, duration: c.duration, mode: c.videoMode, negativePrompt: '',
          outputFormat: undefined, quality: undefined, transparent: undefined, costCredits: unitCost,
        };
    const reset: Partial<CanvasNode> = {
      genStatus: 'queued', genProgress: 0, genStage: '准备参考素材…', genError: undefined,
      genId: undefined, imageUrl: undefined, videoUrl: undefined, thumbUrl: undefined, assetId: undefined, name: undefined,
      createdAt: new Date().toISOString(),
    };
    // A reused generation node keeps its previous output on screen until the new task is accepted,
    // so a failed submission can never wipe the last finished result. genId is cleared in memory
    // only, so the poller never mistakes the old task for the new one.
    const pending: CanvasNode = reuse
      ? { ...sel, ...params, genStatus: 'queued', genProgress: 0, genStage: '准备参考素材…', genError: undefined, genId: undefined }
      : { id: targetId, type: genType, ...nextNodePos(MEDIA_WIDTH, 250), ...params, ...reset };
    const targets: CanvasNode[] = [pending];
    for (let i = 1; i < count; i++) {
      targets.push({ ...pending, id: uid('imgg'), x: pending.x + i * (MEDIA_WIDTH + 28), y: pending.y });
    }
    for (const t of targets) submittingIdsRef.current.add(t.id);
    setSubmittingIds(Array.from(submittingIdsRef.current));
    pushHistory();
    if (reuse) {
      applyNodes(nodesRef.current.map((n) => (n.id === pending.id ? pending : n)));
      // Keep the draft bound to this node; the prompt stays for quick re-runs.
      writeComposer(sel.id, reconcileComposer({ ...c, refs: base }, channelsRef.current));
    } else {
      applyNodes([...nodesRef.current, ...targets]);
      // Hand the draft over to the new generation node; the source node falls back to a fresh draft.
      const drafts = { ...composersRef.current };
      delete drafts[sel.id];
      for (const t of targets) drafts[t.id] = reconcileComposer({ ...c, refs: base, prompt: '', count: 1 }, channelsRef.current);
      applyComposers(drafts);
    }
    if (!opts?.keepSelection) selectNode(pending.id);
    // Nothing is persisted until the POST returns a genId: a reload or canvas switch mid-flight
    // therefore cannot leave a "queued" node with no task behind it.
    let anyOk = false;
    await Promise.all(targets.map(async (t) => {
      try {
        const prepared = await materializeRefs(used, t.id);
        const finalRefs: AssetRef[] = kind === 'video' && c.videoMode === 'first_last'
          ? prepared.map((r, i) => ({ ...r, slot: i === 0 ? ('first' as const) : ('last' as const) }))
          : prepared;
        let genId = '';
        let status: GenStatus = 'queued';
        let rawProgress = 0;
        let rawStage = '';
        let rawCost = 0;
        if (kind === 'image') {
          const res = await post<{ generation: ImageGeneration }>('/image-generations', {
            channelId: fm.channelId, modelKey: model.key, prompt, resolution: c.resolution, ratio: c.ratio,
            outputFormat: c.outputFormat, quality: c.quality, transparent: c.transparent, references: finalRefs,
          });
          const g = res.generation;
          genId = g.id; status = normalizeGenStatus(g.status); rawProgress = g.progress || 0; rawStage = g.stage || ''; rawCost = g.creditsCharged || 0;
        } else {
          const res = await post<{ generation: Generation }>('/generations', {
            channelId: fm.channelId, modelKey: model.key, mode: c.videoMode, prompt, negativePrompt: '',
            duration: c.duration, resolution: c.resolution, ratio: c.ratio, references: finalRefs, voice: '', options: { generateAudio: true },
          });
          const g = res.generation;
          genId = g.id; status = normalizeGenStatus(g.status); rawProgress = g.progress || 0; rawStage = g.stage || ''; rawCost = g.creditsCharged || 0;
        }
        const updated: CanvasNode = {
          ...t, genId, genStatus: status, genProgress: rawProgress, genStage: rawStage, genError: undefined,
          references: finalRefs, costCredits: rawCost > 0 ? rawCost : unitCost,
          ...(reuse ? { imageUrl: undefined, videoUrl: undefined, thumbUrl: undefined, assetId: undefined, name: undefined } : {}),
        };
        // Only apply the server's answer to the node it was issued for; if the user switched canvases
        // or deleted the node while the request was in flight, the reply is dropped.
        if (nodesRef.current.some((n) => n.id === t.id)) {
          applyNodes(nodesRef.current.map((n) => (n.id === t.id ? updated : n)));
          markDirty(SAVE_DEBOUNCE);
        }
        anyOk = true;
        addAgentLog(`${kind === 'image' ? '提交图片生成' : '提交视频生成'}：${prompt.slice(0, 18)}`);
        refreshUser().catch(() => undefined);
      } catch (e) {
        const msg = errorMessage(e, '提交生成失败');
        if (nodesRef.current.some((n) => n.id === t.id)) {
          if (reuse) {
            // Restore the previous output untouched; nothing was persisted while the request was pending.
            applyNodes(nodesRef.current.map((n) => (n.id === t.id ? sel : n)));
          } else {
            applyNodes(nodesRef.current.map((n) => (n.id === t.id ? { ...n, genStatus: 'failed' as GenStatus, genError: msg, genProgress: 0, genStage: '' } : n)));
            markDirty(SAVE_DEBOUNCE);
          }
        }
        notify(msg, 'error');
      } finally {
        submittingIdsRef.current.delete(t.id);
        setSubmittingIds(Array.from(submittingIdsRef.current));
      }
    }));
    if (anyOk) notify(count > 1 ? `已提交 ${count} 个生成任务，正在排队处理…` : '已提交生成任务，正在排队处理…', 'success');
    return anyOk;
  };

  const handleComposerSubmit = async (): Promise<void> => {
    const id = selectedIdRef.current;
    if (!id) { notify('请先选中一个节点，或在画布上添加生成节点', 'error'); return; }
    await submitNode(id);
  };

  const regenerateNode = async (id: string): Promise<void> => {
    if (submittingIdsRef.current.has(id)) { notify('该节点正在提交中，请稍候', 'info'); return; }
    const node = nodesRef.current.find((n) => n.id === id);
    if (!node || !isGenNodeType(node.type)) return;
    if (isActiveGenStatus(node.genStatus)) { notify('该节点正在生成中，请稍候', 'info'); return; }
    const kind: ComposerMode = node.type === 'image_gen' ? 'image' : 'video';
    const prompt = (node.prompt || '').trim();
    if (prompt.length < 2) { notify('该节点缺少提示词，请重新描述后再生成', 'error'); return; }
    if (!modelsLoadedRef.current) { notify('模型列表尚未加载完成，请稍候', 'error'); return; }
    const list = flatModels(channelsRef.current, kind);
    const fm = list.find((f) => f.channelId === node.channelId && f.model.key === node.modelKey)
      || list.find((f) => f.model.name === node.modelName) || null;
    if (!fm) { notify('原模型已不可用，请在下方重新选择模型后生成', 'error'); return; }
    const model = fm.model;
    const defs = pickModelDefaults(model, kind, {});
    const videoMode: VideoMode | '' = kind === 'video'
      ? (node.mode && (model.modes || []).includes(node.mode) ? (node.mode as VideoMode) : autoPickVideoMode(model.modes || [], 1))
      : '';
    const ratio = node.ratio && model.ratios.includes(node.ratio) ? node.ratio : (defs.ratio || model.ratios[0] || '1:1');
    const resolution = node.resolution && model.resolutions.includes(node.resolution) ? node.resolution : (defs.resolution || model.resolutions[0] || '');
    const duration = kind === 'video' ? (node.duration && model.durations.includes(node.duration) ? node.duration : (defs.duration || model.durations[0] || 5)) : 0;
    const formats = model.outputFormats?.length ? model.outputFormats : ['png'];
    const outputFormat = kind === 'image' ? (node.outputFormat && formats.includes(node.outputFormat) ? node.outputFormat : (formats.includes('png') ? 'png' : formats[0])) : '';
    const quality = kind === 'image' && model.supportsQuality ? (node.quality || 'auto') : '';
    const transparent = Boolean(kind === 'image' && model.supportsTransparent && node.transparent && outputFormat === 'png');
    const stored = node.references || [];
    const upstream = upstreamRefs(nodesRef.current, edgesRef.current, id);
    const base = mergeRefs(stored, upstream, MAX_STUDIO_REFS).refs;
    const used = pickUsedRefs(kind, videoMode, base);
    const maxRefs = typeof model.maxRefs === 'number' && model.maxRefs > 0 ? model.maxRefs : 0;
    if (kind === 'image') {
      if (used.length > 0 && !model.supportsEdit) { notify('当前模型不支持参考图编辑，请移除参考素材', 'error'); return; }
      if (maxRefs > 0 && used.length > maxRefs) { notify(`当前模型最多支持 ${maxRefs} 张参考图，请移除多余参考`, 'error'); return; }
    } else {
      if (videoMode === 'omniref' && used.length < 1) { notify('全能参考模式至少需要 1 个参考素材', 'error'); return; }
      if (videoMode === 'first_last' && used.length < 1) { notify('首尾帧模式需要 1–2 张图片参考', 'error'); return; }
      if (!videoMode) { notify('当前模型不支持所选生成模式', 'error'); return; }
      if (videoMode !== 'text' && maxRefs > 0 && used.length > maxRefs) { notify(`当前模型最多支持 ${maxRefs} 个参考素材，请移除多余参考`, 'error'); return; }
    }
    const hasVideoRef = kind === 'video' && videoMode === 'omniref' && used.some((r) => r.mediaType === 'video');
    const costCredits = kind === 'image' ? imageCredits(model, resolution) : videoCredits(model, duration, resolution, hasVideoRef);
    submittingIdsRef.current.add(id);
    setSubmittingIds(Array.from(submittingIdsRef.current));
    // Keep the previous output and genId on the node until the replacement task is accepted,
    // so an error or a canvas switch mid-flight never destroys the last finished result.
    const pending: CanvasNode = {
      ...node, genKind: kind, genStatus: 'queued', genProgress: 0, genStage: '准备参考素材…', genError: undefined,
      genId: undefined,
      channelId: fm.channelId, modelKey: model.key, modelName: model.name, ratio, resolution,
      duration: kind === 'video' ? duration : undefined, mode: kind === 'video' ? videoMode : 'image',
      outputFormat: kind === 'image' ? outputFormat : undefined, quality: kind === 'image' ? quality : undefined,
      transparent: kind === 'image' ? transparent : undefined, costCredits, createdAt: new Date().toISOString(),
    };
    pushHistory();
    applyNodes(nodesRef.current.map((n) => (n.id === id ? pending : n)));
    try {
      const prepared = await materializeRefs(used, id);
      const finalRefs: AssetRef[] = kind === 'video' && videoMode === 'first_last'
        ? prepared.map((r, i) => ({ ...r, slot: i === 0 ? ('first' as const) : ('last' as const) }))
        : prepared;
      let genId = '';
      let status: GenStatus = 'queued';
      let rawProgress = 0;
      let rawStage = '';
      let rawCost = 0;
      if (kind === 'image') {
        const res = await post<{ generation: ImageGeneration }>('/image-generations', {
          channelId: fm.channelId, modelKey: model.key, prompt, resolution, ratio, outputFormat, quality, transparent, references: finalRefs,
        });
        const g = res.generation;
        genId = g.id; status = normalizeGenStatus(g.status); rawProgress = g.progress || 0; rawStage = g.stage || ''; rawCost = g.creditsCharged || 0;
      } else {
        const res = await post<{ generation: Generation }>('/generations', {
          channelId: fm.channelId, modelKey: model.key, mode: videoMode, prompt, negativePrompt: '',
          duration, resolution, ratio, references: finalRefs, voice: '', options: { generateAudio: true },
        });
        const g = res.generation;
        genId = g.id; status = normalizeGenStatus(g.status); rawProgress = g.progress || 0; rawStage = g.stage || ''; rawCost = g.creditsCharged || 0;
      }
      const updated: CanvasNode = {
        ...pending, genId, genStatus: status, genProgress: rawProgress, genStage: rawStage, genError: undefined,
        references: finalRefs, costCredits: rawCost > 0 ? rawCost : costCredits,
        imageUrl: undefined, videoUrl: undefined, thumbUrl: undefined, assetId: undefined, name: undefined,
      };
      if (nodesRef.current.some((n) => n.id === id)) {
        applyNodes(nodesRef.current.map((n) => (n.id === id ? updated : n)));
        markDirty(SAVE_DEBOUNCE);
      }
      addAgentLog(`重新生成${kind === 'image' ? '图片' : '视频'}：${prompt.slice(0, 18)}`);
      notify('已重新提交生成任务', 'success');
      refreshUser().catch(() => undefined);
    } catch (e) {
      const msg = errorMessage(e, '重新生成失败');
      // Put the old node back verbatim (old genId + output stay valid); nothing was persisted in between.
      if (nodesRef.current.some((n) => n.id === id)) {
        applyNodes(nodesRef.current.map((n) => (n.id === id ? node : n)));
      }
      notify(msg, 'error');
    } finally {
      submittingIdsRef.current.delete(id);
      setSubmittingIds(Array.from(submittingIdsRef.current));
    }
  };

  // ----------------------------------------------------------------------
  // Batch run for the multi-selection toolbar
  // ----------------------------------------------------------------------
  const collectRunnable = (ids: string[]): string[] => {
    const out: string[] = [];
    for (const id of ids) {
      const node = nodesRef.current.find((n) => n.id === id);
      if (!node || !isGenNodeType(node.type)) continue;
      if (isActiveGenStatus(node.genStatus)) continue;
      if (submittingIdsRef.current.has(id)) continue;
      const c = composerFor(node);
      if (!c) continue;
      if (c.prompt.trim().length < 2) continue;
      const list = flatModels(channelsRef.current, c.mode);
      const fm = list.find((f) => f.channelId === c.channelId && f.model.key === c.modelKey);
      if (!fm) continue;
      const upstream = composerUpstreamRefs(nodesRef.current, edgesRef.current, id);
      const base = mergeRefs(c.refs, upstream, MAX_STUDIO_REFS).refs;
      if (!checkComposer({ ...c, refs: base }, fm.model, list.length > 0).canSubmit) continue;
      out.push(id);
    }
    return out;
  };
  const runSelected = async (): Promise<void> => {
    if (batchRunningRef.current) return;
    const ids = collectRunnable(selectedIdsRef.current);
    if (ids.length === 0) { notify('选中的节点里没有可运行的生成任务（需已有提示词并选好模型）', 'info'); return; }
    batchRunningRef.current = true;
    setBatchRunning(true);
    addAgentLog(`全部运行：开始提交 ${ids.length} 个任务`);
    let ok = 0;
    try {
      for (const id of ids) {
        if (await submitNode(id, { keepSelection: true })) ok += 1;
      }
    } finally {
      batchRunningRef.current = false;
      setBatchRunning(false);
    }
    notify(`已提交 ${ok}/${ids.length} 个任务`, ok > 0 ? 'success' : 'error');
  };
  const askAiForSelection = (): void => {
    const n = selectedIdsRef.current.length;
    addAgentLog(`问 AI：已选中 ${n} 个节点`);
    if (drawerRef.current?.kind !== 'agent') openAgent();
  };

  // ======================================================================
  // Generation result actions: use as ref / save to asset library
  // ======================================================================
  const useNodeAsRef = (id: string): void => {
    const node = nodesRef.current.find((n) => n.id === id);
    if (!node || !isGenNodeType(node.type)) return;
    if (node.genStatus !== 'succeeded') { notify('生成完成后才能用作参考素材', 'error'); return; }
    const url = node.type === 'image_gen' ? (node.imageUrl || node.thumbUrl || '') : (node.videoUrl || '');
    if (!url && !node.assetId) { notify('生成结果还没有可用的文件地址', 'error'); return; }
    const fallbackName = node.name || (node.prompt ? node.prompt.slice(0, 18) : (node.type === 'image_gen' ? '生成图片' : '生成视频'));
    const ref: AssetRef = {
      assetId: node.assetId, name: fallbackName, mediaType: node.type === 'image_gen' ? 'image' : 'video',
      url: url || node.thumbUrl || '', thumbPath: node.thumbUrl || '', filePath: url || undefined,
    };
    if (addRefsToComposer([ref])) {
      notify(`已把「${ref.name}」添加为参考素材`, 'success');
      addAgentLog(`用作参考：${ref.name}`);
    }
  };

  const saveGenAsset = async (id: string): Promise<void> => {
    const node = nodesRef.current.find((n) => n.id === id);
    if (!node || !isGenNodeType(node.type)) return;
    if (node.assetId) { notify('该结果已保存到资产库', 'info'); return; }
    if (node.genStatus !== 'succeeded' || !node.genId) { notify('生成完成后才能保存到资产库', 'error'); return; }
    if (busyNodeId) return;
    setBusyNodeId(id);
    try {
      let asset: Asset;
      if (node.type === 'image_gen') {
        const res = await post<{ asset: Asset }>(`/image-generations/${encodeURIComponent(node.genId)}/save-asset`, {});
        asset = res.asset;
      } else {
        const url = node.videoUrl || '';
        if (!url) throw new Error('没有可保存的视频文件');
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`视频下载失败（${resp.status}）`);
        const blob = await resp.blob();
        const ext = extFromMime(blob.type || 'video/mp4', 'video');
        const baseName = (node.prompt ? node.prompt.slice(0, 24).replace(/[\\/:*?"<>|\s]+/g, '-') : '') || `canvas-video-${node.genId.slice(-6)}`;
        const fd = new FormData();
        fd.append('file', new File([blob], `${baseName}.${ext}`, { type: blob.type || 'video/mp4' }));
        fd.append('category', 'other');
        fd.append('name', baseName);
        const res = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
        asset = res.asset;
      }
      if (!asset?.id) throw new Error('保存返回为空');
      // Do not stamp the asset onto the node if a newer generation replaced it while we were saving.
      if (nodesRef.current.some((n) => n.id === id && n.genId === node.genId)) {
        applyNodes(nodesRef.current.map((n) => (n.id === id ? { ...n, assetId: asset.id, name: asset.name } : n)));
        markDirty(SAVE_DEBOUNCE);
      }
      setAssetVersion((v) => v + 1);
      setAssetsTotal((n) => n + 1);
      addAgentLog(`保存到资产库：${asset.name}`);
      notify(`已保存「${asset.name}」到资产库`, 'success');
      refreshUser().catch(() => undefined);
    } catch (e) {
      notify(errorMessage(e, '保存到资产库失败'), 'error');
    } finally {
      setBusyNodeId(null);
    }
  };

  // ======================================================================
  // Polling: one interval, 2s, guarded against overlapping ticks
  // ======================================================================
  const pollTick = async (): Promise<void> => {
    if (!loadedRef.current) return;
    const anchorCanvas = currentIdRef.current;
    const active = nodesRef.current.filter((n) => isGenNodeType(n.type) && n.genId && isActiveGenStatus(n.genStatus) && !pollInflightRef.current.has(n.id));
    if (active.length === 0) return;
    let terminal = false;
    // Every node is polled on its own with a bounded timeout, so one slow request never stalls the rest.
    await Promise.all(active.map(async (n) => {
      const genId = n.genId as string;
      pollInflightRef.current.add(n.id);
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
      try {
        let patchNode: Partial<CanvasNode> | null = null;
        if (n.type === 'image_gen') {
          const res = await api<{ generation: ImageGeneration }>(`/image-generations/${encodeURIComponent(genId)}`, { signal: controller.signal });
          const g = res.generation;
          const st = normalizeGenStatus(g.status);
          if (st === 'succeeded') {
            if (!g.imageUrl) {
              patchNode = { genStatus: 'failed', genError: '生成成功但未返回图片地址', genStage: g.stage || '', genProgress: 100 };
            } else {
              patchNode = { genStatus: st, genProgress: 100, genStage: g.stage || '已完成', imageUrl: g.imageUrl, thumbUrl: g.thumbUrl || '', genError: undefined, costCredits: g.creditsCharged > 0 ? g.creditsCharged : n.costCredits };
            }
            terminal = true;
          } else if (st === 'failed') {
            patchNode = { genStatus: st, genError: g.errorMessage || '生成失败', genStage: g.stage || '', genProgress: typeof g.progress === 'number' ? g.progress : n.genProgress };
            terminal = true;
          } else if (st === 'canceled') {
            patchNode = { genStatus: st, genStage: g.stage || '已取消', genProgress: typeof g.progress === 'number' ? g.progress : n.genProgress };
            terminal = true;
          } else {
            patchNode = { genStatus: st, genProgress: typeof g.progress === 'number' ? g.progress : n.genProgress, genStage: g.stage || n.genStage || '' };
          }
        } else {
          const res = await api<{ generation: Generation }>(`/generations/${encodeURIComponent(genId)}`, { signal: controller.signal });
          const g = res.generation;
          const st = normalizeGenStatus(g.status);
          if (st === 'succeeded') {
            if (!g.videoUrl) {
              patchNode = { genStatus: 'failed', genError: '生成成功但未返回视频地址', genStage: g.stage || '', genProgress: 100 };
            } else {
              patchNode = { genStatus: st, genProgress: 100, genStage: g.stage || '已完成', videoUrl: g.videoUrl, thumbUrl: g.thumbUrl || '', genError: undefined, costCredits: g.creditsCharged > 0 ? g.creditsCharged : n.costCredits };
            }
            terminal = true;
          } else if (st === 'failed') {
            patchNode = { genStatus: st, genError: g.errorMessage || '生成失败', genStage: g.stage || '', genProgress: typeof g.progress === 'number' ? g.progress : n.genProgress };
            terminal = true;
          } else if (st === 'canceled') {
            patchNode = { genStatus: st, genStage: g.stage || '已取消', genProgress: typeof g.progress === 'number' ? g.progress : n.genProgress };
            terminal = true;
          } else {
            patchNode = { genStatus: st, genProgress: typeof g.progress === 'number' ? g.progress : n.genProgress, genStage: g.stage || n.genStage || '' };
          }
        }
        pollFailsRef.current.delete(genId);
        if (patchNode) {
          const cur = nodesRef.current.find((x) => x.id === n.id);
          if (cur && cur.genId === genId && currentIdRef.current === anchorCanvas) {
            applyNodes(nodesRef.current.map((x) => (x.id === n.id ? ({ ...x, ...patchNode } as CanvasNode) : x)));
            markDirty(SAVE_DEBOUNCE);
            if (patchNode.genStatus === 'succeeded') addAgentLog(`${n.type === 'image_gen' ? '图片' : '视频'}生成完成：${(n.prompt || '').slice(0, 18)}`);
          }
        }
      } catch (e) {
        if (currentIdRef.current !== anchorCanvas) return;
        const cur = nodesRef.current.find((x) => x.id === n.id);
        if (!cur || cur.genId !== genId) return;
        if (e instanceof ApiError && e.status === 404) {
          applyNodes(nodesRef.current.map((x) => (x.id === n.id ? { ...x, genStatus: 'failed' as GenStatus, genError: '任务不存在或已过期', genProgress: 0, genStage: '' } : x)));
          markDirty(SAVE_DEBOUNCE);
          terminal = true;
        } else {
          // Transient failures (network, timeout, 5xx, 401/403) are retried with a bounded budget; after
          // POLL_MAX_FAILS consecutive failures the node stops spinning and shows what went wrong.
          const fails = (pollFailsRef.current.get(genId) || 0) + 1;
          pollFailsRef.current.set(genId, fails);
          if (fails >= POLL_MAX_FAILS) {
            pollFailsRef.current.delete(genId);
            const reason = errorMessage(e, '查询生成状态失败');
            applyNodes(nodesRef.current.map((x) => (x.id === n.id ? { ...x, genStatus: 'failed' as GenStatus, genError: `查询生成状态失败：${reason}`, genProgress: 0, genStage: '' } : x)));
            markDirty(SAVE_DEBOUNCE);
            terminal = true;
          }
        }
      } finally {
        window.clearTimeout(timeout);
        pollInflightRef.current.delete(n.id);
      }
    }));
    if (terminal) refreshUser().catch(() => undefined);
  };
  const pollRef = useRef(pollTick);
  pollRef.current = pollTick;

  useEffect(() => {
    const timer = window.setInterval(() => { void pollRef.current(); }, 2000);
    return () => window.clearInterval(timer);
  }, []);

  // ======================================================================
  // Drawers
  // ======================================================================
  const openAssets = (opts?: { pickMode?: boolean; initialType?: AssetFilterType; hint?: string }): void => {
    drawerNonceRef.current += 1;
    setDrawer({ kind: 'assets', pickMode: opts?.pickMode ?? false, initialType: opts?.initialType ?? 'all', hint: opts?.hint ?? '', nonce: drawerNonceRef.current });
  };
  const openTemplates = (): void => {
    drawerNonceRef.current += 1;
    setDrawer({ kind: 'templates', pickMode: false, initialType: 'all', hint: '', nonce: drawerNonceRef.current });
  };
  const openAgent = (): void => {
    drawerNonceRef.current += 1;
    setDrawer({ kind: 'agent', pickMode: false, initialType: 'all', hint: '', nonce: drawerNonceRef.current });
  };
  const closeDrawer = (): void => setDrawer(null);

  const toggleAssetsDrawer = (): void => {
    if (drawerRef.current?.kind === 'assets' && !drawerRef.current.pickMode) closeDrawer();
    else openAssets({});
  };
  const toggleAgentDrawer = (): void => {
    if (drawerRef.current?.kind === 'agent') closeDrawer();
    else openAgent();
  };

  const handlePickAsset = (asset: Asset): void => {
    const d = drawerRef.current;
    if (d && d.kind === 'assets' && d.pickMode) {
      if (addRefsToComposer([assetToRef(asset)])) notify(`已添加「${asset.name}」为参考素材`, 'success');
      return;
    }
    addMediaNodeFromAsset(asset);
    addAgentLog(`添加素材：${asset.name}`);
    notify(`已添加「${asset.name}」到画布`, 'success');
  };

  const handleUseTemplate = (tpl: PromptTemplate): void => {
    addTextNode(tpl.content || '', tpl.title || '提示词模板');
    addAgentLog(`使用模板：${tpl.title}`);
    setDrawer(null);
    notify(`已把模板「${tpl.title}」放到画布`, 'success');
  };

  // ======================================================================
  // Hub sectors / composer-adjacent actions
  // ======================================================================
  const startGenDraft = (kind: ComposerMode, at?: { x: number; y: number } | null, opts?: { panorama?: boolean }): void => {
    let base = reconcileComposer(createDefaultComposer(kind), channelsRef.current);
    if (kind === 'image' && opts?.panorama) base = reconcileComposer({ ...base, panorama: true }, channelsRef.current);
    const node = makeGenDraftNode(kind, base, at);
    pushHistory();
    applyNodes([...nodesRef.current, node]);
    writeComposer(node.id, base);
    selectNode(node.id);
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`添加${kind === 'image' ? (opts?.panorama ? '全景图' : '图片') : '视频'}生成节点（草稿）`);
    setExtraHint('');
    if (!at) focusOnNode(node.id);
  };

  const handleSector = (sector: HubSector): void => {
    if (sector === 'text') addTextNode();
    else if (sector === 'image') startGenDraft('image');
    else if (sector === 'video') startGenDraft('video');
    else if (sector === 'audio') openAssets({ initialType: 'audio', hint: '上传音频或从素材库选择音频，点击缩略图即可添加到画布' });
    else if (sector === 'assets') openAssets({});
    else if (sector === 'templates') openTemplates();
  };

  // ---------- double-click quick add ----------
  const closeQuickAdd = (): void => { quickAddPosRef.current = null; setQuickAdd(null); };
  const takeQuickAddPos = (): { x: number; y: number } | null => {
    const p = quickAddPosRef.current;
    quickAddPosRef.current = null;
    return p;
  };
  const onSurfaceDoubleClick = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || toolRef.current !== 'select') return;
    const t = e.target as HTMLElement;
    if (!t.closest || !t.closest('.cv-surface')) return;
    // Blank canvas only: nodes, the anchored composer, empty-state cards and edge controls keep their own dblclick.
    if (t.closest('.cv-node, .cv-group, .cv-group-head, .cv-composer-anchor, .cv-empty, .cv-booting, .cv-boot-error, .cv-edge-hit, .cv-edge-del, button, a, input, textarea, select, [role="dialog"]')) return;
    e.preventDefault();
    const rect = surfaceRef.current?.getBoundingClientRect();
    const vp = viewportRef.current;
    if (!rect) return;
    quickAddPosRef.current = { x: (e.clientX - rect.left - vp.x) / (vp.zoom || 1), y: (e.clientY - rect.top - vp.y) / (vp.zoom || 1) };
    setAddOpen(false);
    const MENU_W = 272, MENU_H = 470, PAD = 12;
    const left = Math.max(PAD, Math.min(e.clientX + 6, window.innerWidth - MENU_W - PAD));
    const top = Math.max(PAD, Math.min(e.clientY + 6, window.innerHeight - MENU_H - PAD));
    setQuickAdd({ left, top });
  };
  const quickAddText = (): void => { const at = takeQuickAddPos(); addTextNode('', undefined, at); };
  const quickAddImage = (): void => { const at = takeQuickAddPos(); startGenDraft('image', at); };
  const quickAddVideo = (): void => { const at = takeQuickAddPos(); startGenDraft('video', at); };
  const quickAddPanorama = (): void => { const at = takeQuickAddPos(); startGenDraft('image', at, { panorama: true }); };
  const quickAddAudio = (): void => { closeQuickAdd(); openAssets({ initialType: 'audio', hint: '上传音频或从素材库选择音频，点击缩略图即可添加到画布' }); };
  const quickAddUpload = (): void => { closeQuickAdd(); pageFileRef.current?.click(); };
  const quickAddAssets = (): void => { closeQuickAdd(); openAssets({}); };
  const quickAddAll = (): void => { closeQuickAdd(); setAllOpen(true); };

  const addSelectedNodeToRefs = (): void => {
    const sel = nodesRef.current.find((n) => n.id === selectedIdRef.current) || null;
    if (!sel) { notify('请先在画布上选中一个素材或已完成的生成节点', 'error'); return; }
    const ref = nodeToAssetRef(sel);
    if (!ref) { notify('选中的节点不是可引用的素材（支持图片、视频、音频和已完成的生成节点）', 'error'); return; }
    if (addRefsToComposer([ref])) notify(`已添加「${ref.name}」为参考素材`, 'success');
  };

  const toggleGrid = (): void => setShowGrid((v) => !v);
  const toggleHubPin = (): void => {
    setHubPinned((v) => {
      const nv = !v;
      try { localStorage.setItem(HUB_PIN_KEY, nv ? '1' : '0'); } catch { /* ignore */ }
      if (!nv) setHubCollapsed(false);
      return nv;
    });
  };

  // ======================================================================
  // 全部功能 modal
  // ======================================================================
  const handleExportJson = (): void => {
    const doc: CanvasDoc = {
      version: 1, nodes: clone(nodesRef.current), edges: clone(edgesRef.current), groups: clone(groupsRef.current), viewport: clone(viewportRef.current),
    };
    downloadExchangeFile(buildExchangeFile(title, doc));
    addAgentLog('导出画布 JSON');
    notify('已导出画布 JSON', 'success');
  };

  const handleImportJson = (text: string): void => {
    const res = parseCanvasImport(text);
    if (res.ok === false) { notify((res as { error: string }).error, 'error'); return; }
    setImportAsk({ doc: res.doc, title: res.title });
  };

  const confirmImport = (): void => {
    const pending = importAsk;
    setImportAsk(null);
    if (!pending) return;
    pushHistory();
    applyNodes(pending.doc.nodes);
    applyEdges(pending.doc.edges);
    applyGroups(pending.doc.groups);
    applyViewport(pending.doc.viewport);
    setSelection([], null);
    if (pending.title) setTitle(pending.title);
    setExtraHint('');
    addAgentLog(`导入画布（${pending.doc.nodes.length} 个节点）`);
    notify(`已导入 ${pending.doc.nodes.length} 个节点、${pending.doc.edges.length} 条连线`, 'success');
    markDirty(SAVE_DEBOUNCE);
    window.setTimeout(() => fitView(true), 60);
  };

  const handleFeature = (key: FeatureKey): void => {
    setAllOpen(false);
    switch (key) {
      case 't2i': startGenDraft('image'); break;
      case 'i2i': startGenDraft('image'); setExtraHint('先添加参考素材'); break;
      case 't2v': startGenDraft('video'); break;
      case 'i2v': startGenDraft('video'); setExtraHint('先添加参考素材'); break;
      case 'omniref': startGenDraft('video'); setExtraHint('先添加参考素材'); break;
      case 'text': addTextNode(); break;
      case 'image': startGenDraft('image'); break;
      case 'video': startGenDraft('video'); break;
      case 'panorama': startGenDraft('image', undefined, { panorama: true }); break;
      case 'audio': openAssets({ initialType: 'audio', hint: '上传音频或从素材库选择音频，点击缩略图即可添加到画布' }); break;
      case 'upload': pageFileRef.current?.click(); break;
      case 'assets': openAssets({}); break;
      case 'templates': openTemplates(); break;
      case 'layout': runLayout(); break;
      case 'fit': fitView(); break;
      case 'grid': toggleGrid(); break;
      case 'undo': undo(); break;
      case 'redo': redo(); break;
      case 'clear': setClearAsk(true); break;
      case 'new': void createCanvas(); break;
      case 'save': void doSaveRef.current(); break;
      default: break;
    }
  };

  // ======================================================================
  // 画布 Agent quick actions
  // ======================================================================
  const handleAgentAction = (action: AgentAction): void => {
    const sel = nodesRef.current.find((n) => n.id === selectedIdRef.current) || null;
    if (action === 'layout') { runLayout(); return; }
    if (action === 'fit') { fitView(); return; }
    if (action === 'clear') { setClearAsk(true); return; }
    if (action === 'useText') {
      if (!sel || sel.type !== 'text') { notify('请先选中一个文本节点', 'error'); return; }
      const text = (sel.text || '').trim();
      if (!text) { notify('选中的文本节点还是空的', 'error'); return; }
      updateComposer({ prompt: text.slice(0, MAX_PROMPT_LEN) });
      focusOnNode(sel.id);
      addAgentLog('把选中文本节点填入提示词');
      notify('已把文本节点内容填入提示词', 'success');
      return;
    }
    const ref = sel ? nodeToAssetRef(sel) : null;
    if (!ref) { notify('请先选中图片、视频、音频或已完成的生成节点', 'error'); return; }
    const kind: ComposerMode = action === 'videoFromRef' ? 'video' : 'image';
    if (addRefsToComposer([ref], kind)) {
      addAgentLog(kind === 'video' ? '用选中素材开始视频生成' : '用选中素材开始图片生成');
      notify(kind === 'video' ? '已切换到视频生成并加入参考素材' : '已切换到图片生成并加入参考素材', 'success');
      focusOnNode(selectedIdRef.current || sel.id);
    }
  };

  // ======================================================================
  // Keyboard
  // ======================================================================
  // ----- Agent status probe: refreshed whenever the agent drawer opens -----
  useEffect(() => {
    if (!drawer || drawer.kind !== 'agent') return;
    let alive = true;
    void fetchCanvasAgentStatus().then((s) => { if (alive) setAgentStatus(s); });
    return () => { alive = false; };
  }, [drawer]);

  const genKindOf = (type: CanvasNodeType): ComposerMode | null => (type === 'image_gen' ? 'image' : type === 'video_gen' ? 'video' : null);

  // ----- Context menu: right-click hit-testing on nodes / edges / groups / blank canvas -----
  const openMenuAt = (e: ReactMouseEvent, items: ContextMenuItem[]): void => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const applyAlign = (mode: AlignMode, ids: string[]): void => {
    const patch = computeAlign(nodesRef.current, ids, mode);
    const keys = Object.keys(patch);
    if (keys.length === 0) { notify('选中的节点数量不够，无法执行该对齐', 'info'); return; }
    pushHistory();
    applyNodes(nodesRef.current.map((n) => (patch[n.id] ? { ...n, x: patch[n.id].x, y: patch[n.id].y } : n)));
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`对齐节点：${ALIGN_LABELS[mode]}`);
  };

  const panoUrlOf = (node: CanvasNode): string => {
    if (node.type === 'panorama') return node.url || node.thumbUrl || '';
    if (node.type === 'image_gen' && node.panorama === true && node.genStatus === 'succeeded') return node.imageUrl || node.thumbUrl || '';
    return '';
  };

  const buildNodeMenu = (node: CanvasNode, ids: string[]): ContextMenuItem[] => {
    const count = ids.length;
    const multi = count > 1;
    const items: ContextMenuItem[] = [];
    if (isGenNodeType(node.type)) {
      const draft = (node.genStatus || 'draft') === 'draft';
      items.push({
        id: 'gen', label: draft ? '生成' : '重新生成', disabled: isActiveGenStatus(node.genStatus),
        onClick: () => { if (draft) void submitNode(node.id); else void regenerateNode(node.id); },
      });
    }
    items.push(
      { id: 'copy', label: multi ? `复制 ${count} 个节点` : '复制', shortcut: 'Ctrl+C', onClick: () => { copySelected(); } },
      { id: 'paste', label: '粘贴', shortcut: 'Ctrl+V', disabled: !clipRef.current, onClick: () => { pasteClipboard(); } },
      { id: 'duplicate', label: '创建副本', shortcut: 'Ctrl+D', onClick: () => { duplicateNode(node.id); } },
    );
    const ref = nodeToAssetRef(node);
    const panoUrl = panoUrlOf(node);
    const canSave = isGenNodeType(node.type) && node.genStatus === 'succeeded' && Boolean(node.imageUrl || node.videoUrl);
    const extras: ContextMenuItem[] = [];
    const cropSrc = node.type === 'image' ? (node.url || '') : node.type === 'image_gen' && node.genStatus === 'succeeded' ? (node.imageUrl || '') : '';
    if (cropSrc && !multi) extras.push({ id: 'crop', label: node.type === 'image' ? '裁剪图片…' : '裁剪并另存为新图片节点…', onClick: () => setCropTarget({ nodeId: node.id, src: cropSrc, name: node.name || node.title || 'image' }) });
    if (panoUrl) extras.push({ id: 'panorama', label: '360° 环视查看', onClick: () => setPanoView(node) });
    if (ref) extras.push({ id: 'use-ref', label: '用作参考素材', onClick: () => useNodeAsRef(node.id) });
    if (canSave) extras.push({ id: 'save-asset', label: '保存到资产库', onClick: () => { void saveGenAsset(node.id); } });
    if (extras.length) { items.push({ id: 'sep-1', separator: true }, ...extras); }
    if (multi) {
      const selNodes = ids;
      const alignItems: ContextMenuItem[] = ALIGN_MODES.map((m) => ({
        id: `align-${m}`, label: ALIGN_LABELS[m], disabled: !canAlign(selNodes, nodesRef.current, m),
        onClick: () => applyAlign(m, selNodes),
      }));
      items.push(
        { id: 'sep-2', separator: true },
        { id: 'align', label: '对齐与分布', submenu: alignItems },
        { id: 'group', label: `打组（${count}）`, shortcut: 'Ctrl+G', onClick: () => groupSelected() },
      );
    }
    items.push(
      { id: 'sep-3', separator: true },
      { id: 'delete', label: multi ? `删除 ${count} 个节点` : '删除', shortcut: 'Del', danger: true, onClick: () => deleteNodes(ids) },
    );
    return items;
  };

  const onSurfaceContextMenu = (e: ReactMouseEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('textarea, input, .cv-composer-anchor, .cv-composer')) return;
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return;
    const vp = viewportRef.current;
    const wx = (e.clientX - rect.left - vp.x) / vp.zoom;
    const wy = (e.clientY - rect.top - vp.y) / vp.zoom;

    const nodeEl = target.closest('.cv-node[data-node-id]') as HTMLElement | null;
    const nodeId = nodeEl?.getAttribute('data-node-id') || '';
    if (nodeId) {
      const node = nodesRef.current.find((n) => n.id === nodeId);
      if (!node) return;
      if (!selectedIdsRef.current.includes(nodeId)) selectNode(nodeId);
      const ids = selectedIdsRef.current.includes(nodeId) ? [...selectedIdsRef.current] : [nodeId];
      openMenuAt(e, buildNodeMenu(node, ids));
      return;
    }
    const groupEl = target.closest('[data-group-id]') as HTMLElement | null;
    const groupId = groupEl?.getAttribute('data-group-id') || '';
    if (groupId && groupsRef.current.some((g) => g.id === groupId)) {
      openMenuAt(e, [
        { id: 'ungroup', label: '取消编组', onClick: () => ungroupGroup(groupId) },
        { id: 'del-group', label: '删除分组及全部节点', danger: true, onClick: () => deleteGroup(groupId) },
      ]);
      return;
    }
    const edgeEl = target.closest('.cv-edge') as HTMLElement | null;
    const edgeId = edgeEl?.getAttribute('data-edge-id') || '';
    if (edgeId && edgesRef.current.some((x) => x.id === edgeId)) {
      selectEdge(edgeId);
      openMenuAt(e, [
        { id: 'del-edge', label: '删除连线', shortcut: 'Del', danger: true, onClick: () => deleteEdge(edgeId) },
      ]);
      return;
    }

    // Blank canvas
    const items: ContextMenuItem[] = [
      { id: 'paste', label: '粘贴', shortcut: 'Ctrl+V', disabled: !clipRef.current, onClick: () => { pasteClipboard(); } },
      { id: 'add-text', label: '添加文本节点', onClick: () => { addTextNode('', undefined, { x: wx, y: wy }); } },
      { id: 'add-image', label: '添加图片生成', onClick: () => { startGenDraft('image', { x: wx, y: wy }); } },
      { id: 'add-video', label: '添加视频生成', onClick: () => { startGenDraft('video', { x: wx, y: wy }); } },
      { id: 'add-panorama', label: '添加全景图 360°', onClick: () => { startGenDraft('image', { x: wx, y: wy }, { panorama: true }); } },
      { id: 'sep-1', separator: true },
      {
        id: 'select-all', label: '全选', shortcut: 'Ctrl+A', disabled: nodesRef.current.length === 0,
        onClick: () => { const all = nodesRef.current.map((n) => n.id); if (all.length) setSelection(all, all[0]); },
      },
      { id: 'fit', label: '适应视图', onClick: () => fitView() },
      { id: 'layout', label: '自动整理', onClick: () => runLayout() },
      { id: 'grid', label: '显示网格', checked: showGrid, onClick: () => toggleGrid() },
    ];
    openMenuAt(e, items);
  };

  // ======================================================================
  // Canvas Agent: context payload, tool executor, chat turn
  // ======================================================================
  const buildAgentContext = (): Record<string, unknown> => {
    const ns = nodesRef.current;
    const models = (['image', 'video'] as ComposerMode[]).map((mode) => ({
      mode,
      items: flatModels(channelsRef.current, mode).slice(0, 16).map((f) => ({
        channelId: f.channelId, key: f.model.key, name: f.model.name || f.model.key,
        ratios: (f.model.ratios || []).slice(0, 10), resolutions: (f.model.resolutions || []).slice(0, 8),
        durations: mode === 'video' ? (f.model.durations || []).slice(0, 8) : undefined,
        modes: mode === 'video' ? (f.model.modes || []) : undefined,
      })),
    }));
    return {
      title, nodeCount: ns.length, selectedIds: selectedIdsRef.current.slice(0, 32),
      nodes: ns.slice(0, 80).map((n) => ({
        id: n.id, type: n.type, label: n.title || n.name || nodeLabel(n.type),
        text: n.text ? n.text.slice(0, 240) : undefined, prompt: n.prompt ? n.prompt.slice(0, 240) : undefined,
        genStatus: n.genStatus, ratio: n.ratio, resolution: n.resolution, duration: n.duration,
        hasAsset: Boolean(nodeToAssetRef(n)), panorama: n.type === 'panorama' || n.panorama === true,
      })),
      edges: edgesRef.current.slice(0, 160).map((e) => ({ from: e.from, to: e.to })),
      groups: groupsRef.current.slice(0, 40).map((g) => ({ id: g.id, title: g.title, memberIds: g.memberIds.slice(0, 40) })),
      models,
    };
  };

  const agentModel = (kind: ComposerMode, key?: string) => {
    const list = flatModels(channelsRef.current, kind);
    if (list.length === 0) return null;
    if (key) {
      const k = key.trim().toLowerCase();
      const hit = list.find((f) => f.model.key.toLowerCase() === k);
      if (hit) return hit;
    }
    return list[0];
  };

  const agentRefsFromIds = (ids: string[] | undefined): AssetRef[] => {
    const refs: AssetRef[] = [];
    for (const id of ids || []) {
      const n = nodesRef.current.find((x) => x.id === id);
      const ref = n ? nodeToAssetRef(n) : null;
      if (ref) refs.push(ref);
    }
    return refs;
  };

  const agentAddGen = async (kind: ComposerMode, a: Extract<AgentToolAction, { type: 'add_image_gen' | 'add_video_gen' }>): Promise<AgentToolResult> => {
    const prompt = a.prompt.trim().slice(0, MAX_PROMPT_LEN);
    const fm = agentModel(kind, a.model);
    if (!fm) return { action: a, ok: false, note: kind === 'image' ? '没有可用的图片生成模型' : '没有可用的视频生成模型' };
    startGenDraft(kind);
    const id = selectedIdRef.current;
    if (!id) return { action: a, ok: false, note: '创建生成节点失败' };
    const model = fm.model;
    const defs = pickModelDefaults(model, kind, {});
    const ratio = a.ratio && model.ratios.includes(a.ratio) ? a.ratio : (defs.ratio || model.ratios[0] || (kind === 'image' ? '1:1' : '16:9'));
    const resolution = a.resolution && model.resolutions.includes(a.resolution) ? a.resolution : (defs.resolution || model.resolutions[0] || '');
    const patch: Partial<ComposerState> = {
      channelId: fm.channelId, modelKey: model.key, prompt, ratio, resolution,
    };
    if (kind === 'video') {
      const vmode = (a as Extract<AgentToolAction, { type: 'add_video_gen' }>).mode;
      const dur = (a as Extract<AgentToolAction, { type: 'add_video_gen' }>).duration;
      patch.videoMode = (vmode && (model.modes || []).includes(vmode) ? vmode : autoPickVideoMode(model.modes || [], agentRefsFromIds(a.refIds).length)) as VideoMode | '';
      patch.duration = typeof dur === 'number' && model.durations.includes(dur) ? dur : (defs.duration || model.durations[0] || 5);
    }
    updateComposer(patch);
    const refs = agentRefsFromIds(a.refIds);
    if (refs.length) addRefsToComposer(refs, kind);
    if (a.run === true) {
      const ok = await submitNode(id);
      return { action: a, ok, note: ok ? `已创建${kind === 'image' ? '图片' : '视频'}生成节点并提交任务` : `已创建${kind === 'image' ? '图片' : '视频'}生成节点，但提交失败（请检查提示词、参考素材与模型能力）` };
    }
    return { action: a, ok: true, note: `已创建${kind === 'image' ? '图片' : '视频'}生成节点（草稿）` };
  };

  const executeAgentAction = async (a: AgentToolAction): Promise<AgentToolResult> => {
    const nodes = () => nodesRef.current;
    switch (a.type) {
      case 'layout': runLayout(); return { action: a, ok: true, note: '已整理画布布局' };
      case 'fit': fitView(); return { action: a, ok: true, note: '已适应视图' };
      case 'add_text': {
        const text = a.text.trim();
        if (!text) return { action: a, ok: false, note: '文本内容为空' };
        const n = addTextNode(text.slice(0, 20000), a.title?.trim().slice(0, 80) || undefined);
        return { action: a, ok: true, note: `已添加文本节点（${n.id}）` };
      }
      case 'add_image_gen': return agentAddGen('image', a);
      case 'add_video_gen': return agentAddGen('video', a);
      case 'add_panorama': {
        const prompt = a.prompt.trim().slice(0, MAX_PROMPT_LEN);
        const fm = agentModel('image', a.model);
        if (!fm) return { action: a, ok: false, note: '没有可用的图片生成模型' };
        startGenDraft('image', undefined, { panorama: true });
        const id = selectedIdRef.current;
        if (!id) return { action: a, ok: false, note: '创建全景节点失败' };
        updateComposer({ channelId: fm.channelId, modelKey: fm.model.key, prompt });
        if (a.run === true) {
          const ok = await submitNode(id);
          return { action: a, ok, note: ok ? '已创建全景图节点并提交任务' : '已创建全景图节点，但提交失败' };
        }
        return { action: a, ok: true, note: '已创建全景图 360° 节点（草稿）' };
      }
      case 'update_node': {
        const node = nodes().find((n) => n.id === a.id);
        if (!node) return { action: a, ok: false, note: `节点不存在：${a.id}` };
        const kind = genKindOf(node.type);
        if (kind) {
          const c = composerFor(node);
          if (!c) return { action: a, ok: false, note: '该节点不可编辑' };
          let next = c;
          if (typeof a.prompt === 'string') next = reconcileComposer({ ...next, prompt: a.prompt.slice(0, MAX_PROMPT_LEN) }, channelsRef.current);
          if (typeof a.title === 'string' && a.title.trim()) next = { ...next, title: a.title.trim().slice(0, 80) } as ComposerState;
          writeComposer(node.id, next);
          syncNodeFromComposer(node.id, next);
          if (typeof a.title === 'string' && a.title.trim()) {
            const t = a.title.trim().slice(0, 80);
            applyNodes(nodesRef.current.map((n) => (n.id === node.id ? { ...n, title: t } : n)));
          }
          markDirty(SAVE_DEBOUNCE);
          return { action: a, ok: true, note: `已更新节点 ${node.id}` };
        }
        if (typeof a.text === 'string' || (typeof a.title === 'string' && a.title.trim())) {
          pushHistory();
          const t = typeof a.title === 'string' ? a.title.trim().slice(0, 80) : '';
          applyNodes(nodes().map((n) => (n.id === node.id ? {
            ...n,
            ...(typeof a.text === 'string' ? { text: a.text.slice(0, 20000) } : {}),
            ...(t ? { title: t } : {}),
          } : n)));
          markDirty(SAVE_DEBOUNCE);
          return { action: a, ok: true, note: `已更新节点 ${node.id}` };
        }
        return { action: a, ok: false, note: '没有可更新的字段' };
      }
      case 'connect': {
        const from = nodes().find((n) => n.id === a.from);
        const to = nodes().find((n) => n.id === a.to);
        if (!from || !to) return { action: a, ok: false, note: '连线端点节点不存在' };
        const chk = canConnect(edgesRef.current, a.from, a.to);
        if (!chk.ok) return { action: a, ok: false, note: chk.reason === 'duplicate' ? '这两个节点已经连线' : chk.reason === 'self' ? '不能连接自己' : '不允许这样连接（会形成环路）' };
        pushHistory();
        applyEdges([...edgesRef.current, { id: uid('edge'), from: a.from, to: a.to }]);
        markDirty(SAVE_DEBOUNCE);
        return { action: a, ok: true, note: `已连接 ${a.from} → ${a.to}` };
      }
      case 'disconnect': {
        const hit = edgesRef.current.filter((e) => e.from === a.from && e.to === a.to);
        if (hit.length === 0) return { action: a, ok: false, note: '没有找到对应的连线' };
        pushHistory();
        applyEdges(edgesRef.current.filter((e) => !(e.from === a.from && e.to === a.to)));
        markDirty(SAVE_DEBOUNCE);
        return { action: a, ok: true, note: `已断开 ${a.from} → ${a.to}` };
      }
      case 'delete_nodes': {
        const ids = a.ids.filter((id) => nodes().some((n) => n.id === id));
        if (ids.length === 0) return { action: a, ok: false, note: '要删除的节点都不存在' };
        deleteNodes(ids, { silent: true });
        return { action: a, ok: true, note: `已删除 ${ids.length} 个节点` };
      }
      case 'run_nodes': {
        const pool = a.ids && a.ids.length ? a.ids : nodes().map((n) => n.id);
        const runnable = collectRunnable(pool);
        if (runnable.length === 0) return { action: a, ok: false, note: '没有可运行的生成节点（需要已有提示词并选好模型）' };
        let ok = 0;
        for (const id of runnable) { if (await submitNode(id, { keepSelection: true })) ok += 1; }
        return { action: a, ok: ok > 0, note: `已提交 ${ok}/${runnable.length} 个生成任务` };
      }
      case 'group_nodes': {
        const ids = Array.from(new Set(a.ids.filter((id) => nodes().some((n) => n.id === id))));
        if (ids.length < 2) return { action: a, ok: false, note: '打组至少需要 2 个存在的节点' };
        pushHistory();
        const usedTitles = new Set(groupsRef.current.map((g) => g.title));
        let n = groupsRef.current.length + 1;
        while (usedTitles.has(`分组 ${n}`)) n += 1;
        const gid = uid('grp');
        const title = a.title?.trim().slice(0, 60) || `分组 ${n}`;
        applyGroups([
          ...groupsRef.current.map((g) => ({ ...g, memberIds: g.memberIds.filter((m) => !ids.includes(m)) })).filter((g) => g.memberIds.length > 0),
          { id: gid, title, memberIds: ids },
        ]);
        setSelection([], null);
        selectedGroupIdRef.current = gid;
        setSelectedGroupId(gid);
        markDirty(SAVE_DEBOUNCE);
        addAgentLog(`Agent 打组 ${ids.length} 个节点`);
        return { action: a, ok: true, note: `已将 ${ids.length} 个节点打组为「${title}」` };
      }
      case 'select_nodes': {
        const ids = a.ids.filter((id) => nodes().some((n) => n.id === id));
        if (ids.length === 0) return { action: a, ok: false, note: '要选中的节点都不存在' };
        setSelection(ids, ids[0]);
        return { action: a, ok: true, note: `已选中 ${ids.length} 个节点` };
      }
      default:
        return { action: a as AgentToolAction, ok: false, note: '不支持的动作' };
    }
  };

  const sendAgentMessage = async (text: string): Promise<void> => {
    const message = text.trim();
    if (!message || agentBusyRef.current) return;
    agentBusyRef.current = true;
    setAgentBusy(true);
    const history = agentMessages
      .filter((m) => !m.pending && !m.error && m.text.trim())
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.text }));
    const anchor_canvas = currentIdRef.current;
    setAgentMessages((prev) => [...prev, { id: uid('msg'), role: 'user' as const, text: message }, { id: uid('msg'), role: 'assistant' as const, text: '', pending: true }]);
    try {
      const reply = await requestCanvasAgent(message, history, buildAgentContext());
      if (currentIdRef.current !== anchor_canvas) {
        setAgentMessages((prev) => prev.map((m, i) => (i === prev.length - 1 && m.pending ? { ...m, text: '画布已切换，这条回复未应用到当前画布。', error: true, pending: false } : m)));
        return;
      }
      const results: AgentToolResult[] = [];
      for (const action of reply.actions) {
        if (currentIdRef.current !== anchor_canvas) break;
        results.push(await executeAgentAction(action));
      }
      setAgentMessages((prev) => {
        const next = [...prev];
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i].pending) { next[i] = { ...next[i], text: reply.reply, actions: results, pending: false }; break; }
        }
        return next;
      });
      if (reply.model) setAgentStatus((prev) => ({ available: true, model: reply.model, protocol: prev?.protocol || '', channelName: prev?.channelName || '' }));
      addAgentLog(`Agent：${results.length ? `执行了 ${results.length} 个动作` : '仅对话回复'}`);
    } catch (err) {
      setAgentMessages((prev) => {
        const next = [...prev];
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i].pending) { next[i] = { ...next[i], text: errorMessage(err, 'Agent 请求失败'), error: true, pending: false }; break; }
        }
        return next;
      });
    } finally {
      agentBusyRef.current = false;
      setAgentBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (document.querySelector('.modal-overlay')) return;
    if (document.querySelector('.cv-pano-overlay')) {
      if (key === 'escape') { e.preventDefault(); setPanoView(null); }
      return;
    }
    if (document.querySelector('.cv-ctx-menu')) return;
    if (shortcutsOpen) {
      if (key === 'escape' || key === '?' || key === 'f1') { e.preventDefault(); setShortcutsOpen(false); }
      return;
    }
    if (mod && key === 's') { e.preventDefault(); void doSaveRef.current(); return; }
    if (isTypingTarget(e.target)) return;
    if (mod && key === 'a') {
      e.preventDefault();
      const all = nodesRef.current.map((n) => n.id);
      if (all.length > 0) setSelection(all, all[0]);
      return;
    }
    if (mod && key === 'g') {
      e.preventDefault();
      if (e.shiftKey) { if (selectedGroupIdRef.current) ungroupGroup(selectedGroupIdRef.current); }
      else groupSelected();
      return;
    }
    if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && key === 'y') { e.preventDefault(); redo(); return; }
    if (mod && key === 'c') { if (copySelected()) e.preventDefault(); return; }
    if (mod && key === 'v') { e.preventDefault(); pasteClipboard(); return; }
    if (mod && key === 'd') { e.preventDefault(); if (copySelected(true)) pasteClipboard(); return; }
    if (mod || e.altKey) return;
    if (key === '?' || key === 'f1') { e.preventDefault(); setShortcutsOpen(true); return; }
    if (key === 'delete' || key === 'backspace') {
      if (selectedEdgeIdRef.current) { e.preventDefault(); deleteEdge(selectedEdgeIdRef.current); return; }
      if (selectedGroupIdRef.current) { e.preventDefault(); deleteGroup(selectedGroupIdRef.current); return; }
      if (selectedIdsRef.current.length > 0) { e.preventDefault(); deleteNodes(selectedIdsRef.current); return; }
      return;
    }
    if (key === 'escape') {
      if (linkingRef.current) { cancelLinkRef.current(); return; }
      if (quickAddPosRef.current) { closeQuickAdd(); return; }
      if (searchOpenRef.current) { setSearchOpen(false); return; }
      if (addOpenRef.current) { setAddOpen(false); return; }
      if (selectedIdRef.current || selectedEdgeIdRef.current || selectedIdsRef.current.length > 0 || selectedGroupIdRef.current) clearSelection();
      return;
    }
    if (e.code === 'Space') {
      const t = e.target as HTMLElement | null;
      if (t && typeof t.closest === 'function' && t.closest('button, a, [role="button"], [role="tab"]')) return;
      e.preventDefault();
      if (!spaceHeldRef.current) { spaceHeldRef.current = true; setSpaceHeld(true); }
    }
  };
  const onKeyUp = (e: KeyboardEvent): void => {
    if (e.code === 'Space' && spaceHeldRef.current) {
      spaceHeldRef.current = false;
      setSpaceHeld(false);
    }
  };
  const keyDownRef = useRef(onKeyDown);
  keyDownRef.current = onKeyDown;
  const keyUpRef = useRef(onKeyUp);
  keyUpRef.current = onKeyUp;

  useEffect(() => {
    const kd = (e: KeyboardEvent) => keyDownRef.current(e);
    const ku = (e: KeyboardEvent) => keyUpRef.current(e);
    const blur = () => {
      if (spaceHeldRef.current) { spaceHeldRef.current = false; setSpaceHeld(false); }
    };
    window.addEventListener('keydown', kd);
    window.addEventListener('keyup', ku);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', kd);
      window.removeEventListener('keyup', ku);
      window.removeEventListener('blur', blur);
    };
  }, []);

  // ======================================================================
  // Derived view data
  // ======================================================================
  const counts: HubCounts = useMemo(() => {
    const c: HubCounts = { text: 0, image: 0, video: 0, audio: 0, assets: assetsTotal, templates: templateCount };
    for (const n of nodes) {
      if (n.type === 'text') c.text += 1;
      else if (n.type === 'image' || n.type === 'image_gen') c.image += 1;
      else if (n.type === 'video' || n.type === 'video_gen') c.video += 1;
      else if (n.type === 'audio') c.audio += 1;
    }
    return c;
  }, [nodes, assetsTotal, templateCount]);

  const selectedNode = useMemo(() => nodes.find((n) => n.id === selectedId) || null, [nodes, selectedId]);

  // The composer anchors 14px under the selected node's real bottom edge. Measure the rendered card
  // (layout height, unaffected by world zoom) and fall back to estimateNodeHeight until measured.
  const worldRef = useRef<HTMLDivElement | null>(null);
  const [anchorHeight, setAnchorHeight] = useState(0);
  useEffect(() => {
    if (!selectedId) { setAnchorHeight(0); return; }
    const measure = (): void => {
      const el = worldRef.current?.querySelector<HTMLElement>(`.cv-node[data-node-id="${selectedId}"]`);
      const h = el ? el.offsetHeight : 0;
      setAnchorHeight((prev) => (prev === h ? prev : h));
    };
    measure();
    const el = worldRef.current?.querySelector<HTMLElement>(`.cv-node[data-node-id="${selectedId}"]`);
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [selectedId, selectedNode?.type, selectedNode?.y, selectedNode?.ratio, selectedNode?.genStatus, selectedNode?.genError, selectedNode?.text, selectedNode?.outputFormat, selectedNode?.duration]);

  const selectedDraft = useMemo<ComposerState | null>(() => {
    if (!selectedNode) return null;
    return composers[selectedNode.id] || buildNodeComposer(selectedNode, channels);
  }, [selectedNode, composers, channels]);

  const currentModelName = useMemo(() => {
    if (!selectedDraft) return '';
    const f = flatModels(channels, selectedDraft.mode).find((x) => x.channelId === selectedDraft.channelId && x.model.key === selectedDraft.modelKey);
    return f?.model.name || '';
  }, [channels, selectedDraft]);

  // 图片浮动工具条：仅当恰好选中一个带 url 的图片（媒体）节点时出现。
  const imgToolNode = (selectedIds.length === 1 && selectedNode && selectedNode.type === 'image' && selectedNode.url) ? selectedNode : null;

  const userInitial = ((user?.name || 'U').trim().slice(0, 1) || 'U').toUpperCase();

  // Floating multi-select toolbar position: centred above the selection's bounding box, clamped on screen.
  const selBarPos = useMemo(() => {
    if (selectedIds.length < 2) return null;
    const picked = new Set(selectedIds);
    let minX = Infinity, minY = Infinity, maxX = -Infinity;
    for (const n of nodes) {
      if (!picked.has(n.id)) continue;
      minX = Math.min(minX, n.x);
      maxX = Math.max(maxX, n.x + nodeWidth(n.type));
      minY = Math.min(minY, n.y);
    }
    if (!Number.isFinite(minX)) return null;
    const left = clamp(((minX + maxX) / 2) * viewport.zoom + viewport.x, 170, Math.max(170, window.innerWidth - 170));
    const top = Math.max(76, minY * viewport.zoom + viewport.y - 14);
    return { left, top };
  }, [nodes, selectedIds, viewport]);
  const runnableSelected = selectedIds.length > 1 ? collectRunnable(selectedIds) : [];

  const onEmptyAction = (a: EmptyAction): void => {
    if (a === 'image') startGenDraft('image');
    else if (a === 'video') startGenDraft('video');
    else if (a === 'text') addTextNode();
    else openAssets({});
  };

  // ======================================================================
  // Render
  // ======================================================================
  return (
    <div className={`cv-root${panning ? ' is-panning' : ''}${spaceHeld ? ' is-space' : ''}${tool === 'hand' ? ' is-hand' : ''}`}>
      <div className="cv-surface" ref={surfaceRef} onPointerDown={onSurfacePointerDown} onDoubleClick={onSurfaceDoubleClick} onContextMenu={onSurfaceContextMenu}>
        {showGrid && (
          <div
            className="cv-grid"
            style={{ backgroundSize: `${24 * viewport.zoom}px ${24 * viewport.zoom}px`, backgroundPosition: `${viewport.x}px ${viewport.y}px` }}
          />
        )}
        <div className="cv-glow" />
        <div className="cv-world" ref={worldRef} style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`, transformOrigin: '0 0' }}>
          {groups.map((g) => (
            <CvGroupFrame
              key={g.id}
              group={g}
              nodes={nodes}
              selected={selectedGroupId === g.id}
              onSelect={(id) => selectGroup(id)}
              onHeaderPointerDown={startGroupDrag}
              onUngroup={ungroupGroup}
              onDelete={deleteGroup}
            />
          ))}
          <CvEdges
            nodes={nodes}
            edges={edges}
            selectedEdgeId={selectedEdgeId}
            tempLink={tempLink}
            onSelectEdge={(id) => selectEdge(id)}
            onDeleteEdge={deleteEdge}
          />
          {nodes.map((n) => (
            <CvNode
              key={n.id}
              node={n}
              selected={selectedIds.includes(n.id)}
              linking={linking}
              busy={busyNodeId === n.id}
              onHeaderPointerDown={startNodeDrag}
              onTextChange={onTextChange}
              onTextFocus={onTextFocus}
              onDuplicate={duplicateNode}
              onDelete={deleteNode}
              onOutputPointerDown={startLink}
              onUseAsRef={useNodeAsRef}
              onSaveAsset={(id) => { void saveGenAsset(id); }}
              onRetry={(id) => { void regenerateNode(id); }}
              onOpenPanorama={(n) => setPanoView(n)}
            />
          ))}
          {imgToolNode && (
            <CvImageToolbar
              left={imgToolNode.x}
              top={imgToolNode.y - 92}
              scale={viewport.zoom}
              busy={imgToolBusy}
              onReplace={() => {
                const input = document.createElement('input');
                input.type = 'file';
                input.accept = 'image/*';
                input.onchange = () => {
                  const f = input.files && input.files[0];
                  if (f) void replaceImageNode(imgToolNode.id, f);
                };
                input.click();
              }}
              onDownload={() => { void downloadImageNode(imgToolNode); }}
              onSaveAsset={() => notify('该图片已在资产库中，可在右侧素材抽屉查看', 'info')}
              onCrop={() => setCropTarget({ nodeId: imgToolNode.id, src: imgToolNode.url || '', name: imgToolNode.name || imgToolNode.title || 'image' })}
              onSplit={() => setSplitTarget({ nodeId: imgToolNode.id, src: imgToolNode.url || '', name: imgToolNode.name || imgToolNode.title || 'image' })}
            />
          )}
          {marquee && (
            <div className="cv-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />
          )}
          {guides.v.map((x) => (
            <div key={`gv-${x}`} className="cv-guide cv-guide-v" style={{ left: x }} />
          ))}
          {guides.h.map((y) => (
            <div key={`gh-${y}`} className="cv-guide cv-guide-h" style={{ top: y }} />
          ))}
          {selectedNode && selectedDraft && (
            <div
              className="cv-composer-anchor"
              style={{ left: selectedNode.x, top: selectedNode.y + (anchorHeight || estimateNodeHeight(selectedNode)) + 14, width: composerWidth(selectedNode) }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <CvComposer
                key={selectedNode.id}
                composer={selectedDraft}
                onChange={updateComposer}
                channels={channels}
                modelsLoaded={modelsLoaded}
                submitting={submittingIds.includes(selectedNode.id)}
                focusSignal={focusNodeId === selectedNode.id ? focusSeq : 0}
                extraHint={extraHint}
                modeLocked={isGenNodeType(selectedNode.type)}
                upstream={composerUpstreamRefs(nodes, edges, selectedNode.id)}
                onSubmit={() => { void handleComposerSubmit(); }}
                onAddSelectedNode={addSelectedNodeToRefs}
                onOpenAssetPick={() => openAssets({ pickMode: true, initialType: selectedDraft.mode === 'image' ? 'image' : 'all', hint: '选择素材作为参考，点击缩略图即可添加' })}
                onUploadFiles={(files) => { void uploadFiles(files, 'refs'); }}
              />
            </div>
          )}
        </div>

        {!booting && !loadError && nodes.length === 0 && (
          <CvEmptyState onUpload={() => pageFileRef.current?.click()} onOpenAssets={() => openAssets({})} onAction={onEmptyAction} />
        )}

        {booting && (
          <div className="cv-booting"><Spinner size={22} /><span>正在打开画布…</span></div>
        )}

        {!booting && loadError && !currentId && (
          <div className="cv-boot-error">
            <strong>画布加载失败</strong>
            <span>{loadError}</span>
            <button type="button" className="cv-btn cv-btn-primary" onClick={() => { void bootRef.current(); }}>重试</button>
          </div>
        )}
      </div>

      <CvHub
        counts={counts}
        pinned={hubPinned}
        collapsed={hubCollapsed}
        canvases={canvases}
        currentId={currentId}
        currentTitle={title}
        saveState={saveState}
        saveAt={saveAt}
        onTogglePin={toggleHubPin}
        onCollapse={(c) => setHubCollapsed(c)}
        onOpenCanvas={(id) => { void openCanvasRef.current(id); }}
        onCreateCanvas={() => { void createCanvas(); }}
        onRenameCanvas={renameCanvas}
        onDuplicateCanvas={() => { void duplicateCanvas(); }}
        onDeleteCanvas={() => { void deleteCanvas(); }}
        onSave={() => { void doSaveRef.current(); }}
        onSector={handleSector}
      />

      <CvTopbar
        credits={user?.credits ?? 0}
        agentOpen={drawer?.kind === 'agent'}
        assetsOpen={drawer?.kind === 'assets' && !drawer.pickMode}
        onToggleAgent={toggleAgentDrawer}
        onOpenAssets={toggleAssetsDrawer}
        onHome={() => navigate('/canvas')}
        onExportJson={handleExportJson}
        onImportJson={handleImportJson}
      />

      <CvToolbar
        tool={tool}
        canUndo={undoCount > 0}
        canRedo={redoCount > 0}
        showGrid={showGrid}
        initial={userInitial}
        addOpen={addOpen}
        onAddOpenChange={(open) => { setAddOpen(open); if (open) closeQuickAdd(); }}
        onTool={(t) => setTool(t)}
        onSearch={() => { setAddOpen(false); closeQuickAdd(); setSearchOpen(true); }}
        onLayout={runLayout}
        onUndo={undo}
        onRedo={redo}
        onToggleGrid={toggleGrid}
        onFit={() => fitView()}
        onClear={clearCanvas}
        onHome={() => navigate('/canvas')}
        onAddText={() => { addTextNode(); setAddOpen(false); }}
        onAddImage={() => { startGenDraft('image'); setAddOpen(false); }}
        onAddVideo={() => { startGenDraft('video'); setAddOpen(false); }}
        onAddPanorama={() => { startGenDraft('image', undefined, { panorama: true }); setAddOpen(false); }}
        onOpenAudio={() => { setAddOpen(false); openAssets({ initialType: 'audio', hint: '上传音频或从素材库选择音频，点击缩略图即可添加到画布' }); }}
        onUpload={() => { setAddOpen(false); pageFileRef.current?.click(); }}
        onOpenAssets={() => { setAddOpen(false); openAssets({}); }}
        onOpenAll={() => { setAddOpen(false); setAllOpen(true); }}
      />

      <CvZoombar
        canUndo={undoCount > 0}
        canRedo={redoCount > 0}
        onUndo={undo}
        onRedo={redo}
        showGrid={showGrid}
        onToggleGrid={toggleGrid}
        zoom={viewport.zoom}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        onZoomOut={() => zoomAtCenter(1 / 1.2)}
        onZoomIn={() => zoomAtCenter(1.2)}
        onZoomTo={(z) => zoomTo(z)}
        onFit={() => fitView()}
        minimapOn={showMinimap}
        onToggleMinimap={() => setShowMinimap((v) => !v)}
        onHelp={() => setShortcutsOpen(true)}
      />

      {showMinimap && nodes.length > 0 && (
        <CvMinimap nodes={nodes} viewport={viewport} onJump={jumpToWorld} />
      )}

      <CvDrawers
        drawer={drawer}
        assetVersion={assetVersion}
        uploading={uploading}
        nodes={nodes}
        edgeCount={edges.length}
        selectedNode={selectedNode}
        mode={selectedDraft?.mode || 'image'}
        modelName={currentModelName}
        assetCount={assetsTotal}
        templateCount={templateCount}
        log={agentLog}
        onClose={closeDrawer}
        onPickAsset={handlePickAsset}
        onUploadFiles={(files, projectId) => { void uploadFiles(files, 'assets', projectId); }}
        onUseTemplate={handleUseTemplate}
        onAgentAction={handleAgentAction}
        agentMessages={agentMessages}
        agentBusy={agentBusy}
        agentModelName={agentStatus?.available ? agentStatus.model : ''}
        onAgentSend={(text) => { void sendAgentMessage(text); }}
      />

      {searchOpen && (
        <CvSearch nodes={nodes} onPick={centerOnNode} onClose={() => setSearchOpen(false)} />
      )}

      <CvAllFeatures open={allOpen} onClose={() => setAllOpen(false)} onFeature={handleFeature} />

      {selBarPos && selectedIds.length > 1 && createPortal(
        <CvSelectionBar
          left={selBarPos.left}
          top={selBarPos.top}
          count={selectedIds.length}
          runnableCount={runnableSelected.length}
          running={batchRunning}
          onRunAll={() => { void runSelected(); }}
          onGroup={groupSelected}
          onAskAi={askAiForSelection}
        />,
        document.body,
      )}

      {quickAdd && createPortal(
        <CvAddNode
          position={quickAdd}
          onAddText={quickAddText}
          onAddImage={quickAddImage}
          onAddVideo={quickAddVideo}
          onAddPanorama={quickAddPanorama}
          onOpenAudio={quickAddAudio}
          onUpload={quickAddUpload}
          onOpenAssets={quickAddAssets}
          onOpenAll={quickAddAll}
          onLayout={runLayout}
          onFit={() => fitView()}
          onClose={closeQuickAdd}
        />,
        document.body,
      )}

      {shortcutsOpen && createPortal(<CvShortcuts onClose={() => setShortcutsOpen(false)} />, document.body)}

      {menu && <CvContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}

      {cropTarget && (
        <CvCropDialog
          key={`${cropTarget.nodeId}:${cropTarget.src}`}
          open
          src={cropTarget.src}
          filename={cropTarget.name}
          busy={cropBusy}
          onCancel={() => { if (!cropBusy) setCropTarget(null); }}
          onApply={applyCrop}
        />
      )}

      {splitTarget && (
        <CvSplitDialog
          key={`${splitTarget.nodeId}:${splitTarget.src}`}
          open
          src={splitTarget.src}
          filename={splitTarget.name}
          busy={imgToolBusy}
          onClose={() => { if (!imgToolBusy) setSplitTarget(null); }}
          onConfirm={(files) => { void applySplit(files); }}
        />
      )}

      {panoView && createPortal(
        <div
          className="cv-pano-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="全景查看"
          tabIndex={-1}
          autoFocus
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setPanoView(null); } }}
          onPointerDown={(e) => { if (e.target === e.currentTarget) setPanoView(null); }}
        >
          {(() => {
            const panoUrl = panoUrlOf(panoView);
            if (!panoUrl) return <div className="cv-pano-overlay-empty">这张全景图暂时没有可显示的图片</div>;
            return <CvPanoramaViewer key={panoView.id} url={panoUrl} className="cv-pano-full" initialFov={85} ariaLabel={panoView.title || panoView.name || '360° 全景图'} />;
          })()}
          <button type="button" className="cv-pano-overlay-close" title="关闭 (Esc)" aria-label="关闭全景查看" onClick={() => setPanoView(null)}>✕</button>
        </div>,
        document.body,
      )}

      <ConfirmDialog
        open={clearAsk}
        title="清空画布"
        description="将移除画布上的全部节点与连线，清空后可通过撤销恢复。"
        confirmText="清空画布"
        danger
        onConfirm={() => { setClearAsk(false); clearCanvas(); }}
        onClose={() => setClearAsk(false)}
      />

      <ConfirmDialog
        open={Boolean(importAsk)}
        title="导入画布 JSON"
        description={importAsk
          ? `将${importAsk.title ? `以「${importAsk.title}」为标题，` : ''}用导入的 ${countDocSummary(importAsk.doc).nodes} 个节点、${countDocSummary(importAsk.doc).edges} 条连线、${countDocSummary(importAsk.doc).groups} 个分组替换当前画布内容；导入后可撤销恢复。`
          : ''}
        confirmText="导入并替换"
        onConfirm={confirmImport}
        onClose={() => setImportAsk(null)}
      />

      <input
        ref={pageFileRef}
        type="file"
        multiple
        accept="image/*,video/*,audio/*"
        className="cv-hidden-file"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = '';
          if (files.length > 0) void uploadFiles(files, 'nodes');
        }}
      />
    </div>
  );
}
