// language: TypeScript (React TSX), file: frontend/src/components/studio/MentionPromptEditor.tsx
// Contenteditable prompt editor with inline @mention pills (amber chips with thumbnail).
// React only owns the shell; the editable subtree is imperative DOM so the caret never jumps.
// The serialized text is the SAME plain string the old textarea produced: tokens stay literal
// (`@图1（林晚）`, `@视频1（名）`, `@音频1（名）`, `@首帧（名）`, `@尾帧（名）`).
import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type FormEvent as ReactFormEvent,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { AssetRef } from '../../types';
import { RefMedia, refOriginalSrc, refThumbSrc } from './refMedia';
import { RefPreviewPopup, type PreviewHover } from '../RefPreview';

export type MentionItem = {
  token: string;
  short: string;
  name: string;
  kind: 'image' | 'video' | 'audio' | string;
  ref: AssetRef;
};

export type MentionPromptEditorHandle = {
  focus(): void;
  insertMention(item: MentionItem): void;
  insertText(text: string): void;
};

export type MentionPromptEditorProps = {
  id?: string;
  className?: string;
  value: string;
  onChange: (next: string) => void;
  items: MentionItem[];
  placeholder?: string;
  maxLength?: number;
  error?: boolean;
  ariaLabel?: string;
  onSubmit?: () => void;
  onFocusChange?: (focused: boolean) => void;
};

// ---------- pure helpers ----------

const ZERO_WIDTH_RE = /[\u200B\uFEFF]/g;
const SUGGEST_RE = /@([^\s@]{0,12})$/;
// A "word" char (anything that is not whitespace / common punctuation) needs a separating space before a pill.
const WORD_CHAR_RE = /[^\s，。；：、,.!?！？;:()（）\[\]【】「」『』《》<>“”‘’"'\-—…]/;
const KIND_LABEL: Record<string, string> = { image: '图片', video: '视频', audio: '音频' };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type PromptSegment = { type: 'text'; text: string } | { type: 'token'; token: string };

// Longest-first alternation, so a token that is a substring of another token never wins.
function tokenize(value: string, sortedTokens: string[]): PromptSegment[] {
  if (!value) return [];
  if (!sortedTokens.length) return [{ type: 'text', text: value }];
  const re = new RegExp(sortedTokens.map(escapeRegExp).join('|'), 'g');
  const out: PromptSegment[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value))) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    if (m.index > last) out.push({ type: 'text', text: value.slice(last, m.index) });
    out.push({ type: 'token', token: m[0] });
    last = m.index + m[0].length;
  }
  if (last < value.length) out.push({ type: 'text', text: value.slice(last) });
  return out;
}

function isPill(node: Node | null | undefined): node is HTMLElement {
  return !!node && node.nodeType === 1 && (node as Element).classList.contains('mp-pill');
}

function pillOf(node: Node, editor: HTMLElement): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== editor) {
    if (isPill(cur)) return cur;
    cur = cur.parentNode;
  }
  return null;
}

function pushCleanText(out: string[], raw: string) {
  const v = raw.replace(/\u00A0/g, ' ').replace(ZERO_WIDTH_RE, '');
  if (v) out.push(v);
}

// text nodes → literal text; pills → data-token; <br> → '\n'; DIV/P blocks → '\n' between blocks.
function serializeChildren(parent: Node, out: string[], topLevel: boolean) {
  const children = parent.childNodes;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.nodeType === 3) { pushCleanText(out, node.nodeValue || ''); continue; }
    if (node.nodeType !== 1) continue;
    const el = node as HTMLElement;
    if (el.classList.contains('mp-pill')) {
      const token = el.getAttribute('data-token');
      if (token) out.push(token);
      continue;
    }
    const tag = el.tagName;
    if (tag === 'BR') { out.push('\n'); continue; }
    if (tag === 'DIV' || tag === 'P' || tag === 'LI') {
      const last = out.length ? out[out.length - 1] : '';
      if (!topLevel || i > 0) {
        if (last && !last.endsWith('\n')) out.push('\n');
        else if (!last && i > 0) out.push('\n');
      }
      serializeChildren(el, out, false);
      continue;
    }
    // Browser-inserted inline wrappers (span/b/i/...) serialize transparently.
    serializeChildren(el, out, false);
  }
}

