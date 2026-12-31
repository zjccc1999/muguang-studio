// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvContextMenu.tsx
// Canvas right-click menu: portalled to document.body, viewport-flipped, keyboard driven, one submenu level.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, ReactPortal } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight } from 'lucide-react';
import '../../styles/canvas-menu.css';

export interface ContextMenuItem {
  id: string;
  label?: string;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  /** When true only a divider is rendered; every other field is ignored. */
  separator?: boolean;
  onClick?: () => void;
  /** One submenu level is rendered. On second-level items this field is ignored. */
  submenu?: ContextMenuItem[];
}

export interface CvContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

const VIEWPORT_MARGIN = 8;
const EST_WIDTH = 220;
const EST_ITEM_HEIGHT = 32;
const EST_PADDING = 12; // 6px top + 6px bottom, mirrors .cv-ctx-menu
const SUBMENU_GAP = 4;
const ROOT_PADDING = 6; // must mirror .cv-ctx-menu padding
const SUBMENU_TOP_OFFSET = 6;

interface Point {
  left: number;
  top: number;
}

interface SubPlace extends Point {
  index: number;
}

function estimateHeight(items: ContextMenuItem[]): number {
  return items.length * EST_ITEM_HEIGHT + EST_PADDING;
}

function clampNumber(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), Math.max(min, max));
}

/** Prefer the anchor; flip to its left/up side when the box would cross the viewport edge, then clamp. */
function placeRoot(ax: number, ay: number, w: number, h: number, vw: number, vh: number): Point {
  let left = ax;
  let top = ay;
  if (left + w > vw - VIEWPORT_MARGIN) left = ax - w;
  if (top + h > vh - VIEWPORT_MARGIN) top = ay - h;
  left = clampNumber(left, VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - w);
  top = clampNumber(top, VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN - h);
  return { left: Math.round(left), top: Math.round(top) };
}

/** Submenu opens beside the parent item (right, else left) and is clamped to the viewport vertically. */
function placeSubmenu(parent: { left: number; right: number; top: number; bottom: number }, w: number, h: number, vw: number, vh: number): Point {
  let left = parent.right + SUBMENU_GAP;
  if (left + w > vw - VIEWPORT_MARGIN) left = parent.left - w - SUBMENU_GAP;
  let top = parent.top - ROOT_PADDING;
  if (top + h > vh - VIEWPORT_MARGIN) top = parent.bottom - h;
  left = clampNumber(left, VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - w);
  top = clampNumber(top, VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN - h);
  return { left: Math.round(left), top: Math.round(top) };
}

function submenuItemsOf(item: ContextMenuItem | undefined): ContextMenuItem[] | null {
  if (!item || item.separator) return null;
  return Array.isArray(item.submenu) && item.submenu.length > 0 ? item.submenu : null;
}

function isSelectable(item: ContextMenuItem | undefined): item is ContextMenuItem {
  return !!item && !item.separator && !item.disabled;
}

function firstSelectable(list: ContextMenuItem[]): number {
  return list.findIndex(isSelectable);
}

function lastSelectable(list: ContextMenuItem[]): number {
  for (let i = list.length - 1; i >= 0; i--) {
    if (isSelectable(list[i])) return i;
  }
  return -1;
}

/** Next selectable index in `dir`, wrapping around. from < 0 enters from the matching edge. */
function stepSelectable(list: ContextMenuItem[], from: number, dir: 1 | -1): number {
  const n = list.length;
  if (n === 0) return -1;
  if (from < 0) return dir === 1 ? firstSelectable(list) : lastSelectable(list);
  for (let step = 1; step <= n; step++) {
    const idx = ((from + dir * step) % n + n) % n;
    if (isSelectable(list[idx])) return idx;
  }
  return -1;
}

