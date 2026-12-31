// language: TypeScript, file: frontend/src/components/canvas/cvExchange.ts
// Pure JSON import/export helpers for the canvas: exchange file shape, id remapping, import validation and clipboard image extraction.
import type { CanvasDoc } from './cvTypes';
import { isActiveGenStatus, normalizeDoc, uid } from './cvDoc';

export const MAX_EXCHANGE_BYTES = 8 * 1024 * 1024;
export const MAX_EXCHANGE_NODES = 2000;
export const MAX_EXCHANGE_TITLE = 60;
export const MAX_FILENAME_LEN = 80;
export const ACTIVE_GEN_IMPORT_ERROR = '导入的生成任务已失效，请重新生成';

export interface CanvasExchangeFile {
  app: 'muguang-canvas';
  version: 1;
  exportedAt: string;
  title: string;
  doc: CanvasDoc;
}

export type CanvasImportResult = { ok: true; doc: CanvasDoc; title?: string } | { ok: false; error: string };

const ILLEGAL_FILENAME = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

function deepCopyDoc(doc: CanvasDoc): CanvasDoc {
  return JSON.parse(JSON.stringify(doc)) as CanvasDoc;
}

// Strips Windows-illegal characters and control characters, collapses whitespace, trims trailing dots/spaces, caps length.
function sanitizeFilenamePart(raw: string, maxLen: number): string {
  const cleaned = String(raw ?? '')
    .replace(ILLEGAL_FILENAME, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!cleaned) return '';
  return cleaned.slice(0, maxLen).replace(/[. ]+$/g, '');
}

function formatStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

// Default download name: ${safeTitle}-${yyyyMMdd-HHmm}.canvas.json, whole name capped at 80 chars.
export function defaultExchangeFilename(title: string, now: Date = new Date()): string {
  const suffix = `-${formatStamp(now)}.canvas.json`;
  const budget = MAX_FILENAME_LEN - suffix.length;
  const safeTitle = sanitizeFilenamePart(title, budget) || '暮光画布';
  return `${safeTitle}${suffix}`;
}

export function buildExchangeFile(title: string, doc: CanvasDoc): CanvasExchangeFile {
  const cleanTitle = String(title ?? '').trim() || '未命名画布';
  return {
    app: 'muguang-canvas',
    version: 1,
    exportedAt: new Date().toISOString(),
    title: cleanTitle,
    doc: deepCopyDoc(doc),
  };
}

export function downloadExchangeFile(file: CanvasExchangeFile, filename?: string): void {
  const json = JSON.stringify(file, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = sanitizeFilenamePart(filename ?? '', MAX_FILENAME_LEN) || defaultExchangeFilename(file.title);
  a.style.display = 'none';
  a.rel = 'noopener';
  (document.body || document.documentElement).appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Deep-copies the doc and re-issues node/edge/group ids. Active generation jobs cannot be resumed after import,
// so they are marked failed with a readable reason; succeeded nodes keep their media URLs untouched.
export function remapDocIds(doc: CanvasDoc): CanvasDoc {
  const copy = deepCopyDoc(doc);
  const nodes = Array.isArray(copy.nodes) ? copy.nodes : [];
  const edges = Array.isArray(copy.edges) ? copy.edges : [];
  const groups = Array.isArray(copy.groups) ? copy.groups : [];

  const idMap = new Map<string, string>();
  for (const node of nodes) {
    const oldId = node.id;
    node.id = uid('node');
    idMap.set(oldId, node.id);
  }

  for (const node of nodes) {
    if (isActiveGenStatus(node.genStatus)) {
      node.genStatus = 'failed';
      node.genError = ACTIVE_GEN_IMPORT_ERROR;
      delete node.genId;
      delete node.genProgress;
      delete node.genStage;
    }
  }

  copy.nodes = nodes;
  copy.edges = edges.map((edge) => ({
    ...edge,
    id: uid('edge'),
    from: idMap.get(edge.from) ?? edge.from,
    to: idMap.get(edge.to) ?? edge.to,
  }));
  copy.groups = groups
    .map((group) => {
      const memberIds: string[] = [];
      const seen = new Set<string>();
      for (const member of Array.isArray(group.memberIds) ? group.memberIds : []) {
        const mapped = idMap.get(member);
        if (!mapped || seen.has(mapped)) continue;
        seen.add(mapped);
        memberIds.push(mapped);
      }
      return { ...group, id: uid('group'), memberIds };
    })
    .filter((group) => group.memberIds.length > 0);
  return copy;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).byteLength;
  return text.length * 3;
}

// Accepts { app: 'muguang-canvas', doc, title } or a bare { nodes, edges, ... } doc. Extra top-level fields are dropped.
export function parseCanvasImport(text: string): CanvasImportResult {
  if (typeof text !== 'string') return fail('不是有效的 JSON 文件');
  if (text.length > MAX_EXCHANGE_BYTES || utf8ByteLength(text) > MAX_EXCHANGE_BYTES) return fail('文件过大');
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return fail('不是有效的 JSON 文件');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('不是画布文件');
  const obj = parsed as Record<string, unknown>;

  let rawDoc: unknown;
  let rawTitle: unknown;
  if (obj.app === 'muguang-canvas') {
    rawDoc = obj.doc;
    rawTitle = obj.title;
    if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) return fail('不是画布文件');
  } else {
    rawDoc = obj;
  }
  const docObj = rawDoc as Record<string, unknown>;
  if (!Array.isArray(docObj.nodes)) return fail('不是画布文件');
  if (docObj.nodes.length > MAX_EXCHANGE_NODES) return fail(`节点数量超过 ${MAX_EXCHANGE_NODES}，无法导入`);

  const normalized = normalizeDoc(docObj);
  if (docObj.nodes.length > 0 && normalized.nodes.length === 0) return fail('文件里没有可导入的节点');

  const doc = remapDocIds(normalized);
  const result: CanvasImportResult = { ok: true, doc };
  if (typeof rawTitle === 'string') {
    const title = rawTitle.trim().slice(0, MAX_EXCHANGE_TITLE);
    if (title) result.title = title;
  }
  return result;
}

export function countDocSummary(doc: CanvasDoc): { nodes: number; edges: number; groups: number } {
  return {
    nodes: Array.isArray(doc?.nodes) ? doc.nodes.length : 0,
    edges: Array.isArray(doc?.edges) ? doc.edges.length : 0,
    groups: Array.isArray(doc?.groups) ? doc.groups.length : 0,
  };
}

export function readClipboardImageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  const items = data.items;
  if (items && typeof items.length === 'number') {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || item.kind !== 'file') continue;
      if (typeof item.type !== 'string' || !item.type.startsWith('image/')) continue;
      if (typeof item.getAsFile !== 'function') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length === 0 && data.files && typeof data.files.length === 'number') {
    for (let i = 0; i < data.files.length; i++) {
      const file = data.files[i];
      if (file && typeof file.type === 'string' && file.type.startsWith('image/')) files.push(file);
    }
  }
  return files;
}
