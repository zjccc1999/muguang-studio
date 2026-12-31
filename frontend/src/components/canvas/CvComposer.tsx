// language: TypeScript, file: frontend/src/components/canvas/CvComposer.tsx
// Per-node generation composer: anchored under the selected node in world space. Mode switch, reference
// thumbnails (own + upstream edge materials) with hover previews, @ mentions, model/params, submit.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUp, AudioLines, Film, Globe, Image as ImageIcon, Maximize2, Plus, X,
} from 'lucide-react';
import { RefPreviewPopup } from '../RefPreview';
import type { PreviewHover } from '../RefPreview';
import { SelectMenu, Spinner } from '../ui';
import type { SelectOption } from '../ui';
import type { AssetRef, Channel, VideoModel } from '../../types';
import type { ComposerMode, ComposerState } from './cvTypes';
import {
  MAX_PROMPT_LEN, MODE_LABELS, checkComposer, effectiveImageCount, flatModels, pickModelDefaults,
} from './cvDoc';
import { refThumbSrc } from '../studio/refMedia';
import { creditsToYuan } from '../../utils';
import '../../styles/canvas-composer.css';

export interface CvComposerProps {
  composer: ComposerState;
  onChange: (patch: Partial<ComposerState>) => void;
  channels: Channel[];
  modelsLoaded: boolean;
  submitting: boolean;
  focusSignal: number;
  extraHint: string;
  /** True for image_gen / video_gen nodes: the output kind is fixed, so the image/video switch is hidden. */
  modeLocked?: boolean;
  /** Materials wired in through incoming edges: shown as read-only pills, suggested after @, attached on submit. */
  upstream?: AssetRef[];
  onSubmit: () => void;
  onAddSelectedNode: () => void;
  onOpenAssetPick: () => void;
  onUploadFiles: (files: File[]) => void;
}

const NO_REFS: AssetRef[] = [];

/** Anchor snapshot taken when a menu opens: rect positions the fixed portal, trigger is excluded from outside-close. */
interface MenuAnchor {
  rect: DOMRect;
  trigger: HTMLElement | null;
}

function anchorFrom(el: HTMLElement): MenuAnchor {
  return { rect: el.getBoundingClientRect(), trigger: el };
}

interface PortalMenuProps {
  anchor: MenuAnchor;
  onClose: () => void;
  className?: string;
  role?: string;
  ariaLabel?: string;
  children: ReactNode;
}

/**
 * Generic fixed-position menu rendered into document.body, so clipped / pointer-events-limited
 * composer ancestors can never hide it. Opens upward from the trigger's rect, clamped to the viewport.
 * Closes on outside pointerdown, Escape, window resize, or when the owner closes it after a selection.
 */