function serialize(root: HTMLElement): string {
  const out: string[] = [];
  serializeChildren(root, out, true);
  return out.join('');
}

function selectionInside(editor: HTMLElement): Range | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null;
  return range;
}

function normalizeRange(editor: HTMLElement, range: Range): Range {
  const r = range.cloneRange();
  const sp = pillOf(r.startContainer, editor);
  if (sp) r.setStartAfter(sp);
  const ep = pillOf(r.endContainer, editor);
  if (ep) r.setEndAfter(ep);
  if (r.startContainer === editor && r.startOffset > editor.childNodes.length) r.setStart(editor, editor.childNodes.length);
  if (r.endContainer === editor && r.endOffset > editor.childNodes.length) r.setEnd(editor, editor.childNodes.length);
  return r;
}

function placeCaretAtEnd(editor: HTMLElement) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  const last = editor.lastChild;
  if (!last) range.setStart(editor, 0);
  else if (last.nodeType === 3) range.setStart(last, (last.nodeValue || '').length);
  else range.setStartAfter(last);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

type CaretAnchor = { left: number; top: number; bottom: number };

function caretAnchor(range: Range, editor: HTMLElement): CaretAnchor {
  const r = range.getBoundingClientRect();
  if (r && (r.top !== 0 || r.left !== 0 || r.height !== 0 || r.width !== 0)) {
    return { left: r.left, top: r.top, bottom: r.bottom };
  }
  const er = editor.getBoundingClientRect();
  return { left: er.left + 14, top: er.top + 12, bottom: er.top + 34 };
}

// Text between the start of the caret's text node and the caret, matched against `@query`.
function readQueryFromRange(range: Range): string | null {
  const node = range.startContainer;
  let text = '';
  if (node.nodeType === 3) {
    text = (node.nodeValue || '').slice(0, range.startOffset);
  } else if (node.nodeType === 1) {
    const prev = node.childNodes[range.startOffset - 1];
    if (prev && prev.nodeType === 3) text = prev.nodeValue || '';
    else return null;
  } else {
    return null;
  }
  const m = text.match(SUGGEST_RE);
  return m ? m[1] : null;
}

function filterOptions(list: MentionItem[], query: string): MentionItem[] {
  const q = query.toLowerCase();
  if (!q) return list;
  return list.filter((it) => {
    const short = it.short.replace(/^@/, '').toLowerCase();
    return it.name.toLowerCase().includes(q) || short.includes(q) || it.token.toLowerCase().includes(q);
  });
}

function needsSpaceBefore(ch: string | undefined): boolean {
  return !!ch && WORD_CHAR_RE.test(ch);
}

function normalizePasted(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ').replace(/\n{3,}/g, '\n\n');
}

function refKey(ref: AssetRef): string {
  return [ref.assetId || '', ref.url || '', ref.thumbPath || '', ref.filePath || '', ref.name || '', ref.mediaType || ''].join('|');
}

