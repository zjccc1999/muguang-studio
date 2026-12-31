// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvShortcuts.tsx
// Shortcut cheat-sheet for the canvas, opened with ? / F1 or from the zoombar keyboard button.
import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import '../../styles/canvas-shortcuts.css';

interface CvShortcutsProps {
  onClose: () => void;
}

const GROUPS: { title: string; rows: [string, string][] }[] = [
  {
    title: '画布',
    rows: [
      ['空格 + 拖动 / 鼠标中键拖动', '平移画布'],
      ['滚轮 / 触控板', '缩放画布'],
      ['双击空白', '打开添加节点菜单'],
      ['小地图 点击 / 拖动', '快速定位视口'],
    ],
  },
  {
    title: '选择',
    rows: [
      ['点击节点', '选中节点'],
      ['Ctrl/Shift + 点击', '加选 / 取消节点'],
      ['拖动空白', '框选节点'],
      ['Ctrl + A', '全选节点'],
      ['Esc', '取消选择 / 关闭浮层'],
    ],
  },
  {
    title: '编辑',
    rows: [
      ['Ctrl + C / Ctrl + V', '复制 / 粘贴节点'],
      ['Ctrl + D', '原地复制所选'],
      ['Ctrl + G / Ctrl + Shift + G', '打组 / 解组'],
      ['Delete / Backspace', '删除所选内容'],
      ['Ctrl + Z / Ctrl + Shift + Z', '撤销与重做'],
      ['Ctrl + S', '立即保存'],
      ['Alt + 拖动', '暂停吸附对齐'],
    ],
  },
  {
    title: '生成与帮助',
    rows: [
      ['全部运行', '依次运行所选的生成节点'],
      ['? / F1', '打开快捷键面板'],
    ],
  },
];

export default function CvShortcuts({ onClose }: CvShortcutsProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { closeRef.current?.focus(); }, []);

  return (
    <div
      className="cvsc-mask"
      role="presentation"
      onPointerDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="cvsc-panel" role="dialog" aria-modal="true" aria-labelledby="cvsc-title">
        <header className="cvsc-head">
          <div>
            <h2 id="cvsc-title">快捷键</h2>
            <p>画布上的操作都能在这里找到</p>
          </div>
          <button ref={closeRef} type="button" className="cvsc-close" onClick={onClose} aria-label="关闭快捷键面板">
            <X size={16} />
          </button>
        </header>
        <div className="cvsc-grid">
          {GROUPS.map((g) => (
            <section key={g.title} className="cvsc-group">
              <h3>{g.title}</h3>
              {g.rows.map(([keys, label]) => (
                <div key={label} className="cvsc-row">
                  <span className="cvsc-label">{label}</span>
                  <span className="cvsc-keys">
                    {keys.split(' / ').map((k, i) => (
                      <span key={k} className="cvsc-combo">
                        {i > 0 && <i>/</i>}
                        {k.split(' + ').map((part, j) => (
                          <span key={part} className="cvsc-part">
                            {j > 0 && <em>+</em>}
                            <kbd>{part}</kbd>
                          </span>
                        ))}
                      </span>
                    ))}
                  </span>
                </div>
              ))}
            </section>
          ))}
        </div>
        <footer className="cvsc-foot">按 <kbd>?</kbd> 或 <kbd>Esc</kbd> 关闭</footer>
      </div>
    </div>
  );
}
