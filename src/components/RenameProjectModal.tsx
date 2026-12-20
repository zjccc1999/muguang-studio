import { useEffect, useRef, useState } from 'react';
import { patch } from '../api';
import { useApp } from '../context';
import type { Project } from '../types';
import { Field, Modal, Spinner } from './ui';

interface RenameProjectModalProps {
  project: Project | null;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}

export function RenameProjectModal({ project, onClose, onSaved }: RenameProjectModalProps) {
  const { notify } = useApp();
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!project) return;
    setTitle(project.title);
    setError('');
    const timer = window.setTimeout(() => { input.current?.focus(); input.current?.select(); }, 0);
    return () => window.clearTimeout(timer);
  }, [project]);
  const close = () => { if (!flight.current) onClose(); };
  async function save() {
    if (!project || flight.current) return;
    const name = title.trim();
    if (!name || name.length > 40) { setError('项目名称需为 1–40 个字符'); input.current?.focus(); return; }
    if (name === project.title) { onClose(); return; }
    flight.current = true;
    setSaving(true);
    setError('');
    try {
      await patch(`/projects/${project.id}`, { title: name });
      notify(`项目已改名为《${name}》`);
      await onSaved();
      onClose();
    } catch (cause: any) { setError(cause.message || '项目改名失败，请重试'); }
    finally { flight.current = false; setSaving(false); }
  }
  return (
    <Modal open={Boolean(project)} onClose={close} size="sm" title="项目改名" subtitle="改名后，剧本工坊、视频台与项目素材文件夹会同步显示新名称。"
      footer={<><button type="button" className="btn btn-secondary" disabled={saving} onClick={close}>取消</button><button type="submit" form="rename-project-form" className="btn btn-primary" disabled={saving}>{saving && <Spinner size={14}/>}保存名称</button></>}>
      <form id="rename-project-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <Field label="项目名称" required hint="1–40 个字符。分集、片段、素材与任务记录保持不变。">
          <input ref={input} className="input" autoComplete="off" value={title} maxLength={40} disabled={saving} onChange={(event) => { setTitle(event.target.value); setError(''); }}/>
        </Field>
        {error && <div className="form-error" role="alert">{error}</div>}
      </form>
    </Modal>
  );
}