function rectOf(el: Element): PreviewHover['rect'] {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

// ---------- imperative pill DOM (mirrors <RefMedia item={ref} iconSize={14}/> inside the 26px pill thumb) ----------

const ICON_PATHS: Record<string, string> = {
  image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
  video: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/><path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/>',
  audio: '<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>',
};

function kindOfRef(ref: AssetRef): 'image' | 'video' | 'audio' {
  return ref.mediaType === 'video' ? 'video' : ref.mediaType === 'audio' ? 'audio' : 'image';
}

function createIcon(kind: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICON_PATHS[kind] || ICON_PATHS.image;
  return svg;
}

// thumbnail → original (images only) → kind icon; same fallback chain as RefMedia.
function buildThumb(host: HTMLElement, ref: AssetRef) {
  const kind = kindOfRef(ref);
  const initial = refThumbSrc(ref) || '';
  if (!initial) { host.appendChild(createIcon(kind)); return; }
  const original = kind === 'image' ? refOriginalSrc(ref) || '' : '';
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  img.src = initial;
  let triedOriginal = false;
  img.addEventListener('error', () => {
    if (original && !triedOriginal && original !== initial) { triedOriginal = true; img.src = original; return; }
    img.remove();
    host.appendChild(createIcon(kind));
  });
  host.appendChild(img);
}

function createPill(item: MentionItem): HTMLSpanElement {
  const pill = document.createElement('span');
  pill.className = `mp-pill kind-${item.kind || 'image'}`;
  pill.setAttribute('contenteditable', 'false');
  pill.setAttribute('data-token', item.token);
  pill.setAttribute('title', item.token);
  const thumb = document.createElement('span');
  thumb.className = 'mp-pill-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  buildThumb(thumb, item.ref);
  const label = document.createElement('span');
  label.className = 'mp-pill-label';
  label.textContent = item.token;
  pill.appendChild(thumb);
  pill.appendChild(label);
  return pill;
}

type SuggestState = { query: string; active: number; anchor: CaretAnchor };

// ---------- component ----------

export const MentionPromptEditor = forwardRef<MentionPromptEditorHandle, MentionPromptEditorProps>(
  function MentionPromptEditor(props, ref) {
    const { id, className, value, items, placeholder, error, ariaLabel } = props;

    const editorRef = useRef<HTMLDivElement | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);
    const propsRef = useRef(props);
    propsRef.current = props;
    const itemsRef = useRef(items);
    itemsRef.current = items;

    const tokenKey = useMemo(
      () => items.map((it) => `${it.token}\u0001${it.kind}\u0001${refKey(it.ref)}`).join('\u0002'),
      [items],
    );
    const tokenKeyRef = useRef(tokenKey);
    tokenKeyRef.current = tokenKey;
    const tokenMap = useMemo(() => {
      const m = new Map<string, MentionItem>();
      for (const it of items) if (it.token && !m.has(it.token)) m.set(it.token, it);
      return m;
    }, [items]);
    const tokenMapRef = useRef(tokenMap);
    tokenMapRef.current = tokenMap;

    const [empty, setEmpty] = useState(!value);
    const [suggest, setSuggest] = useState<SuggestState | null>(null);
    const suggestRef = useRef(suggest);
    suggestRef.current = suggest;
    const [suggestPos, setSuggestPos] = useState<{ left: number; top: number } | null>(null);
    const [hover, setHover] = useState<PreviewHover | null>(null);

    const hoverRef = useRef<PreviewHover | null>(null);
    const hoverTokenRef = useRef<string | null>(null);
    const hoverTimerRef = useRef<number | null>(null);
    const composingRef = useRef(false);
    const lastValueRef = useRef(value);
    const builtKeyRef = useRef<string | null>(null);
    const mountedRef = useRef(true);

    // ----- DOM rebuild -----

    const rebuild = useCallback((text: string) => {
      const el = editorRef.current;
      if (!el) return;
      const map = tokenMapRef.current;
      const tokens = Array.from(map.keys()).sort((a, b) => b.length - a.length);
      const frag = document.createDocumentFragment();
      for (const seg of tokenize(text, tokens)) {
        if (seg.type === 'text') {
          if (seg.text) frag.appendChild(document.createTextNode(seg.text));
        } else {
          const it = map.get(seg.token);
          if (it) frag.appendChild(createPill(it));
        }
      }
      el.textContent = '';
      el.appendChild(frag);
    }, []);

    // ----- suggestion sync -----

    const syncSuggest = useCallback(() => {
      const el = editorRef.current;
      if (!el || document.activeElement !== el) { setSuggest((prev) => (prev ? null : prev)); return; }
      const range = selectionInside(el);
      if (!range || !range.collapsed) { setSuggest((prev) => (prev ? null : prev)); return; }
      const q = readQueryFromRange(range);
      if (q === null) { setSuggest((prev) => (prev ? null : prev)); return; }
      const anchor = caretAnchor(range, el);
      setSuggest((prev) => {
        if (prev && prev.query === q && prev.anchor.left === anchor.left && prev.anchor.top === anchor.top && prev.anchor.bottom === anchor.bottom) return prev;
        const opts = filterOptions(itemsRef.current, q);
        const active = prev && prev.query === q ? Math.min(prev.active, Math.max(0, opts.length - 1)) : 0;
        return { query: q, active, anchor };
      });
    }, []);

    // Serialize the DOM and publish it. Reverts when over maxLength.
    const emitFromDom = useCallback((opts?: { skipSuggest?: boolean }) => {
      const el = editorRef.current;
      if (!el) return;
      const next = serialize(el);
      const max = propsRef.current.maxLength || 0;
      if (max && next.length > max) {
        const prev = lastValueRef.current;
        rebuild(prev);
        if (document.activeElement === el) placeCaretAtEnd(el);
        setEmpty(prev === '');
        return;
      }
      const changed = next !== lastValueRef.current;
      lastValueRef.current = next;
      setEmpty(next === '');
      if (changed) propsRef.current.onChange(next);
      if (!opts?.skipSuggest) syncSuggest();
    }, [rebuild, syncSuggest]);

    // ----- external value / token changes -----

    useEffect(() => {
      const el = editorRef.current;
      if (!el) return;
      const current = serialize(el);
      const tokensChanged = builtKeyRef.current !== tokenKey;
      if (value === current && !tokensChanged) {
        lastValueRef.current = value;
        setEmpty(value === '');
        return;
      }
      rebuild(value);
      builtKeyRef.current = tokenKey;
      lastValueRef.current = value;
      setEmpty(value === '');
      setSuggest((prev) => (prev ? null : prev));
      hoverTokenRef.current = null;
      hoverRef.current = null;
      setHover((prev) => (prev ? null : prev));
      if (document.activeElement === el) placeCaretAtEnd(el);
    }, [value, tokenKey, rebuild]);

    // ----- imperative helpers -----

    const cancelHoverClose = useCallback(() => {
      if (hoverTimerRef.current !== null) { window.clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
    }, []);
    const scheduleHoverClose = useCallback(() => {
      if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        hoverTokenRef.current = null;
        hoverRef.current = null;
        setHover(null);
      }, 180);
    }, []);

    const insertMentionAppend = useCallback((item: MentionItem) => {
      const el = editorRef.current;
      if (!el) return;
      const cur = lastValueRef.current;
      const trimmed = cur.replace(/\s+$/, '');
      const lead = needsSpaceBefore(trimmed.slice(-1)) ? ' ' : '';
      const next = `${trimmed}${lead}${item.token} `;
      rebuild(next);
      builtKeyRef.current = tokenKeyRef.current;
      lastValueRef.current = next;
      setEmpty(false);
      el.focus();
      placeCaretAtEnd(el);
      propsRef.current.onChange(next);
    }, [rebuild]);

    const insertMention = useCallback((item: MentionItem) => {
      const el = editorRef.current;
      if (!el) return;
      setSuggest((prev) => (prev ? null : prev));
      const live = document.activeElement === el ? selectionInside(el) : null;
      if (!live) { insertMentionAppend(item); return; }
      const r = normalizeRange(el, live);
      let leadSpace = false;
      if (r.collapsed) {
        const sc = r.startContainer;
        const so = r.startOffset;
        if (sc.nodeType === 3) leadSpace = needsSpaceBefore((sc.nodeValue || '').slice(0, so).slice(-1));
        else if (sc.nodeType === 1) {
          const prev = sc.childNodes[so - 1];
          if (prev && prev.nodeType === 3) leadSpace = needsSpaceBefore((prev.nodeValue || '').slice(-1));
        }
      } else {
        r.deleteContents();
      }
      const at = document.createRange();
      at.setStart(r.startContainer, r.startOffset);
      at.collapse(true);
      const frag = document.createDocumentFragment();
      if (leadSpace) frag.appendChild(document.createTextNode(' '));
      frag.appendChild(createPill(item));
      const space = document.createTextNode(' ');
      frag.appendChild(space);
      at.insertNode(frag);
      const caret = document.createRange();
      caret.setStart(space, 1);
      caret.collapse(true);
      const sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(caret); }
      el.focus();
      emitFromDom({ skipSuggest: true });
    }, [emitFromDom, insertMentionAppend]);

    const insertText = useCallback((text: string) => {
      const el = editorRef.current;
      if (!el || !text) return;
      setSuggest((prev) => (prev ? null : prev));
      const live = document.activeElement === el ? selectionInside(el) : null;
      if (live) {
        // Focused: replace the selection with the plain text at the caret.
        const r = normalizeRange(el, live);
        if (!r.collapsed) r.deleteContents();
        const max = propsRef.current.maxLength || 0;
        let insert = text;
        if (max) {
          const curLen = serialize(el).length;
          if (curLen + insert.length > max) insert = insert.slice(0, Math.max(0, max - curLen));
        }
        if (insert) {
          const node = document.createTextNode(insert);
          r.insertNode(node);
          const caret = document.createRange();
          caret.setStart(node, node.nodeValue ? node.nodeValue.length : 0);
          caret.collapse(true);
          const sel = window.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(caret); }
        }
        emitFromDom({ skipSuggest: true });
        return;
      }
      // Not focused (prompt chips): append to the end, keeping the studio's "，" join rule.
      const cur = lastValueRef.current;
      const next = cur.trim() ? `${cur.replace(/[，。；,\s]+$/, '')}，${text}` : text;
      const max = propsRef.current.maxLength || 0;
      if (max && next.length > max) return;
      rebuild(next);
      builtKeyRef.current = tokenKeyRef.current;
      lastValueRef.current = next;
      setEmpty(next === '');
      propsRef.current.onChange(next);
    }, [emitFromDom, rebuild]);

    const focusEditor = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      const hadFocus = document.activeElement === el;
      el.focus();
      if (!hadFocus) placeCaretAtEnd(el);
    }, []);

    useImperativeHandle(ref, () => ({ focus: focusEditor, insertMention, insertText }), [focusEditor, insertMention, insertText]);

    // ----- plain-text insertion (typing helpers, Enter, paste, drop) -----

    const insertPlainTextAtCaret = useCallback((text: string) => {
      const el = editorRef.current;
      if (!el || !text) return;
      const sel = window.getSelection();
      if (!sel) return;
      const live = selectionInside(el);
      const max = propsRef.current.maxLength || 0;
      if (!live) {
        const cur = lastValueRef.current;
        let add = text;
        if (max && cur.length + add.length > max) add = add.slice(0, Math.max(0, max - cur.length));
        if (!add) return;
        const next = cur + add;
        rebuild(next);
        builtKeyRef.current = tokenKeyRef.current;
        lastValueRef.current = next;
        setEmpty(next === '');
        propsRef.current.onChange(next);
        if (document.activeElement === el) placeCaretAtEnd(el);
        return;
      }
      const r = normalizeRange(el, live);
      if (!r.collapsed) r.deleteContents();
      let insert = text;
      if (max) {
        const curLen = serialize(el).length;
        if (curLen + insert.length > max) insert = insert.slice(0, Math.max(0, max - curLen));
      }
      if (!insert) { emitFromDom(); return; }
      const node = document.createTextNode(insert);
      r.insertNode(node);
      const caret = document.createRange();
      caret.setStart(node, node.nodeValue ? node.nodeValue.length : 0);
      caret.collapse(true);
      sel.removeAllRanges();
      sel.addRange(caret);
      emitFromDom();
    }, [emitFromDom, rebuild]);

    // ----- choosing a suggestion (replaces the "@query" text with a pill + space) -----

    const applyMentionAtCaret = useCallback((item: MentionItem) => {
      const el = editorRef.current;
      if (!el) return;
      setSuggest((prev) => (prev ? null : prev));
      const live = selectionInside(el);
      if (!live) { insertMentionAppend(item); return; }
      const r = normalizeRange(el, live);
      const collapsed = r.collapsed;
      let textNode: Text | null = null;
      let offset = 0;
      if (collapsed) {
        if (r.startContainer.nodeType === 3) {
          textNode = r.startContainer as Text;
          offset = r.startOffset;
        } else if (r.startContainer.nodeType === 1) {
          const prev = r.startContainer.childNodes[r.startOffset - 1];
          if (prev && prev.nodeType === 3) { textNode = prev as Text; offset = (prev.nodeValue || '').length; }
        }
      }
      let replaceStart = -1;
      let leadSpace = false;
      if (collapsed && textNode) {
        const text = textNode.nodeValue || '';
        const m = text.slice(0, offset).match(SUGGEST_RE);
        if (m) replaceStart = offset - m[0].length;
        const before = text.slice(0, replaceStart >= 0 ? replaceStart : offset);
        leadSpace = needsSpaceBefore(before.slice(-1));
      } else if (collapsed) {
        const prev = r.startContainer.childNodes[r.startOffset - 1];
        if (prev && prev.nodeType === 3) leadSpace = needsSpaceBefore((prev.nodeValue || '').slice(-1));
      }
      const frag = document.createDocumentFragment();
      if (leadSpace) frag.appendChild(document.createTextNode(' '));
      frag.appendChild(createPill(item));
      const space = document.createTextNode(' ');
      frag.appendChild(space);
      const at = document.createRange();
      if (replaceStart >= 0 && textNode) {
        const text = textNode.nodeValue || '';
        textNode.nodeValue = text.slice(0, replaceStart) + text.slice(offset);
        at.setStart(textNode, replaceStart);
        at.collapse(true);
      } else {
        if (!collapsed) r.deleteContents();
        at.setStart(r.startContainer, r.startOffset);
        at.collapse(true);
      }
      at.insertNode(frag);
      const caret = document.createRange();
      caret.setStart(space, 1);
      caret.collapse(true);
      const sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(caret); }
      el.focus();
      emitFromDom({ skipSuggest: true });
    }, [emitFromDom, insertMentionAppend]);

    // ----- DOM events -----

    const handleInput = useCallback((e: ReactFormEvent<HTMLDivElement>) => {
      const native = e.nativeEvent as InputEvent;
      if (composingRef.current || native.isComposing) {
        const el = editorRef.current;
        if (el) setEmpty(serialize(el) === '');
        return;
      }
      emitFromDom();
    }, [emitFromDom]);

    const handleCompositionStart = useCallback(() => { composingRef.current = true; }, []);
    const handleCompositionEnd = useCallback(() => {
      composingRef.current = false;
      // Safari ends composition without a trailing input event; in Chrome this call is a no-op (value unchanged).
      window.setTimeout(() => { if (mountedRef.current) emitFromDom(); }, 0);
    }, [emitFromDom]);

    const handleKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
      const native = e.nativeEvent;
      if (native.isComposing || composingRef.current || native.keyCode === 229) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && ['b', 'i', 'u'].includes(e.key.toLowerCase())) { e.preventDefault(); return; }

      const sg = suggestRef.current;
      if (sg) {
        const opts = filterOptions(itemsRef.current, sg.query);
        if (opts.length > 0) {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setSuggest((s) => (s ? { ...s, active: (s.active + 1) % opts.length } : s));
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setSuggest((s) => (s ? { ...s, active: (s.active - 1 + opts.length) % opts.length } : s));
            return;
          }
          if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            const idx = Math.min(Math.max(sg.active, 0), opts.length - 1);
            applyMentionAtCaret(opts[idx]);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setSuggest((prev) => (prev ? null : prev));
          return;
        }
      }

      if (e.key === 'Enter') {
        if (mod && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          propsRef.current.onSubmit?.();
          return;
        }
        e.preventDefault();
        insertPlainTextAtCaret('\n');
        return;
      }

      if (e.key === 'Backspace' || e.key === 'Delete') {
        const el = editorRef.current;
        if (!el) return;
        const range = selectionInside(el);
        if (!range || !range.collapsed) return;
        const sc = range.startContainer;
        const so = range.startOffset;
        const back = e.key === 'Backspace';
        let atom: Node | null = null;
        if (sc.nodeType === 3) {
          const len = (sc.nodeValue || '').length;
          if (back && so === 0 && isPill(sc.previousSibling)) atom = sc.previousSibling;
          else if (!back && so === len && isPill(sc.nextSibling)) atom = sc.nextSibling;
        } else if (sc.nodeType === 1) {
          if (back && so > 0 && isPill(sc.childNodes[so - 1])) atom = sc.childNodes[so - 1];
          else if (!back && so < sc.childNodes.length && isPill(sc.childNodes[so])) atom = sc.childNodes[so];
        }
        if (!atom || !atom.parentNode) return;
        e.preventDefault();
        const parent = atom.parentNode as HTMLElement;
        const idx = Array.prototype.indexOf.call(parent.childNodes, atom);
        parent.removeChild(atom);
        const sel = window.getSelection();
        if (sel) {
          const r = document.createRange();
          if (sc.nodeType === 3 && sc.isConnected) {
            r.setStart(sc, back ? 0 : Math.min(so, (sc.nodeValue || '').length));
          } else {
            r.setStart(parent, Math.min(idx, parent.childNodes.length));
          }
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
        }
        emitFromDom();
      }
    }, [applyMentionAtCaret, emitFromDom, insertPlainTextAtCaret]);

    const handlePaste = useCallback((e: ReactClipboardEvent<HTMLDivElement>) => {
      if (composingRef.current) return;
      e.preventDefault();
      const raw = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      if (!raw) return;
      insertPlainTextAtCaret(normalizePasted(raw));
    }, [insertPlainTextAtCaret]);

    const handleDrop = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
      e.preventDefault();
      const raw = e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
      if (!raw) return;
      const el = editorRef.current;
      if (!el) return;
      // Place the caret where the drop happened, then insert plain text.
      const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
      let placed = false;
      if (typeof doc.caretRangeFromPoint === 'function') {
        const r = doc.caretRangeFromPoint(e.clientX, e.clientY);
        if (r && el.contains(r.startContainer)) {
          const sel = window.getSelection();
          if (sel) { sel.removeAllRanges(); sel.addRange(r); placed = true; }
        }
      }
      if (!placed) {
        el.focus();
        placeCaretAtEnd(el);
      }
      insertPlainTextAtCaret(normalizePasted(raw));
    }, [insertPlainTextAtCaret]);

    const handleDragOver = useCallback((e: ReactDragEvent<HTMLDivElement>) => { e.preventDefault(); }, []);

    const handleMouseOver = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
      const target = e.target as Element | null;
      const pill = target && typeof target.closest === 'function' ? (target.closest('.mp-pill') as HTMLElement | null) : null;
      const el = editorRef.current;
      if (!pill || !el || !el.contains(pill)) return;
      const token = pill.getAttribute('data-token');
      if (!token) return;
      const item = itemsRef.current.find((it) => it.token === token);
      if (!item) return;
      cancelHoverClose();
      if (hoverTokenRef.current === token && hoverRef.current) return;
      hoverTokenRef.current = token;
      const next: PreviewHover = { item: item.ref, rect: rectOf(pill) };
      hoverRef.current = next;
      setHover(next);
    }, [cancelHoverClose]);

    const handleMouseOut = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
      const target = e.target as Element | null;
      const pill = target && typeof target.closest === 'function' ? (target.closest('.mp-pill') as HTMLElement | null) : null;
      if (!pill) return;
      const related = e.relatedTarget as Node | null;
      if (related && pill.contains(related)) return;
      scheduleHoverClose();
    }, [scheduleHoverClose]);

    const handleFocus = useCallback(() => {
      propsRef.current.onFocusChange?.(true);
      syncSuggest();
    }, [syncSuggest]);

    const handleBlur = useCallback(() => {
      propsRef.current.onFocusChange?.(false);
      setSuggest((prev) => (prev ? null : prev));
    }, []);

    // ----- effects: selection tracking, suggestion placement, cleanup -----

    useEffect(() => {
      const onSelection = () => { syncSuggest(); };
      document.addEventListener('selectionchange', onSelection);
      return () => document.removeEventListener('selectionchange', onSelection);
    }, [syncSuggest]);

    const suggestOpen = suggest !== null;
    useEffect(() => {
      if (!suggestOpen) return;
      let raf = 0;
      const onMove = () => {
        if (raf) return;
        raf = window.requestAnimationFrame(() => { raf = 0; syncSuggest(); });
      };
      window.addEventListener('scroll', onMove, true);
      window.addEventListener('resize', onMove);
      return () => {
        if (raf) window.cancelAnimationFrame(raf);
        window.removeEventListener('scroll', onMove, true);
        window.removeEventListener('resize', onMove);
      };
    }, [suggestOpen, syncSuggest]);

    useLayoutEffect(() => {
      if (!suggest) { setSuggestPos((prev) => (prev ? null : prev)); return; }
      const list = listRef.current;
      if (!list) return;
      const w = list.offsetWidth || 260;
      const h = list.offsetHeight || 200;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = suggest.anchor.left;
      if (left + w > vw - 8) left = vw - w - 8;
      if (left < 8) left = 8;
      let top = suggest.anchor.bottom + 6;
      if (top + h > vh - 8) top = suggest.anchor.top - 6 - h;
      if (top < 8) top = Math.max(8, Math.min(vh - h - 8, suggest.anchor.bottom + 6));
      setSuggestPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
    }, [suggest]);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (hoverTimerRef.current !== null) { window.clearTimeout(hoverTimerRef.current); hoverTimerRef.current = null; }
      };
    }, []);

    const options = useMemo(() => (suggest ? filterOptions(items, suggest.query) : []), [items, suggest]);
    const editorClass = ['mp-editor', className || '', empty ? 'is-empty' : '', error ? 'has-error' : ''].filter(Boolean).join(' ');

    return (
      <>
        <div
          ref={editorRef}
          id={id}
          className={editorClass}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          aria-placeholder={placeholder}
          data-placeholder={placeholder || ''}
          tabIndex={0}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          onInput={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onMouseOver={handleMouseOver}
          onMouseOut={handleMouseOut}
          onFocus={handleFocus}
          onBlur={handleBlur}
        />
        {suggest && createPortal(
          <div
            ref={listRef}
            className="mp-suggest"
            role="listbox"
            aria-label="引用素材"
            style={{
              left: suggestPos ? suggestPos.left : -9999,
              top: suggestPos ? suggestPos.top : -9999,
              visibility: suggestPos ? 'visible' : 'hidden',
            }}
            onMouseDown={(e) => e.preventDefault()}
          >
            {options.length > 0 ? options.map((it, i) => (
              <div
                key={it.token}
                role="option"
                aria-selected={i === suggest.active}
                className={`mp-suggest-item${i === suggest.active ? ' is-active' : ''}`}
                onMouseEnter={() => setSuggest((s) => (s && s.active !== i ? { ...s, active: i } : s))}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyMentionAtCaret(it)}
              >
                <span className="mp-suggest-thumb" aria-hidden="true"><RefMedia item={it.ref} iconSize={13}/></span>
                <b className="mp-suggest-short">{it.short}</b>
                <span className="mp-suggest-name">{it.name}</span>
                <small className="mp-suggest-kind">{KIND_LABEL[it.kind] || '素材'}</small>
              </div>
            )) : (
              <div className="mp-suggest-empty">没有匹配的素材</div>
            )}
          </div>,
          document.body,
        )}
        <RefPreviewPopup hover={hover} onEnter={cancelHoverClose} onLeave={scheduleHoverClose}/>
      </>
    );
  },
);

export default MentionPromptEditor;
