// language: TypeScript, file: frontend/src/pages/CanvasPage.tsx
// 幕光 Studio 2.0 — 「画布」workspace: dark full-viewport infinite canvas studio with ADX-style hub dial,
// ZZAI-style floating chrome, node graph (text / media / image_gen / video_gen), undo/redo, autosave and polling.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import '../styles/canvas.css';
import { useNavigate } from 'react-router-dom';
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
import CvDrawers from '../components/canvas/CvDrawers';
import type { AgentAction } from '../components/canvas/CvDrawers';
import CvEmptyState from '../components/canvas/CvEmptyState';
import type { EmptyAction } from '../components/canvas/CvEmptyState';
import {
  MAX_PROMPT_LEN, MAX_ZOOM, MEDIA_WIDTH, MIN_ZOOM, TEXT_WIDTH, UNDO_LIMIT,
  autoPickVideoMode, buildNodeComposer, canConnect, checkComposer, clamp, clone, composerModeForNode,
  composerUpstreamRefs, composerWidth, createDefaultComposer, errorMessage,
  estimateNodeHeight, extFromMime, flatModels, imageCredits, isActiveGenStatus, isGenNodeType, isTypingTarget,
  layoutNodes, nodeLabel, nodeToAssetRef, nodeWidth, normalizeDoc, normalizeGenStatus, pickModelDefaults,
  reconcileComposer, serializeDoc, summaryOf, uid, upstreamRefs, videoCredits,
} from '../components/canvas/cvDoc';
import { getNodeHeight } from '../components/canvas/cvNodeMetrics';
import type {
  AgentLogEntry, AssetFilterType, CanvasEdge, CanvasFull, CanvasNode, CanvasNodeType, CanvasSummary, ComposerMode,
  ComposerState, CvTool, DrawerState, GenStatus, HubCounts, SaveState, TempLink, UploadTarget, VideoMode, Viewport,
} from '../components/canvas/cvTypes';

