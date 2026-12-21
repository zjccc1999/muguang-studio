import { Children, cloneElement, createContext, Fragment, isValidElement, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, CheckCircle2, ChevronDown, Clock3, LoaderCircle, SearchX, X, XCircle } from 'lucide-react';
import { useClickOutside } from '../hooks';

const modalStack: symbol[] = [];
let modalBaseOverflow: string | null = null;

// ---------- SelectMenu ----------
export interface SelectOption {
  value: string | number;
  label: ReactNode;
  sublabel?: string;
  tag?: string;
  disabled?: boolean;
  hint?: string;
  searchText?: string;
}

interface SelectMenuProps {
  value: string | number | null | undefined;
  onChange: (value: any) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  menuClassName?: string;
  ariaLabel?: string;
  emptyText?: string;
}

const FieldLabelContext = createContext<string | undefined>(undefined);

export function SelectMenu({ value, onChange, options, placeholder = '请选择', disabled, className = '', menuClassName = '', ariaLabel, emptyText = '暂无可选项' }: SelectMenuProps) {
  const fieldLabelId = useContext(FieldLabelContext);
  const [open, setOpen] = useState(false);
  // Stable handler: useClickOutside re-binds document listeners whenever the
  // callback identity changes, so an inline arrow re-attached them every render
  // (StudioPage re-renders on each 2.5s status poll).
  const closeMenu = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(closeMenu);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const selected = options.find((o) => o.value === value);
  useEffect(() => {
    if (!open) return;
    // Capture phase + preventDefault: Escape closes only the popover, never the
    // surrounding Modal (whose listener checks defaultPrevented).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  return (
    <div className={`select-menu ${open ? 'is-open' : ''} ${disabled ? 'is-disabled' : ''} ${className}`} ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className="select-trigger"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabel ? undefined : fieldLabelId}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="select-value">
          {selected ? (
            <>
              <span className="select-label">{selected.label}</span>
              {selected.tag && <span className="select-tag">{selected.tag}</span>}
            </>
          ) : <span className="select-placeholder">{placeholder}</span>}
        </span>
        <ChevronDown size={15} className="select-chevron"/>
      </button>
      {open && (
        <div className={`select-popover ${menuClassName}`} role="listbox">
          {options.length === 0 && <div className="select-empty">{emptyText}</div>}
          {options.map((opt) => {
            const active = opt.value === value;
            return (
              <button
                key={String(opt.value)}
                type="button"
                role="option"
                aria-selected={active}
                disabled={opt.disabled}
                className={`select-option ${active ? 'is-selected' : ''}`}
                onClick={() => {
                  if (opt.disabled) return;
                  onChange(opt.value);
                  setOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                }}
              >
                <span className="select-option-main">
                  <span className="select-option-label">{opt.label}</span>
                  {(opt.sublabel || opt.hint) && <span className="select-option-sub">{opt.disabled && opt.hint ? opt.hint : (opt.sublabel || opt.hint)}</span>}
                </span>
                {opt.tag && <span className="select-option-tag">{opt.tag}</span>}
                {active && <Check size={15} className="select-check"/>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------- Modal ----------
interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  bodyClassName?: string;
  hideHeader?: boolean;
}

export function Modal({ open, onClose, title, subtitle, children, footer, size = 'md', className = '', bodyClassName = '', hideHeader }: ModalProps) {
  // Keep the latest onClose without re-running the open/close effect when the
  // parent passes a fresh arrow function each render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    const token = Symbol('modal');
    if (modalStack.length === 0) modalBaseOverflow = document.body.style.overflow;
    modalStack.push(token);
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.contains(document.activeElement)) {
      try { dialog.focus({ preventScroll: true }); } catch { dialog.focus(); }
    }
    const focusable = () => dialog
      ? Array.from(dialog.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        .filter((el) => el.getClientRects().length > 0)
      : [];
    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== token) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || e.isComposing) return;
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !dialog) return;
      const items = focusable();
      if (!items.length) { e.preventDefault(); dialog.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const outside = !active || !dialog.contains(active) || active === dialog;
      if (e.shiftKey && (outside || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (outside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      const index = modalStack.indexOf(token);
      if (index >= 0) modalStack.splice(index, 1);
      if (modalStack.length === 0 && modalBaseOverflow !== null) {
        document.body.style.overflow = modalBaseOverflow;
        modalBaseOverflow = null;
      }
      if (previousFocus?.isConnected) {
        try { previousFocus.focus({ preventScroll: true }); } catch { /* trigger cannot take focus anymore */ }
      }
    };
  }, [open]);
  if (!open) return null;
  const titleText = typeof title === 'string' ? title : undefined;
  return createPortal(
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`modal modal-${size} ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={!hideHeader && title ? titleId : undefined}
        aria-label={hideHeader || !title ? titleText : undefined}
      >
        {!hideHeader && (
          <div className="modal-head">
            <div className="modal-head-text">
              <h2 id={titleId}>{title}</h2>
              {subtitle && <p>{subtitle}</p>}
            </div>
            <button type="button" className="icon-btn modal-close" onClick={onClose} aria-label="关闭"><X size={18}/></button>
          </div>
        )}
        {hideHeader && <button type="button" className="icon-btn modal-close modal-close-floating" onClick={onClose} aria-label="关闭"><X size={18}/></button>}
        <div className={`modal-body ${bodyClassName}`}>{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

// ---------- ConfirmDialog ----------
interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({ open, title, description, confirmText = '确认', cancelText = '取消', danger = true, loading, onConfirm, onClose }: ConfirmDialogProps) {
  return (
    <Modal
      open={open}
      onClose={loading ? () => {} : onClose}
      title={title}
      size="sm"
      footer={(
        <>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={loading} autoFocus>{cancelText}</button>
          <button type="button" className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`} onClick={onConfirm} disabled={loading}>
            {loading && <LoaderCircle size={15} className="spin"/>}{confirmText}
          </button>
        </>
      )}
    >
      <div className="confirm-content">
        {danger && <div className="confirm-icon"><AlertTriangle size={21}/></div>}
        <div className="confirm-text">{description}</div>
      </div>
    </Modal>
  );
}

// ---------- StatusPill ----------
const STATUS_LABELS: Record<string, string> = {
  queued: '排队中', submitting: '提交中', processing: '生成中', succeeded: '已完成', failed: '生成失败', canceled: '已取消',
  draft: '草稿', generating: '生成中', ready: '已就绪', in_progress: '制作中', completed: '已完成', archived: '已归档',
  active: '已启用', disabled: '已停用'
};

function statusTone(status: string): string {
  if (['succeeded', 'ready', 'completed', 'active'].includes(status)) return 'green';
  if (['processing', 'submitting', 'generating', 'in_progress'].includes(status)) return 'blue';
  if (status === 'queued') return 'amber';
  if (status === 'failed') return 'red';
  return 'gray';
}

export function StatusPill({ status, label, className = '' }: { status: string; label?: string; className?: string }) {
  const tone = statusTone(status);
  const icon = tone === 'green' ? <CheckCircle2 size={13}/> : tone === 'blue' ? <LoaderCircle size={13} className={['generating', 'processing', 'submitting'].includes(status) ? 'spin' : ''}/> : tone === 'amber' ? <Clock3 size={13}/> : tone === 'red' ? <XCircle size={13}/> : null;
  return <span className={`status-pill tone-${tone} ${className}`}>{icon || <span className="status-dot"/>}{label || STATUS_LABELS[status] || status}</span>;
}

// ---------- misc ----------
export function Spinner({ size = 18, className = '' }: { size?: number; className?: string }) {
  return <LoaderCircle size={size} className={`spin ${className}`}/>;
}

export function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label || '切换'} disabled={disabled} className={`switch ${checked ? 'is-on' : ''}`} onClick={() => onChange(!checked)}>
      <span className="switch-thumb"/>
    </button>
  );
}