function PortalMenu({ anchor, onClose, className = '', role = 'menu', ariaLabel, children }: PortalMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const rawBottom = window.innerHeight - anchor.rect.top + 8;
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const bottom = Math.max(8, rawBottom);
    const width = el.offsetWidth;
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    const left = Math.min(Math.max(8, anchor.rect.left), maxLeft);
    setPos((prev) => (prev && prev.left === left && prev.bottom === bottom ? prev : { left, bottom }));
  }, [anchor, rawBottom]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current && menuRef.current.contains(target)) return;
      if (anchor.trigger && anchor.trigger.contains(target)) return;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    const onResize = () => closeRef.current();
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [anchor]);

  return createPortal(
    <div
      ref={menuRef}
      className={`cv-portal-menu ${className}`.trim()}
      role={role}
      aria-label={ariaLabel}
      style={{
        position: 'fixed',
        left: pos ? pos.left : anchor.rect.left,
        bottom: pos ? pos.bottom : Math.max(8, rawBottom),
        zIndex: 1000,
        visibility: pos ? 'visible' : 'hidden',
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  );
}

const VIDEO_CHIPS: { id: string; label: string; presets: string[] }[] = [
  { id: 'style', label: '风格与运镜', presets: ['电影感推镜', '手持跟拍', '轨道横移', '航拍俯冲', '一镜到底长镜头'] },
  { id: 'plan3d', label: '3D规划', presets: ['360°环绕运镜', '俯视俯拍', '低角度仰拍', '侧面平视', '第一人称视角'] },
  { id: 'storyboard', label: '分镜', presets: ['远景转中景', '起承转合三镜', '多镜头快切', '推近特写'] },
];

const COUNT_OPTIONS: SelectOption[] = [1, 2, 3, 4].map((n) => ({ value: n, label: `${n} 张` }));

function refIdentity(r: AssetRef): string {
  return `${r.assetId ?? ''}|${r.url || r.filePath || ''}|${r.name || ''}|${r.mediaType}`;
}

function RefThumb({ item }: { item: AssetRef }) {
  const [stage, setStage] = useState(0);
  if (item.mediaType === 'audio') return <AudioLines size={17} />;
  if (item.mediaType === 'video') {
    if (item.thumbPath && stage === 0) {
      return <img src={item.thumbPath} alt="" draggable={false} onError={() => setStage(1)} />;
    }
    return <Film size={17} />;
  }
  const thumb = refThumbSrc(item);
  const original = item.url || item.filePath || '';
  const src = stage === 0 ? thumb : stage === 1 ? original : '';
  if (!src) return <ImageIcon size={17} />;
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      onError={() => setStage((s) => (s === 0 && original && original !== thumb ? 1 : 2))}
    />
  );
}