interface Snapshot {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

const LAST_KEY = 'mg_canvas_last';
const HUB_PIN_KEY = 'mg_canvas_hub_pinned';
const SAVE_DEBOUNCE = 1500;
const VIEWPORT_DEBOUNCE = 2000;

function sortCanvases(list: CanvasSummary[]): CanvasSummary[] {
  return [...list].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

function parseTime(s?: string | null): number {
  if (!s) return NaN;
  return Date.parse(String(s).replace(' ', 'T'));
}

// Best-effort persistence when the tab is closing / the page unmounts with unsaved edits.
function saveKeepalive(id: string, title: string, nodes: CanvasNode[], edges: CanvasEdge[], viewport: Viewport): void {
  try {
    const body = JSON.stringify({ title, data: serializeDoc(nodes, edges, viewport) });
    void fetch(`/api/canvases/${encodeURIComponent(id)}`, {
      method: 'PATCH', credentials: 'include', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body,
    }).catch(() => undefined);
  } catch {
    /* ignore */
  }
}

export default function CanvasPage() {
  const navigate = useNavigate();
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
  const [searchOpen, setSearchOpen] = useState(false);
  const searchOpenRef = useRef(false);
  searchOpenRef.current = searchOpen;
  const [allOpen, setAllOpen] = useState(false);
  const allOpenRef = useRef(false);
  allOpenRef.current = allOpen;
  const [clearAsk, setClearAsk] = useState(false);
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
  const [submittingNodeId, setSubmittingNodeId] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const [focusNodeId, setFocusNodeId] = useState<string | null>(null);
  const [focusSeq, setFocusSeq] = useState(0);
  const [extraHint, setExtraHint] = useState('');

  // ---------- agent log ----------
  const [agentLog, setAgentLog] = useState<AgentLogEntry[]>([]);
  const addAgentLog = (text: string) => setAgentLog((prev) => [{ at: new Date().toISOString(), text }, ...prev].slice(0, 14));

  // ---------- refs for DOM ----------
  const surfaceRef = useRef<HTMLDivElement>(null);
  const pageFileRef = useRef<HTMLInputElement>(null);
  const pollBusyRef = useRef(false);

  // ======================================================================
  // Stable document mutators
  // ======================================================================
  const applyNodes = useCallback((next: CanvasNode[]) => { nodesRef.current = next; setNodes(next); }, []);
  const applyEdges = useCallback((next: CanvasEdge[]) => { edgesRef.current = next; setEdges(next); }, []);
  const applyViewport = useCallback((next: Viewport) => { viewportRef.current = next; setViewport(next); }, []);
  const syncHistory = useCallback(() => { setUndoCount(undoRef.current.length); setRedoCount(redoRef.current.length); }, []);
  const pushHistory = useCallback(() => {
    undoRef.current = [...undoRef.current, { nodes: clone(nodesRef.current), edges: clone(edgesRef.current) }].slice(-UNDO_LIMIT);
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
    const payload = { title: titleRef.current, data: serializeDoc(nodesRef.current, edgesRef.current, viewportRef.current) };
    try {
      const res = await patch<{ canvas: CanvasSummary }>(`/canvases/${encodeURIComponent(id)}`, payload);
      if (res?.canvas) {
        const s = res.canvas;
        setCanvases((list) => sortCanvases(list.map((c) => (c.id === s.id ? { ...c, ...s, title: titleRef.current } : c))));
      }
      const at = Date.now();
      saveAtRef.current = at;
      setSaveAt(at);
      savingRef.current = false;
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

  const flushSave = async (): Promise<void> => {
    if (!currentIdRef.current || !loadedRef.current) return;
    if (savingRef.current) {
      saveAgainRef.current = true;
      for (let i = 0; i < 80 && savingRef.current; i++) await new Promise((r) => setTimeout(r, 50));
    }
    if (dirtyRef.current) await doSaveRef.current();
  };

  // ======================================================================
  // Canvas library operations
  // ======================================================================
  const openCanvas = async (id: string, opts?: { skipFlush?: boolean }): Promise<void> => {
    if (!opts?.skipFlush && loadedRef.current) {
      if (id === currentIdRef.current) return;
      await flushSave();
    }
    loadedRef.current = false;
    clearSaveTimers();
    setBooting(true);
    try {
      const res = await api<{ canvas: CanvasFull }>(`/canvases/${encodeURIComponent(id)}`);
      const c = res.canvas;
      const doc = normalizeDoc(c.data);
      currentIdRef.current = c.id;
      setCurrentId(c.id);
      const t = c.title || '未命名画布';
      titleRef.current = t;
      setTitle(t);
      applyNodes(doc.nodes);
      applyEdges(doc.edges);
      applyViewport(doc.viewport);
      undoRef.current = [];
      redoRef.current = [];
      syncHistory();
      textSessionRef.current = null;
      selectedIdRef.current = null; setSelectedId(null);
      selectedEdgeIdRef.current = null; setSelectedEdgeId(null);
      applyComposers({});
      dirtyRef.current = false; saveAgainRef.current = false;
      setSaveState('saved');
      const parsed = parseTime(c.updatedAt);
      const at = Number.isFinite(parsed) ? parsed : Date.now();
      saveAtRef.current = at; setSaveAt(at);
      try { localStorage.setItem(LAST_KEY, c.id); } catch { /* ignore */ }
      setLoadError('');
      loadedRef.current = true;
    } catch (e) {
      const msg = errorMessage(e, '打开画布失败');
      setLoadError(msg);
      notifyRef.current(msg, 'error');
    } finally {
      setBooting(false);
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
      const pick = list.find((c) => c.id === last) || list[0];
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
      await flushSave();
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
      await flushSave();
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
    clearSaveTimers();
    dirtyRef.current = false; saveAgainRef.current = false;
    if (savingRef.current) {
      for (let i = 0; i < 80 && savingRef.current; i++) await new Promise((r) => setTimeout(r, 50));
      clearSaveTimers();
    }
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
    const onBeforeUnload = () => {
      if (dirtyRef.current && loadedRef.current && currentIdRef.current) {
        saveKeepalive(currentIdRef.current, titleRef.current, nodesRef.current, edgesRef.current, viewportRef.current);
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (dirtyRef.current && loadedRef.current && currentIdRef.current) {
        saveKeepalive(currentIdRef.current, titleRef.current, nodesRef.current, edgesRef.current, viewportRef.current);
      }
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (vpTimerRef.current !== null) window.clearTimeout(vpTimerRef.current);
    };
  }, []);

  // ======================================================================
  // Selection helpers
  // ======================================================================
  const selectNode = (id: string | null): void => {
    if (selectedIdRef.current !== id) setFocusNodeId(null);
    selectedIdRef.current = id;
    setSelectedId(id);
    if (id) {
      selectedEdgeIdRef.current = null;
      setSelectedEdgeId(null);
    }
  };
  const selectEdge = (id: string | null): void => {
    selectedEdgeIdRef.current = id;
    setSelectedEdgeId(id);
    if (id) {
      selectedIdRef.current = null;
      setSelectedId(null);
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
    redoRef.current = [...redoRef.current, { nodes: clone(nodesRef.current), edges: clone(edgesRef.current) }].slice(-UNDO_LIMIT);
    applyNodes(clone(prev.nodes));
    applyEdges(clone(prev.edges));
    if (selectedIdRef.current && !prev.nodes.some((n) => n.id === selectedIdRef.current)) { selectedIdRef.current = null; setSelectedId(null); }
    if (selectedEdgeIdRef.current && !prev.edges.some((e) => e.id === selectedEdgeIdRef.current)) { selectedEdgeIdRef.current = null; setSelectedEdgeId(null); }
    textSessionRef.current = null;
    syncHistory();
    markDirty(SAVE_DEBOUNCE);
  };

  const redo = (): void => {
    const stack = redoRef.current;
    if (stack.length === 0) return;
    const next = stack[stack.length - 1];
    redoRef.current = stack.slice(0, -1);
    undoRef.current = [...undoRef.current, { nodes: clone(nodesRef.current), edges: clone(edgesRef.current) }].slice(-UNDO_LIMIT);
    applyNodes(clone(next.nodes));
    applyEdges(clone(next.edges));
    if (selectedIdRef.current && !next.nodes.some((n) => n.id === selectedIdRef.current)) { selectedIdRef.current = null; setSelectedId(null); }
    if (selectedEdgeIdRef.current && !next.edges.some((e) => e.id === selectedEdgeIdRef.current)) { selectedEdgeIdRef.current = null; setSelectedEdgeId(null); }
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
  const nextNodePos = (width: number, height = 200) => {
    const c = visibleCenterWorld();
    const k = cascadeRef.current++ % 8;
    let x = Math.round(c.x - width / 2 + k * 32);
    let y = Math.round(c.y - height / 2 + k * 32);
    // Saved boards may already hold nodes where the cascade lands, so step past any occupied slot.
    const occupied = (px: number, py: number) => nodesRef.current.some((n) => Math.abs(n.x - px) < 48 && Math.abs(n.y - py) < 48);
    for (let step = 0; step < 24 && occupied(x, y); step++) { x += 40; y += 40; }
    return { x, y };
  };

  // ======================================================================
  // Mutations: add / delete / duplicate / text
  // ======================================================================
  const addTextNode = (text = '', nodeTitle?: string): CanvasNode => {
    pushHistory();
    const node: CanvasNode = { id: uid('txt'), type: 'text', ...nextNodePos(TEXT_WIDTH, 170), text, ...(nodeTitle ? { title: nodeTitle } : {}) };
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

  const deleteNode = (id: string): void => {
    const target = nodesRef.current.find((n) => n.id === id);
    if (!target) return;
    pushHistory();
    applyNodes(nodesRef.current.filter((n) => n.id !== id));
    applyEdges(edgesRef.current.filter((e) => e.from !== id && e.to !== id));
    if (selectedIdRef.current === id) { selectedIdRef.current = null; setSelectedId(null); }
    if (selectedEdgeIdRef.current && !edgesRef.current.some((e) => e.id === selectedEdgeIdRef.current && e.from !== id && e.to !== id)) {
      selectedEdgeIdRef.current = null; setSelectedEdgeId(null);
    }
    if (linkingRef.current === id) cancelLink();
    const drafts = { ...composersRef.current };
    if (drafts[id]) { delete drafts[id]; applyComposers(drafts); }
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`删除${nodeLabel(target.type)}节点`);
  };

  const deleteEdge = (id: string): void => {
    if (!edgesRef.current.some((e) => e.id === id)) return;
    pushHistory();
    applyEdges(edgesRef.current.filter((e) => e.id !== id));
    if (selectedEdgeIdRef.current === id) { selectedEdgeIdRef.current = null; setSelectedEdgeId(null); }
    markDirty(SAVE_DEBOUNCE);
    addAgentLog('删除连线');
  };

  const duplicateNode = (id: string): void => {
    const src = nodesRef.current.find((n) => n.id === id);
    if (!src) return;
    pushHistory();
    let copy: CanvasNode;
    if (isGenNodeType(src.type)) {
      copy = {
        ...clone(src), id: uid(src.type === 'image_gen' ? 'imgg' : 'vidg'), x: src.x + 40, y: src.y + 40,
        genId: undefined, genStatus: 'draft', genProgress: 0, genStage: '', genError: undefined,
        imageUrl: undefined, videoUrl: undefined, thumbUrl: undefined, assetId: undefined, name: undefined, createdAt: undefined,
      };
    } else {
      const prefix = src.type === 'text' ? 'txt' : src.type === 'image' ? 'img' : src.type === 'video' ? 'vid' : 'aud';
      copy = { ...clone(src), id: uid(prefix), x: src.x + 40, y: src.y + 40 };
    }
    applyNodes([...nodesRef.current, copy]);
    selectNode(copy.id);
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`复制${nodeLabel(src.type)}节点`);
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
    if (nodesRef.current.length === 0 && edgesRef.current.length === 0) { notify('画布已经是空的', 'info'); return; }
    pushHistory();
    applyNodes([]);
    applyEdges([]);
    selectedIdRef.current = null; setSelectedId(null);
    selectedEdgeIdRef.current = null; setSelectedEdgeId(null);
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
        selectedIdRef.current = null; setSelectedId(null);
        selectedEdgeIdRef.current = null; setSelectedEdgeId(null);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const startNodeDrag = (e: ReactPointerEvent<HTMLDivElement>, id: string): void => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (t.closest('button, textarea, input, a, video, audio, [data-no-drag]')) return;
    const node = nodesRef.current.find((n) => n.id === id);
    if (!node) return;
    e.preventDefault();
    e.stopPropagation();
    selectNode(id);
    const startX = e.clientX, startY = e.clientY, nx = node.x, ny = node.y;
    const zoom = viewportRef.current.zoom || 1;
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom, dy = (ev.clientY - startY) / zoom;
      if (!moved && Math.hypot(dx, dy) * zoom < 3) return;
      if (!moved) { moved = true; pushHistory(); }
      applyNodes(nodesRef.current.map((n) => (n.id === id ? { ...n, x: Math.round(nx + dx), y: Math.round(ny + dy) } : n)));
      markDirty(SAVE_DEBOUNCE);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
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
    };
    if (patched.prompt === node.prompt && patched.channelId === node.channelId && patched.modelKey === node.modelKey
      && patched.modelName === node.modelName && patched.ratio === node.ratio && patched.resolution === node.resolution
      && patched.duration === node.duration && patched.mode === node.mode && patched.outputFormat === node.outputFormat) return;
    applyNodes(nodesRef.current.map((n) => (n.id === nodeId ? patched : n)));
  };
  const makeGenDraftNode = (kind: ComposerMode, c: ComposerState): CanvasNode => {
    const fm = flatModels(channelsRef.current, kind).find((f) => f.channelId === c.channelId && f.model.key === c.modelKey);
    return {
      id: uid(kind === 'image' ? 'imgg' : 'vidg'), type: kind === 'image' ? 'image_gen' : 'video_gen',
      ...nextNodePos(MEDIA_WIDTH, 250), genStatus: 'draft', genKind: kind, prompt: '',
      channelId: c.channelId, modelKey: c.modelKey, modelName: fm?.model.name || '',
      ratio: c.ratio || (kind === 'image' ? '1:1' : '16:9'), resolution: c.resolution || '',
      duration: kind === 'video' ? c.duration : undefined, outputFormat: kind === 'image' ? c.outputFormat : undefined,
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
      || patchFields.outputFormat !== undefined || patchFields.channelId !== undefined)) markDirty(SAVE_DEBOUNCE);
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
  const uploadAssetFile = async (file: File): Promise<Asset> => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('category', 'other');
    fd.append('name', file.name);
    const res = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
    if (!res?.asset?.id) throw new Error('上传返回为空');
    return res.asset;
  };

  const uploadFiles = async (files: File[], target: UploadTarget): Promise<void> => {
    if (files.length === 0 || uploading) return;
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
          const asset = await uploadAssetFile(f);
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
          const asset = await uploadAssetFile(f);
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
  const handleComposerSubmit = async (): Promise<void> => {
    if (submittingRef.current) return;
    const sel = nodesRef.current.find((n) => n.id === selectedIdRef.current) || null;
    if (!sel) { notify('请先选中一个节点，或在画布上添加生成节点', 'error'); return; }
    const c = composerFor(sel);
    if (!c) return;
    if (!modelsLoadedRef.current) { notify('模型列表尚未加载完成，请稍候', 'error'); return; }
    const list = flatModels(channelsRef.current, c.mode);
    const fm = list.find((f) => f.channelId === c.channelId && f.model.key === c.modelKey);
    if (!fm) { notify('请选择生成模型', 'error'); return; }
    const prompt = c.prompt.trim();
    if (prompt.length < 2) { notify('请输入提示词（至少 2 个字）', 'error'); return; }
    if (prompt.length > MAX_PROMPT_LEN) { notify(`提示词不能超过 ${MAX_PROMPT_LEN} 个字符`, 'error'); return; }

    const kind: ComposerMode = c.mode;
    const model = fm.model;
    const genType: CanvasNodeType = kind === 'image' ? 'image_gen' : 'video_gen';
    const selIsGen = isGenNodeType(sel.type);
    if (selIsGen && sel.type !== genType) {
      notify(`当前节点是${sel.type === 'image_gen' ? '图片' : '视频'}生成节点，请新建${kind === 'image' ? '图片' : '视频'}生成节点`, 'error');
      return;
    }
    // Connected upstream materials always ride along with the draft's own refs.
    const upstream = composerUpstreamRefs(nodesRef.current, edgesRef.current, sel.id);
    const base = mergeRefs(c.refs, upstream, MAX_STUDIO_REFS).refs;
    const used = pickUsedRefs(kind, c.videoMode, base);
    const chk = checkComposer({ ...c, refs: base }, model, list.length > 0);
    if (!chk.canSubmit) { notify(chk.hint || '当前配置无法提交，请检查模型与参数', 'error'); return; }
    const maxRefs = typeof model.maxRefs === 'number' && model.maxRefs > 0 ? model.maxRefs : 0;
    if (kind === 'image') {
      if (used.length > 0 && !model.supportsEdit) { notify('当前模型不支持参考图编辑', 'error'); return; }
      if (maxRefs > 0 && used.length > maxRefs) { notify(`当前模型最多支持 ${maxRefs} 张参考图（含连线素材 ${upstream.length} 张）`, 'error'); return; }
    } else if (c.videoMode !== 'text' && maxRefs > 0 && used.length > maxRefs) {
      notify(`当前模型最多支持 ${maxRefs} 个参考素材（含连线素材 ${upstream.length} 个）`, 'error'); return;
    }

    submittingRef.current = true;
    setSubmittingNodeId(sel.id);
    const params: Partial<CanvasNode> = kind === 'image'
      ? {
          genKind: 'image', prompt, modelName: model.name, channelId: fm.channelId, modelKey: model.key,
          ratio: c.ratio, resolution: c.resolution, outputFormat: c.outputFormat, quality: c.quality, transparent: c.transparent,
          duration: undefined, mode: 'image', negativePrompt: undefined, costCredits: chk.costCredits,
        }
      : {
          genKind: 'video', prompt, modelName: model.name, channelId: fm.channelId, modelKey: model.key,
          ratio: c.ratio, resolution: c.resolution, duration: c.duration, mode: c.videoMode, negativePrompt: '',
          outputFormat: undefined, quality: undefined, transparent: undefined, costCredits: chk.costCredits,
        };
    const reset: Partial<CanvasNode> = {
      genStatus: 'queued', genProgress: 0, genStage: '准备参考素材…', genError: undefined,
      genId: undefined, imageUrl: undefined, videoUrl: undefined, thumbUrl: undefined, assetId: undefined, name: undefined,
      createdAt: new Date().toISOString(),
    };
    const reuse = selIsGen && sel.type === genType;
    const pending: CanvasNode = reuse
      ? { ...sel, ...params, ...reset }
      : { id: uid(kind === 'image' ? 'imgg' : 'vidg'), type: genType, ...nextNodePos(MEDIA_WIDTH, 250), ...params, ...reset };
    pushHistory();
    if (reuse) {
      applyNodes(nodesRef.current.map((n) => (n.id === pending.id ? pending : n)));
      // Keep the draft bound to this node; the prompt stays for quick re-runs.
      writeComposer(sel.id, reconcileComposer({ ...c, refs: base }, channelsRef.current));
    } else {
      applyNodes([...nodesRef.current, pending]);
      // Hand the draft over to the new generation node; the source node falls back to a fresh draft.
      const drafts = { ...composersRef.current };
      delete drafts[sel.id];
      drafts[pending.id] = reconcileComposer({ ...c, refs: base, prompt: '' }, channelsRef.current);
      applyComposers(drafts);
    }
    selectNode(pending.id);
    markDirty(SAVE_DEBOUNCE);
    try {
      const prepared = await materializeRefs(used, pending.id);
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
        ...pending, genId, genStatus: status, genProgress: rawProgress, genStage: rawStage, genError: undefined,
        references: finalRefs, costCredits: rawCost > 0 ? rawCost : chk.costCredits,
      };
      applyNodes(nodesRef.current.map((n) => (n.id === pending.id ? updated : n)));
      markDirty(SAVE_DEBOUNCE);
      addAgentLog(`${kind === 'image' ? '提交图片生成' : '提交视频生成'}：${prompt.slice(0, 18)}`);
      notify('已提交生成任务，正在排队处理…', 'success');
      refreshUser().catch(() => undefined);
    } catch (e) {
      const msg = errorMessage(e, '提交生成失败');
      applyNodes(nodesRef.current.map((n) => (n.id === pending.id ? { ...n, genStatus: 'failed' as GenStatus, genError: msg, genProgress: 0, genStage: '' } : n)));
      markDirty(SAVE_DEBOUNCE);
      notify(msg, 'error');
    } finally {
      submittingRef.current = false;
      setSubmittingNodeId((cur) => (cur === sel.id ? null : cur));
    }
  };

  const regenerateNode = async (id: string): Promise<void> => {
    if (submittingRef.current) { notify('有任务正在提交中，请稍候', 'info'); return; }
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
    submittingRef.current = true;
    setSubmittingNodeId(id);
    const pending: CanvasNode = {
      ...node, genKind: kind, genStatus: 'queued', genProgress: 0, genStage: '准备参考素材…', genError: undefined,
      genId: undefined, imageUrl: undefined, videoUrl: undefined, thumbUrl: undefined, assetId: undefined, name: undefined,
      channelId: fm.channelId, modelKey: model.key, modelName: model.name, ratio, resolution,
      duration: kind === 'video' ? duration : undefined, mode: kind === 'video' ? videoMode : 'image',
      outputFormat: kind === 'image' ? outputFormat : undefined, quality: kind === 'image' ? quality : undefined,
      transparent: kind === 'image' ? transparent : undefined, costCredits, createdAt: new Date().toISOString(),
    };
    pushHistory();
    applyNodes(nodesRef.current.map((n) => (n.id === id ? pending : n)));
    markDirty(SAVE_DEBOUNCE);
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
      };
      applyNodes(nodesRef.current.map((n) => (n.id === id ? updated : n)));
      markDirty(SAVE_DEBOUNCE);
      addAgentLog(`重新生成${kind === 'image' ? '图片' : '视频'}：${prompt.slice(0, 18)}`);
      notify('已重新提交生成任务', 'success');
      refreshUser().catch(() => undefined);
    } catch (e) {
      const msg = errorMessage(e, '重新生成失败');
      applyNodes(nodesRef.current.map((n) => (n.id === id ? { ...n, genStatus: 'failed' as GenStatus, genError: msg, genProgress: 0, genStage: '' } : n)));
      markDirty(SAVE_DEBOUNCE);
      notify(msg, 'error');
    } finally {
      submittingRef.current = false;
      setSubmittingNodeId((cur) => (cur === id ? null : cur));
    }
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
      applyNodes(nodesRef.current.map((n) => (n.id === id ? { ...n, assetId: asset.id, name: asset.name } : n)));
      markDirty(SAVE_DEBOUNCE);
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
    if (pollBusyRef.current || !loadedRef.current) return;
    const active = nodesRef.current.filter((n) => isGenNodeType(n.type) && n.genId && isActiveGenStatus(n.genStatus));
    if (active.length === 0) return;
    pollBusyRef.current = true;
    let terminal = false;
    try {
      for (const n of active) {
        const genId = n.genId as string;
        try {
          let patchNode: Partial<CanvasNode> | null = null;
          if (n.type === 'image_gen') {
            const res = await api<{ generation: ImageGeneration }>(`/image-generations/${encodeURIComponent(genId)}`);
            const g = res.generation;
            const st = normalizeGenStatus(g.status);
            if (st === 'succeeded') {
              patchNode = { genStatus: st, genProgress: 100, genStage: g.stage || '已完成', imageUrl: g.imageUrl || '', thumbUrl: g.thumbUrl || '', genError: undefined, costCredits: g.creditsCharged > 0 ? g.creditsCharged : n.costCredits };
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
            const res = await api<{ generation: Generation }>(`/generations/${encodeURIComponent(genId)}`);
            const g = res.generation;
            const st = normalizeGenStatus(g.status);
            if (st === 'succeeded') {
              patchNode = { genStatus: st, genProgress: 100, genStage: g.stage || '已完成', videoUrl: g.videoUrl || '', thumbUrl: g.thumbUrl || '', genError: undefined, costCredits: g.creditsCharged > 0 ? g.creditsCharged : n.costCredits };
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
          if (patchNode) {
            const cur = nodesRef.current.find((x) => x.id === n.id);
            if (cur && cur.genId === genId) {
              applyNodes(nodesRef.current.map((x) => (x.id === n.id ? ({ ...x, ...patchNode } as CanvasNode) : x)));
              markDirty(SAVE_DEBOUNCE);
              if (patchNode.genStatus === 'succeeded') addAgentLog(`${n.type === 'image_gen' ? '图片' : '视频'}生成完成：${(n.prompt || '').slice(0, 18)}`);
            }
          }
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) {
            const cur = nodesRef.current.find((x) => x.id === n.id);
            if (cur && cur.genId === genId) {
              applyNodes(nodesRef.current.map((x) => (x.id === n.id ? { ...x, genStatus: 'failed' as GenStatus, genError: '任务不存在或已过期', genProgress: 0, genStage: '' } : x)));
              markDirty(SAVE_DEBOUNCE);
            }
          }
          // Other errors are treated as transient and retried on the next tick.
        }
      }
    } finally {
      pollBusyRef.current = false;
      if (terminal) refreshUser().catch(() => undefined);
    }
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
  const startGenDraft = (kind: ComposerMode): void => {
    const base = reconcileComposer(createDefaultComposer(kind), channelsRef.current);
    const node = makeGenDraftNode(kind, base);
    pushHistory();
    applyNodes([...nodesRef.current, node]);
    writeComposer(node.id, base);
    selectNode(node.id);
    markDirty(SAVE_DEBOUNCE);
    addAgentLog(`添加${kind === 'image' ? '图片' : '视频'}生成节点（草稿）`);
    setExtraHint('');
    focusOnNode(node.id);
  };

  const handleSector = (sector: HubSector): void => {
    if (sector === 'text') addTextNode();
    else if (sector === 'image') startGenDraft('image');
    else if (sector === 'video') startGenDraft('video');
    else if (sector === 'audio') openAssets({ initialType: 'audio', hint: '上传音频或从素材库选择音频，点击缩略图即可添加到画布' });
    else if (sector === 'assets') openAssets({});
    else if (sector === 'templates') openTemplates();
  };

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
  const onKeyDown = (e: KeyboardEvent): void => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (document.querySelector('.modal-overlay')) return;
    if (mod && key === 's') { e.preventDefault(); void doSaveRef.current(); return; }
    if (isTypingTarget(e.target)) return;
    if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && key === 'y') { e.preventDefault(); redo(); return; }
    if (mod || e.altKey) return;
    if (key === 'delete' || key === 'backspace') {
      if (selectedEdgeIdRef.current) { e.preventDefault(); deleteEdge(selectedEdgeIdRef.current); return; }
      if (selectedIdRef.current) { e.preventDefault(); deleteNode(selectedIdRef.current); return; }
      return;
    }
    if (key === 'escape') {
      if (linkingRef.current) { cancelLinkRef.current(); return; }
      if (searchOpenRef.current) { setSearchOpen(false); return; }
      if (addOpenRef.current) { setAddOpen(false); return; }
      if (selectedIdRef.current || selectedEdgeIdRef.current) {
        selectedIdRef.current = null; setSelectedId(null);
        selectedEdgeIdRef.current = null; setSelectedEdgeId(null);
      }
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

  const userInitial = ((user?.name || 'U').trim().slice(0, 1) || 'U').toUpperCase();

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
      <div className="cv-surface" ref={surfaceRef} onPointerDown={onSurfacePointerDown}>
        {showGrid && (
          <div
            className="cv-grid"
            style={{ backgroundSize: `${24 * viewport.zoom}px ${24 * viewport.zoom}px`, backgroundPosition: `${viewport.x}px ${viewport.y}px` }}
          />
        )}
        <div className="cv-glow" />
        <div className="cv-world" ref={worldRef} style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`, transformOrigin: '0 0' }}>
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
              selected={selectedId === n.id}
              linking={linking}
              busy={busyNodeId === n.id}
              onHeaderPointerDown={startNodeDrag}
              onSelect={(id) => selectNode(id)}
              onTextChange={onTextChange}
              onTextFocus={onTextFocus}
              onDuplicate={duplicateNode}
              onDelete={deleteNode}
              onOutputPointerDown={startLink}
              onUseAsRef={useNodeAsRef}
              onSaveAsset={(id) => { void saveGenAsset(id); }}
              onRetry={(id) => { void regenerateNode(id); }}
            />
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
                submitting={submittingNodeId === selectedNode.id}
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
        onHome={() => navigate('/')}
      />

      <CvToolbar
        tool={tool}
        canUndo={undoCount > 0}
        canRedo={redoCount > 0}
        showGrid={showGrid}
        initial={userInitial}
        addOpen={addOpen}
        onAddOpenChange={setAddOpen}
        onTool={(t) => setTool(t)}
        onSearch={() => { setAddOpen(false); setSearchOpen(true); }}
        onLayout={runLayout}
        onUndo={undo}
        onRedo={redo}
        onToggleGrid={toggleGrid}
        onFit={() => fitView()}
        onClear={clearCanvas}
        onHome={() => navigate('/')}
        onAddText={() => { addTextNode(); setAddOpen(false); }}
        onAddImage={() => { startGenDraft('image'); setAddOpen(false); }}
        onAddVideo={() => { startGenDraft('video'); setAddOpen(false); }}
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
      />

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
        onUploadFiles={(files) => { void uploadFiles(files, 'assets'); }}
        onUseTemplate={handleUseTemplate}
        onAgentAction={handleAgentAction}
      />

      {searchOpen && (
        <CvSearch nodes={nodes} onPick={centerOnNode} onClose={() => setSearchOpen(false)} />
      )}

      <CvAllFeatures open={allOpen} onClose={() => setAllOpen(false)} onFeature={handleFeature} />

      <ConfirmDialog
        open={clearAsk}
        title="清空画布"
        description="将移除画布上的全部节点与连线，清空后可通过撤销恢复。"
        confirmText="清空画布"
        danger
        onConfirm={() => { setClearAsk(false); clearCanvas(); }}
        onClose={() => setClearAsk(false)}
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