export function CvContextMenu({ x, y, items, onClose }: CvContextMenuProps): ReactPortal {
  const baseId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<number, HTMLDivElement>());
  const subItemRefs = useRef(new Map<number, HTMLDivElement>());
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [active, setActive] = useState(-1);
  const [openSub, setOpenSub] = useState<number | null>(null);
  const [subActive, setSubActive] = useState(-1);
  const [subPlace, setSubPlace] = useState<SubPlace | null>(null);

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
  // First frame uses the 220px / 32px-per-item estimate; the layout effect below swaps in measured size.
  const pos = placeRoot(x, y, size?.w ?? EST_WIDTH, size?.h ?? estimateHeight(items), vw, vh);

  const openCandidate = openSub !== null ? items[openSub] : undefined;
  const openCandidateSub = submenuItemsOf(openCandidate);
  const subIndex = openSub !== null && openCandidate && !openCandidate.disabled && openCandidateSub ? openSub : null;
  const subItems = subIndex !== null ? openCandidateSub : null;
  const subLabel = subIndex !== null ? items[subIndex]?.label || '更多' : '';

  // ---- measure real menu size (runs after every render; setSize bails out when unchanged) ----
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setSize((prev) => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
  });

  // ---- measure the open submenu and place it beside its parent item ----
  useLayoutEffect(() => {
    if (subIndex === null) {
      setSubPlace((prev) => (prev === null ? prev : null));
      return;
    }
    const parentEl = itemRefs.current.get(subIndex);
    const subEl = subRef.current;
    if (!parentEl || !subEl) return;
    const next = placeSubmenu(parentEl.getBoundingClientRect(), subEl.offsetWidth, subEl.offsetHeight, window.innerWidth, window.innerHeight);
    setSubPlace((prev) => (prev && prev.index === subIndex && prev.left === next.left && prev.top === next.top ? prev : { index: subIndex, ...next }));
  }, [subIndex, subItems]);

  // While subPlace is not yet measured for this submenu, estimate from the parent item so it never flashes at 0,0.
  let subStyle: Point | null = null;
  if (subIndex !== null && subItems) {
    if (subPlace && subPlace.index === subIndex) {
      subStyle = { left: subPlace.left, top: subPlace.top };
    } else {
      const parentEl = itemRefs.current.get(subIndex);
      subStyle = parentEl
        ? placeSubmenu(parentEl.getBoundingClientRect(), EST_WIDTH, estimateHeight(subItems), vw, vh)
        : { left: pos.left + EST_WIDTH, top: pos.top };
    }
  }

  // ---- focus the menu container on open ----
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  // ---- dismiss: mousedown outside (capture), resize, any scroll (capture) ----
  useEffect(() => {
    const inside = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      if (rootRef.current?.contains(target)) return true;
      if (subRef.current?.contains(target)) return true;
      return false;
    };
    const onMouseDown = (e: MouseEvent) => {
      if (inside(e.target)) return;
      onCloseRef.current();
    };
    const onResize = () => onCloseRef.current();
    const onScroll = (e: Event) => {
      // Scrolling a long menu / submenu itself must not dismiss it.
      if (inside(e.target)) return;
      onCloseRef.current();
    };
    document.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, []);

  const activate = (item: ContextMenuItem) => {
    if (!isSelectable(item)) return;
    const run = item.onClick;
    try {
      run?.();
    } finally {
      onCloseRef.current();
    }
  };

  const openSubmenu = (index: number, highlightFirst: boolean) => {
    const item = items[index];
    const list = submenuItemsOf(item);
    if (!item || item.disabled || !list) return;
    if (openSub !== index) {
      setOpenSub(index);
      setSubActive(highlightFirst ? firstSelectable(list) : -1);
    } else if (highlightFirst) {
      setSubActive((prev) => (prev >= 0 && isSelectable(list[prev]) ? prev : firstSelectable(list)));
    }
    setActive(index);
  };

  const closeSubmenu = () => {
    setOpenSub(null);
    setSubActive(-1);
  };

  // ---- keyboard: handled at document capture so canvas shortcuts never see these keys while open ----
  useEffect(() => {
    const submenuOpen = subIndex !== null && subItems !== null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      const key = e.key;
      const isActivate = key === 'Enter' || key === ' ' || key === 'Spacebar';
      const isNav = key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End';
      if (!isActivate && !isNav && key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      if (key === 'Escape') {
        // Step back one level: submenu first, then the whole menu.
        if (openSub !== null) closeSubmenu();
        else onCloseRef.current();
        return;
      }

      if (submenuOpen && subItems) {
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          const next = stepSelectable(subItems, subActive, key === 'ArrowDown' ? 1 : -1);
          if (next >= 0) setSubActive(next);
          return;
        }
        if (key === 'Home') {
          const first = firstSelectable(subItems);
          if (first >= 0) setSubActive(first);
          return;
        }
        if (key === 'End') {
          const last = lastSelectable(subItems);
          if (last >= 0) setSubActive(last);
          return;
        }
        if (key === 'ArrowLeft') {
          closeSubmenu();
          return;
        }
        if (isActivate) {
          const it = subActive >= 0 ? subItems[subActive] : undefined;
          if (it && isSelectable(it)) activate(it);
        }
        // ArrowRight does nothing: there is only one submenu level.
        return;
      }

      if (key === 'ArrowDown' || key === 'ArrowUp') {
        const next = stepSelectable(items, active, key === 'ArrowDown' ? 1 : -1);
        if (next >= 0) setActive(next);
        return;
      }
      if (key === 'Home') {
        const first = firstSelectable(items);
        if (first >= 0) setActive(first);
        return;
      }
      if (key === 'End') {
        const last = lastSelectable(items);
        if (last >= 0) setActive(last);
        return;
      }
      const current = active >= 0 ? items[active] : undefined;
      if (key === 'ArrowRight') {
        if (current && isSelectable(current) && submenuItemsOf(current)) openSubmenu(active, true);
        return;
      }
      if (isActivate) {
        if (!current || !isSelectable(current)) return;
        if (submenuItemsOf(current)) openSubmenu(active, true);
        else activate(current);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, active, openSub, subActive, subIndex, subItems]);

  // ---- keep the highlighted row visible in a scrolling menu ----
  useEffect(() => {
    if (active < 0) return;
    itemRefs.current.get(active)?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  useEffect(() => {
    if (subActive < 0) return;
    subItemRefs.current.get(subActive)?.scrollIntoView({ block: 'nearest' });
  }, [subActive]);

  const onRootHover = (item: ContextMenuItem, index: number) => {
    if (!isSelectable(item)) return;
    setActive(index);
    if (submenuItemsOf(item)) {
      if (openSub !== index) {
        setOpenSub(index);
        setSubActive(-1);
      }
    } else if (openSub !== null) {
      closeSubmenu();
    }
  };

  const onRootClick = (item: ContextMenuItem, index: number) => {
    if (!isSelectable(item)) return;
    setActive(index);
    // A parent row only opens its submenu; its own onClick is never fired.
    if (submenuItemsOf(item)) {
      setOpenSub(index);
      return;
    }
    activate(item);
  };

  const onSubHover = (item: ContextMenuItem, index: number) => {
    if (!isSelectable(item)) return;
    setSubActive(index);
  };

  const renderEntries = (list: ContextMenuItem[], level: 'root' | 'sub'): ReactNode[] => {
    const refs = level === 'root' ? itemRefs : subItemRefs;
    return list.map((item, index) => {
      const key = `${level}-${index}-${item.id}`;
      if (item.separator) {
        return <div key={key} className="cv-ctx-sep" role="separator" aria-orientation="horizontal" />;
      }
      const sub = level === 'root' ? submenuItemsOf(item) : null;
      const selectable = isSelectable(item);
      const isActive = selectable && (level === 'root' ? active === index : subActive === index);
      const className = `cv-ctx-item${item.danger ? ' is-danger' : ''}${selectable ? '' : ' is-disabled'}${isActive ? ' is-active' : ''}`;
      return (
        <div
          key={key}
          id={`${baseId}-${level}-${index}`}
          ref={(el) => {
            if (el) refs.current.set(index, el);
            else refs.current.delete(index);
          }}
          className={className}
          role={item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
          aria-checked={item.checked !== undefined ? Boolean(item.checked) : undefined}
          aria-disabled={selectable ? undefined : true}
          aria-haspopup={sub ? 'menu' : undefined}
          aria-expanded={sub ? openSub === index : undefined}
          onMouseEnter={level === 'root' ? () => onRootHover(item, index) : () => onSubHover(item, index)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={level === 'root' ? () => onRootClick(item, index) : () => activate(item)}
        >
          <span className="cv-ctx-icon" aria-hidden="true">{item.icon}</span>
          <span className="cv-ctx-label">{item.label}</span>
          {item.shortcut ? <span className="cv-ctx-shortcut">{item.shortcut}</span> : null}
          {item.checked ? <Check className="cv-ctx-check" size={15} strokeWidth={2} aria-hidden="true" /> : null}
          {sub ? <ChevronRight className="cv-ctx-arrow" size={15} strokeWidth={2} aria-hidden="true" /> : null}
        </div>
      );
    });
  };

  const activeDescendant = subIndex !== null && subActive >= 0
    ? `${baseId}-sub-${subActive}`
    : active >= 0 && items[active] && !items[active].separator
      ? `${baseId}-root-${active}`
      : undefined;

  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const hold = (e: { preventDefault: () => void; stopPropagation: () => void }) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const blockContext = (e: { preventDefault: () => void; stopPropagation: () => void }) => {
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <>
      <div
        ref={rootRef}
        className="cv-ctx-menu"
        role="menu"
        aria-label="画布操作菜单"
        aria-activedescendant={activeDescendant}
        tabIndex={-1}
        style={{ left: pos.left, top: pos.top }}
        onPointerDown={stop}
        onMouseDown={hold}
        onClick={stop}
        onDoubleClick={stop}
        onContextMenu={blockContext}
        onWheel={stop}
      >
        {renderEntries(items, 'root')}
      </div>
      {subItems && subStyle ? (
        <div
          ref={subRef}
          className="cv-ctx-menu cv-ctx-submenu"
          role="menu"
          aria-label={subLabel}
          tabIndex={-1}
          style={{ left: subStyle.left, top: subStyle.top }}
          onPointerDown={stop}
          onMouseDown={hold}
          onClick={stop}
          onDoubleClick={stop}
          onContextMenu={blockContext}
          onWheel={stop}
        >
          {renderEntries(subItems, 'sub')}
        </div>
      ) : null}
    </>,
    document.body,
  );
}

export default CvContextMenu;