export function EmptyState({ icon, title, description, action, compact }: { icon?: ReactNode; title: string; description?: ReactNode; action?: ReactNode; compact?: boolean }) {
  return (
    <div className={`empty-state ${compact ? 'is-compact' : ''}`}>
      <div className="empty-icon">{icon || <SearchX size={24}/>}</div>
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function Avatar({ name, color, size = 34 }: { name: string; color?: string; size?: number }) {
  const initial = Array.from(name || '?')[0] || '?';
  const style: CSSProperties = { width: size, height: size, background: color || '#3457f5', fontSize: Math.round(size * 0.42) };
  return <span className="avatar" style={style}>{initial}</span>;
}

export function Field({ label, hint, required, children, className = '', action }: { label: ReactNode; hint?: ReactNode; required?: boolean; children: ReactNode; className?: string; action?: ReactNode }) {
  const fieldId = useId();
  const labelId = `${fieldId}-label`;
  const hintId = `${fieldId}-hint`;
  let firstControlId: string | undefined;
  let controlIndex = 0;
  function associate(nodes: ReactNode): ReactNode {
    return Children.map(nodes, (child) => {
      if (!isValidElement<Record<string, any>>(child)) return child;
      const element = child as ReactElement<Record<string, any>>;
      const { props, type } = element;
      if (typeof type === 'string' && ['input', 'textarea', 'select'].includes(type)) {
        const id = props.id || `${fieldId}-control-${controlIndex++}`;
        firstControlId ||= id;
        return cloneElement(element, { id, 'aria-labelledby': props['aria-labelledby'] || (props['aria-label'] ? undefined : labelId), 'aria-describedby': props['aria-describedby'] || (hint ? hintId : undefined), 'aria-required': props['aria-required'] ?? (required || undefined) });
      }
      if ((typeof type === 'string' || type === Fragment) && props.children) return cloneElement(element, {}, associate(props.children));
      return child;
    });
  }
  const controls = associate(children);
  return (
    <div className={`form-field ${className}`} role="group" aria-labelledby={labelId}>
      <span className="form-label-row"><label id={labelId} htmlFor={firstControlId} className="form-label">{label}{required && <em aria-hidden="true">*</em>}</label>{action}</span>
      <FieldLabelContext.Provider value={labelId}>{controls}</FieldLabelContext.Provider>
      {hint && <span id={hintId} className="form-hint">{hint}</span>}
    </div>
  );
}

export function ProgressRing({ value, size = 54, stroke = 5, label }: { value: number; size?: number; stroke?: number; label?: ReactNode }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const safe = Math.max(0, Math.min(100, value || 0));
  return (
    <div className="progress-ring" style={{ width: size, height: size }}>
      <svg width={size} height={size}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,.14)" strokeWidth={stroke}/>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - safe / 100)} transform={`rotate(-90 ${size / 2} ${size / 2})`}/>
      </svg>
      <span>{label ?? `${Math.round(safe)}%`}</span>
    </div>
  );
}
