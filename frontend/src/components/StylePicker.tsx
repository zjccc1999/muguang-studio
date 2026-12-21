import { useEffect, useMemo, useState } from 'react';
import { Check, Palette, Sparkles } from 'lucide-react';
import { Modal } from './ui';
import { STYLE_CATEGORIES, STYLE_PRESETS, type StylePreset } from '../stylePresets';
import '../styles/style-picker.css';

export function StylePickerModal({ open, onClose, onApply, currentStyleId, targetLabel = '画面描述' }: {
  open: boolean; onClose: () => void; onApply: (style: StylePreset | null) => void; currentStyleId?: string | null; targetLabel?: string;
}) {
  const [category, setCategory] = useState('全部');
  const [selectedId, setSelectedId] = useState<string>(currentStyleId || STYLE_PRESETS[0].id);
  useEffect(() => {
    if (!open) return;
    setSelectedId(currentStyleId || STYLE_PRESETS[0].id);
    setCategory('全部');
  }, [open, currentStyleId]);
  const list = useMemo(() => category === '全部' ? STYLE_PRESETS : STYLE_PRESETS.filter((s) => s.category === category), [category]);
  const selected = STYLE_PRESETS.find((s) => s.id === selectedId) || list[0] || STYLE_PRESETS[0];
  return (
    <Modal open={open} onClose={onClose} size="xl" title="预设风格库" subtitle={`选择一种常用视觉风格，自动把风格描述放到${targetLabel}前面，可继续修改或随时取消。`}
      footer={<><button type="button" className="btn btn-ghost" onClick={() => { onApply(null); onClose(); }}>不使用风格 / 清除</button><span style={{ flex: 1 }}/><button type="button" className="btn btn-secondary" onClick={onClose}>取消</button><button type="button" className="btn btn-primary" onClick={() => { onApply(selected); onClose(); }}><Sparkles size={15}/>使用「{selected.name}」</button></>}>
      <div className="style-picker">
        <div className="style-picker-left">
          <div className="style-cats">
            {STYLE_CATEGORIES.map((c) => <button key={c} type="button" className={category === c ? 'is-active' : ''} onClick={() => { setCategory(c); if (c !== '全部' && !STYLE_PRESETS.some((s) => s.id === selectedId && s.category === c)) setSelectedId(STYLE_PRESETS.find((s) => s.category === c)?.id || selectedId); }}>{c}</button>)}
          </div>
          <div className="style-grid">
            {list.map((s) => (
              <button key={s.id} type="button" className={`style-card ${selected.id === s.id ? 'is-selected' : ''}`} onClick={() => setSelectedId(s.id)} onDoubleClick={() => { onApply(s); onClose(); }}>
                <div className="style-card-img"><img src={s.image} alt="" style={{ filter: s.filter }} loading="lazy"/><span className="style-card-tint" style={{ background: `linear-gradient(0deg, rgba(4,8,18,.86), rgba(4,8,18,.05) 58%)` }}/>{selected.id === s.id && <span className="style-card-check"><Check size={13}/></span>}<strong>{s.name}</strong></div>
              </button>
            ))}
          </div>
        </div>
        <aside className="style-picker-side">
          <div className="style-preview-big"><img src={selected.image} alt={selected.name} style={{ filter: selected.filter }}/><span className="style-preview-badge" style={{ borderColor: selected.accent }}>{selected.category}</span></div>
          <div className="style-side-copy">
            <h3>{selected.name}</h3>
            <p>{selected.description}</p>
          </div>
          <div className="style-snippet-card">
            <span>将添加到{targetLabel}之前</span>
            <p>{selected.prompt}</p>
          </div>
          <div className="style-side-note"><Palette size={13}/>只追加风格描述，不覆盖你已写好的主体、动作与镜头内容。</div>
        </aside>
      </div>
    </Modal>
  );
}

export function applyPresetToPrompt(prompt: string, oldStyle: StylePreset | null | undefined, newStyle: StylePreset | null | undefined, separator = '，') {
  let rest = String(prompt || '').trim();
  if (oldStyle?.prompt && rest.startsWith(oldStyle.prompt)) {
    rest = rest.slice(oldStyle.prompt.length).replace(/^[，。,.、\s]+/, '').trim();
  }
  if (!newStyle) return rest;
  return rest ? `${newStyle.prompt}${separator}${rest}` : newStyle.prompt;
}