export default function CvComposer(props: CvComposerProps) {
  const {
    composer, onChange, channels, modelsLoaded, submitting, focusSignal, extraHint, onSubmit,
    onAddSelectedNode, onOpenAssetPick, onUploadFiles, modeLocked = false, upstream = NO_REFS,
  } = props;
  const { mode, prompt, refs } = composer;
  const pano = mode === 'image' && composer.panorama === true;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const addWrapRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | null>(null);
  const [hover, setHover] = useState<PreviewHover | null>(null);
  const [addMenu, setAddMenu] = useState<MenuAnchor | null>(null);
  const [chipMenu, setChipMenu] = useState<(MenuAnchor & { id: string }) | null>(null);
  const [caret, setCaret] = useState(0);
  const [mentionMuted, setMentionMuted] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const expandRef = useRef<HTMLTextAreaElement>(null);

  // ----- models -----
  const list = useMemo(() => flatModels(channels, mode), [channels, mode]);
  const selected = useMemo(
    () => list.find((f) => f.channelId === composer.channelId && f.model.key === composer.modelKey) || null,
    [list, composer.channelId, composer.modelKey],
  );
  const model: VideoModel | null = selected ? selected.model : null;
  // Own refs plus edge-connected upstream materials, deduplicated: what the submit will actually send.
  const pool = useMemo(() => {
    const seen = new Set(refs.map(refIdentity));
    const extra = upstream.filter((r) => !seen.has(refIdentity(r)));
    return extra.length ? [...refs, ...extra] : refs;
  }, [refs, upstream]);
  const isUpstreamOnly = (r: AssetRef) => !refs.some((x) => refIdentity(x) === refIdentity(r));
  const effectiveComposer = useMemo<ComposerState>(() => (pool === refs ? composer : { ...composer, refs: pool }), [composer, pool, refs]);
  const imgRefCount = pool.filter((r) => r.mediaType === 'image').length;
  const check = useMemo(() => checkComposer(effectiveComposer, model, list.length > 0), [effectiveComposer, model, list.length]);
  const hint = check.hint || extraHint;
  const imageCount = effectiveImageCount(composer.count);

  const modelOptions: SelectOption[] = useMemo(() => {
    const editOnly = mode === 'image' && imgRefCount > 0;
    const filtered = editOnly ? list.filter((f) => f.model.supportsEdit) : list;
    const opts: SelectOption[] = filtered.map((f) => {
      const ch = channels.find((c) => c.id === f.channelId);
      return { value: f.value, label: f.model.name || f.model.key, sublabel: ch?.name || undefined };
    });
    if (selected && !opts.some((o) => o.value === selected.value)) {
      opts.unshift({ value: selected.value, label: selected.model.name || selected.model.key });
    }
    return opts;
  }, [list, mode, imgRefCount, selected, channels]);

  const onPickModel = (value: string | number) => {
    const v = String(value);
    const found = list.find((f) => f.value === v);
    if (!found) return;
    const defaults = pickModelDefaults(found.model, mode, composer);
    onChange({ channelId: found.channelId, modelKey: found.model.key, videoMode: '', ...defaults });
  };

  // ----- textarea autosize & focus -----
  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const full = el.scrollHeight;
    el.style.height = `${Math.min(full, 196)}px`;
    // Only offer 展开 when the prompt really is clipped by the inline height cap.
    const next = full > 198;
    setOverflowing((prev) => (prev === next ? prev : next));
  }, [prompt]);

  const lastFocus = useRef(0);
  useEffect(() => {
    if (focusSignal > 0 && focusSignal !== lastFocus.current) {
      lastFocus.current = focusSignal;
      const el = taRef.current;
      if (el) {
        el.focus();
        const end = el.value.length;
        try { el.setSelectionRange(end, end); } catch { /* not focusable yet */ }
      }
    }
  }, [focusSignal]);

  // ----- expanded editor modal: Esc closes, full prompt scrolled to the top -----
  useEffect(() => {
    if (!expanded) return;
    const el = expandRef.current;
    if (el) {
      el.focus({ preventScroll: true });
      try { el.setSelectionRange(0, 0); } catch { /* not focusable yet */ }
      el.scrollTop = 0;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); setExpanded(false); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [expanded]);

  // ----- hover preview -----
  const cancelClose = () => {
    if (hoverTimer.current !== null) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  };
  const scheduleClose = () => {
    cancelClose();
    hoverTimer.current = window.setTimeout(() => { setHover(null); hoverTimer.current = null; }, 160);
  };
  useEffect(() => () => cancelClose(), []);

  const openPreview = (el: HTMLElement, item: AssetRef) => {
    cancelClose();
    const r = el.getBoundingClientRect();
    setHover({ item, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } });
  };

  // ----- @ mentions -----
  const mention = useMemo(() => {
    if (pool.length === 0) return null;
    const before = prompt.slice(0, caret);
    const m = /@([^\s@]*)$/.exec(before);
    if (!m) return null;
    return { start: caret - m[0].length, end: caret, query: m[1].toLowerCase() };
  }, [prompt, caret, pool.length]);

  useEffect(() => { setMentionMuted(false); setMentionIndex(0); }, [prompt, caret]);

  const mentionOpen = Boolean(mention) && !mentionMuted;
  const suggestions = useMemo(() => {
    if (!mention) return [];
    return pool.filter((r) => (r.name || '').toLowerCase().includes(mention.query));
  }, [mention, pool]);
  const showMention = mentionOpen && suggestions.length > 0;

  const syncCaret = (el: HTMLTextAreaElement) => {
    const pos = el.selectionStart ?? el.value.length;
    setCaret(pos);
  };

  const insertRefToken = (ref: AssetRef) => {
    const token = `@${ref.name} `;
    const el = taRef.current;
    const active = mention;
    const start = active ? active.start : (el ? el.selectionStart ?? prompt.length : prompt.length);
    const end = active ? active.end : (el ? el.selectionEnd ?? prompt.length : prompt.length);
    let next = prompt.slice(0, start) + token + prompt.slice(end);
    if (next.length > MAX_PROMPT_LEN) next = next.slice(0, MAX_PROMPT_LEN);
    const newCaret = Math.min(start + token.length, next.length);
    onChange({ prompt: next });
    setCaret(newCaret);
    setMentionMuted(true);
    window.requestAnimationFrame(() => {
      const node = taRef.current;
      if (!node) return;
      node.focus();
      try { node.setSelectionRange(newCaret, newCaret); } catch { /* ignore */ }
    });
  };

  const onTextKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (showMention) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const pick = suggestions[Math.min(mentionIndex, suggestions.length - 1)];
        if (pick) insertRefToken(pick);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMentionMuted(true);
        return;
      }
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (check.canSubmit && !submitting) onSubmit();
    }
  };

  const switchMode = (next: ComposerMode) => {
    if (modeLocked) return;
    if (next === mode) return;
    onChange({ mode: next, videoMode: '' });
  };

  const removeRef = (index: number) => {
    onChange({ refs: refs.filter((_, i) => i !== index), videoMode: '' });
    setHover(null);
  };

  const onFilePicked = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    onUploadFiles(Array.from(files));
  };

  const toggleAddMenu = (el: HTMLElement) => {
    setChipMenu(null);
    setAddMenu((cur) => (cur ? null : anchorFrom(el)));
  };

  const toggleChipMenu = (id: string, el: HTMLElement) => {
    setAddMenu(null);
    setChipMenu((cur) => (cur && cur.id === id ? null : { ...anchorFrom(el), id }));
  };

  // Append a preset phrase to the prompt, separated by a full-width comma when the prompt is non-empty.
  const appendPreset = (text: string) => {
    setChipMenu(null);
    const base = prompt.replace(/\s+$/, '');
    let next = base.length > 0 ? `${base}，${text}` : text;
    if (next.length > MAX_PROMPT_LEN) next = next.slice(0, MAX_PROMPT_LEN);
    onChange({ ...composer, prompt: next });
    const end = next.length;
    window.requestAnimationFrame(() => {
      const node = taRef.current;
      if (!node) return;
      node.focus();
      try { node.setSelectionRange(end, end); } catch { /* ignore */ }
      setCaret(end);
    });
  };

  // ----- select options -----
  const modeOptions: SelectOption[] = useMemo(
    () => (model?.modes || []).map((m) => ({ value: m, label: MODE_LABELS[m] || m })),
    [model],
  );
  const ratioOptions: SelectOption[] = useMemo(() => (model?.ratios || []).map((r) => ({ value: r, label: r })), [model]);
  const resolutionOptions: SelectOption[] = useMemo(() => (model?.resolutions || []).map((r) => ({ value: r, label: r })), [model]);
  const durationOptions: SelectOption[] = useMemo(
    () => (model?.durations || []).map((d) => ({ value: d, label: `${d} 秒` })),
    [model],
  );
  const showModeSelect = mode === 'video' && Boolean(model && (model.modes || []).length > 1);

  const submitTitle = submitting ? '生成中…' : hint || '开始生成';

  return (
    <div className={`cv-composer${submitting ? ' is-busy' : ''}`} onPointerDown={(e) => e.stopPropagation()}>
      {showMention && (
        <div className="cv-mention" role="listbox" aria-label="引用素材">
          <div className="cv-mention-label">引用画布素材</div>
          {suggestions.map((r, i) => (
            <button
              key={`${r.assetId ?? 'u'}-${r.url || r.filePath || r.name}-${i}`}
              type="button"
              role="option"
              aria-selected={i === Math.min(mentionIndex, suggestions.length - 1)}
              className={`cv-mention-item${i === Math.min(mentionIndex, suggestions.length - 1) ? ' is-active' : ''}${isUpstreamOnly(r) ? ' is-upstream' : ''}`}
              onMouseEnter={() => setMentionIndex(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertRefToken(r)}
            >
              <span className="cv-mention-ico">
                {r.mediaType === 'audio' ? <AudioLines size={14} /> : r.mediaType === 'video' ? <Film size={14} /> : <ImageIcon size={14} />}
              </span>
              <span className="cv-mention-name">{r.name || '未命名素材'}</span>
              <span className="cv-mention-type">{isUpstreamOnly(r) ? '上游 · ' : ''}{r.mediaType === 'audio' ? '音频' : r.mediaType === 'video' ? '视频' : '图片'}</span>
            </button>
          ))}
        </div>
      )}

      {/* Row 1: mode + refs + hint */}
      <div className="cv-composer-row1">
        {!modeLocked && (
          <div className="cv-seg" role="tablist" aria-label="生成类型">
            <button type="button" role="tab" aria-selected={mode === 'image'} className={mode === 'image' ? 'is-active' : ''} onClick={() => switchMode('image')}>
              <ImageIcon size={13} /><span>图片</span>
            </button>
            <button type="button" role="tab" aria-selected={mode === 'video'} className={mode === 'video' ? 'is-active' : ''} onClick={() => switchMode('video')}>
              <Film size={13} /><span>视频</span>
            </button>
          </div>
        )}

        <div className="cv-refs">
          {refs.map((r, i) => (
            <div
              key={`${r.assetId ?? 'u'}-${r.url || r.filePath || r.name}-${i}`}
              className="cv-ref-thumb"
              role="button"
              tabIndex={0}
              title={`${r.name || '素材'} · 点击插入 @引用`}
              aria-label={`引用 ${r.name || '素材'}`}
              onMouseEnter={(e) => openPreview(e.currentTarget, r)}
              onMouseLeave={scheduleClose}
              onClick={() => insertRefToken(r)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); insertRefToken(r); } }}
            >
              <RefThumb item={r} />
              <button
                type="button"
                className="cv-ref-x"
                title="移除参考素材"
                aria-label={`移除 ${r.name || '素材'}`}
                onClick={(e) => { e.stopPropagation(); removeRef(i); }}
              >
                <X size={10} />
              </button>
            </div>
          ))}
          {pool.filter(isUpstreamOnly).map((r, i) => (
            <div
              key={`up-${r.assetId ?? 'u'}-${r.url || r.filePath || r.name}-${i}`}
              className="cv-ref-thumb is-upstream"
              role="button"
              tabIndex={0}
              title={`${r.name || '素材'} · 上游连线素材，提交时自动附带`}
              aria-label={`上游素材 ${r.name || '素材'}`}
              onMouseEnter={(e) => openPreview(e.currentTarget, r)}
              onMouseLeave={scheduleClose}
              onClick={() => insertRefToken(r)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); insertRefToken(r); } }}
            >
              <RefThumb item={r} />
            </div>
          ))}
          <div className="cv-ref-add-wrap" ref={addWrapRef}>
            <button
              type="button"
              className={`cv-ref-add${addMenu ? ' is-open' : ''}`}
              onClick={(e) => toggleAddMenu(e.currentTarget)}
              onPointerDown={(e) => e.stopPropagation()}
              title="添加参考素材"
              aria-label="添加参考素材"
              aria-expanded={Boolean(addMenu)}
            >
              <Plus size={16} />
            </button>
          </div>
        </div>

        <span className="cv-composer-tip">输入 @ 可引用素材</span>
        {mode === 'image' && (
          <button
            type="button"
            className={`cv-pano-toggle${pano ? ' is-on' : ''}`}
            aria-pressed={pano}
            title="全景 360°：按模型支持的最宽画幅生成环视全景图"
            onClick={() => onChange({ panorama: !pano })}
          >
            <Globe size={13} /><span>全景</span>
          </button>
        )}
        <input
          ref={fileRef}
          type="file"
          multiple
          accept="image/*,video/*,audio/*"
          className="cv-hidden-file"
          onChange={(e) => { onFilePicked(e.target.files); e.target.value = ''; }}
        />
      </div>

      {mode === 'video' && (
        <div className="cv-video-chips" role="toolbar" aria-label="视频提示词灵感">
          {VIDEO_CHIPS.map((group) => (
            <button
              key={group.id}
              type="button"
              className={`cv-chip${chipMenu && chipMenu.id === group.id ? ' is-open' : ''}`}
              aria-haspopup="menu"
              aria-expanded={Boolean(chipMenu && chipMenu.id === group.id)}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => toggleChipMenu(group.id, e.currentTarget)}
            >
              {group.label}
            </button>
          ))}
          <span className="cv-chip is-muted" role="button" aria-disabled="true" title="样片库即将开放">样片</span>
        </div>
      )}

      {/* Row 2: prompt */}
      <div className="cv-composer-textwrap">
        <textarea
          ref={taRef}
          className="cv-composer-input"
          value={prompt}
          rows={2}
          maxLength={MAX_PROMPT_LEN}
          spellCheck={false}
          placeholder={mode === 'image' ? (pano ? '描述全景画面：环绕四周的景物、光线与气氛…' : '描述你想要生成的画面…') : '描述镜头：主体、动作、场景、光线与运镜…'}
          onChange={(e) => { onChange({ prompt: e.target.value }); syncCaret(e.target); }}
          onSelect={(e) => syncCaret(e.currentTarget)}
          onClick={(e) => syncCaret(e.currentTarget)}
          onKeyDown={onTextKeyDown}
          onBlur={() => { window.setTimeout(() => setMentionMuted(true), 120); }}
          aria-label={mode === 'image' ? '图片生成提示词' : '视频生成提示词'}
        />
        {(overflowing || prompt.length > 0) && (
          <button
            type="button"
            className={`cv-composer-expand${overflowing ? ' is-overflow' : ''}`}
            title="展开查看完整提示词"
            aria-label="展开提示词"
            onClick={() => setExpanded(true)}
          >
            <Maximize2 size={12} /><span>展开</span>
          </button>
        )}
      </div>

      {hint && <div className="cv-composer-hint">{hint}</div>}

      {/* Row 3: params + submit */}
      <div className="cv-composer-row3">
        <SelectMenu
          className="cv-sel cv-sel-model"
          value={selected ? selected.value : null}
          onChange={onPickModel}
          options={modelOptions}
          placeholder={modelsLoaded ? (modelOptions.length ? '选择模型' : '暂无可用模型') : '加载模型中…'}
          disabled={!modelsLoaded || list.length === 0}
          ariaLabel="选择模型"
          emptyText="暂无可用模型"
          menuClassName="cv-pop"
        />
        {mode === 'video' && showModeSelect && (
          <SelectMenu
            className="cv-sel cv-sel-mode"
            value={composer.videoMode || null}
            onChange={(v) => onChange({ videoMode: String(v) as ComposerState['videoMode'] })}
            options={modeOptions}
            ariaLabel="视频生成模式"
            menuClassName="cv-pop"
          />
        )}
        <SelectMenu
          className="cv-sel cv-sel-ratio"
          value={composer.ratio || null}
          onChange={(v) => onChange({ ratio: String(v) })}
          options={ratioOptions}
          disabled={!model || pano}
          ariaLabel="画面比例"
          emptyText="暂无比例"
          menuClassName="cv-pop"
        />
        <SelectMenu
          className="cv-sel cv-sel-res"
          value={composer.resolution || null}
          onChange={(v) => onChange({ resolution: String(v) })}
          options={resolutionOptions}
          disabled={!model}
          ariaLabel="分辨率"
          emptyText="暂无分辨率"
          menuClassName="cv-pop"
        />
        {mode === 'image' ? (
          <SelectMenu
            className="cv-sel cv-sel-count"
            value={imageCount}
            onChange={(v) => onChange({ ...composer, count: Number(v) })}
            options={COUNT_OPTIONS}
            ariaLabel="生成数量"
            menuClassName="cv-pop"
          />
        ) : (
          <span className="cv-count-fixed" title="每次生成 1 条视频">1X</span>
        )}
        {mode === 'video' && (
          <SelectMenu
            className="cv-sel cv-sel-dur"
            value={composer.duration || null}
            onChange={(v) => onChange({ duration: Number(v) })}
            options={durationOptions}
            disabled={!model}
            ariaLabel="视频时长"
            emptyText="暂无时长"
            menuClassName="cv-pop"
          />
        )}
        <div className="cv-composer-spacer" />
        <span className="cv-price" title={`预计消耗 ${check.costCredits} 算力`}>
          {check.costCredits > 0 ? `预计 ${creditsToYuan(check.costCredits)}` : '免费'}
        </span>
        <button
          type="button"
          className="cv-submit"
          disabled={submitting || !check.canSubmit}
          onClick={onSubmit}
          title={submitTitle}
          aria-label={submitTitle}
        >
          {submitting ? <Spinner size={18} /> : <ArrowUp size={19} />}
        </button>
      </div>

      {addMenu && (
        <PortalMenu
          anchor={addMenu}
          onClose={() => setAddMenu(null)}
          className="cv-menu cv-ref-menu"
          ariaLabel="添加参考素材"
        >
          <button type="button" role="menuitem" className="cv-menu-item" onClick={() => { setAddMenu(null); onAddSelectedNode(); }}>
            <ImageIcon size={15} /><span>从画布选中节点添加</span>
          </button>
          <button type="button" role="menuitem" className="cv-menu-item" onClick={() => { setAddMenu(null); onOpenAssetPick(); }}>
            <Plus size={15} /><span>从素材库选择</span>
          </button>
          <button type="button" role="menuitem" className="cv-menu-item" onClick={() => { setAddMenu(null); fileRef.current?.click(); }}>
            <Plus size={15} /><span>上传素材</span>
          </button>
        </PortalMenu>
      )}

      {chipMenu && (() => {
        const group = VIDEO_CHIPS.find((g) => g.id === chipMenu.id);
        if (!group) return null;
        return (
          <PortalMenu
            anchor={chipMenu}
            onClose={() => setChipMenu(null)}
            className="cv-chip-menu"
            ariaLabel={group.label}
          >
            {group.presets.map((text) => (
              <button
                key={text}
                type="button"
                role="menuitem"
                className="cv-menu-item"
                onClick={() => appendPreset(text)}
              >
                <span>{text}</span>
              </button>
            ))}
          </PortalMenu>
        );
      })()}

      {expanded && createPortal(
        <div
          className="cv-expand-overlay modal-overlay"
          onPointerDown={(e) => { if (e.target === e.currentTarget) setExpanded(false); }}
        >
          <div className="cv-expand-modal" role="dialog" aria-modal="true" aria-label="展开编辑提示词">
            <div className="cv-expand-head">
              <span className="cv-expand-title">{mode === 'image' ? '图片生成提示词' : '视频生成提示词'}</span>
              <span className="cv-expand-count">{prompt.length} / {MAX_PROMPT_LEN}</span>
              <button type="button" className="cv-expand-close" title="收起 (Esc)" aria-label="收起" onClick={() => setExpanded(false)}>
                <X size={16} />
              </button>
            </div>
            <textarea
              ref={expandRef}
              className="cv-expand-input"
              value={prompt}
              maxLength={MAX_PROMPT_LEN}
              spellCheck={false}
              placeholder={mode === 'image' ? '描述你想要生成的画面…' : '描述镜头：主体、动作、场景、光线与运镜…'}
              onChange={(e) => onChange({ prompt: e.target.value })}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  if (check.canSubmit && !submitting) { setExpanded(false); onSubmit(); }
                }
              }}
              aria-label={mode === 'image' ? '图片生成提示词（展开）' : '视频生成提示词（展开）'}
            />
            <div className="cv-expand-foot">
              <span className="cv-expand-tip">Esc 收起 · Ctrl / ⌘ + Enter {check.canSubmit && !submitting ? '生成' : '提交'}</span>
              <button type="button" className="cv-expand-done" onClick={() => setExpanded(false)}>完成</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {hover && (
        <RefPreviewPopup hover={hover} onEnter={cancelClose} onLeave={scheduleClose} />
      )}
    </div>
  );
}
