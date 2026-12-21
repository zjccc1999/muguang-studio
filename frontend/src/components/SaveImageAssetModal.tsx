import { useEffect, useRef, useState } from 'react';
import { Library, ShieldCheck } from 'lucide-react';
import { api, post } from '../api';
import { useApp } from '../context';
import type { Asset, ImageGeneration, Project } from '../types';
import { Field, Modal, SelectMenu, Spinner } from './ui';

export function SaveImageAssetModal({ generation, onClose }: { generation: ImageGeneration | null; onClose: () => void }) {
  const { notify } = useApp();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(0);
  const [category, setCategory] = useState('character');
  const [name, setName] = useState('');
  const [tags, setTags] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const savingRef = useRef(false);
  useEffect(() => {
    if (!generation) return;
    setName((generation.prompt || '生成图片').slice(0, 40));
    setProjectId(0); setCategory('character'); setTags(''); setLoading(true);
    const controller = new AbortController();
    api<{ projects: Project[] }>('/projects', { signal: controller.signal })
      .then((result) => setProjects(result.projects))
      .catch((error) => { if (!controller.signal.aborted) notify(error.message, 'error'); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [generation?.id]);
  async function save() {
    if (!generation || savingRef.current || !name.trim()) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const result = await post<{ asset: Asset; alreadySaved: boolean }>(`/image-generations/${generation.id}/save-asset`, { projectId: projectId || null, category, name: name.trim(), tags });
      notify(result.alreadySaved ? '这张图片已保存在所选文件夹与分类中' : `已保存到${projectId ? `《${projects.find((p) => p.id === projectId)?.title || ''}》` : '根目录/通用素材'}的${{ character: '角色', scene: '场景', prop: '道具', other: '其他' }[category as 'character']}分类`);
      onClose();
    } catch (error: any) { notify(error.message, 'error'); }
    finally { savingRef.current = false; setSaving(false); }
  }
  return <Modal open={Boolean(generation)} onClose={saving ? () => {} : onClose} size="md" title="保存到资产库" subtitle="选择根目录的通用素材，或指定项目与资产分类。"
    footer={<><button className="btn btn-secondary" type="button" onClick={onClose} disabled={saving}>取消</button><button className="btn btn-primary" type="button" onClick={save} disabled={saving || loading || !name.trim()}>{saving ? <Spinner size={15}/> : <Library size={15}/>}保存素材</button></>}>
    <div className="save-image-asset-preview">{generation?.imageUrl && <img src={generation.imageUrl} alt="待保存的生成图片"/>}</div>
    <Field label="素材名称" required><input className="input" value={name} maxLength={80} onChange={(event) => setName(event.target.value)}/></Field>
    <Field label="保存位置"><SelectMenu value={projectId} onChange={(value) => setProjectId(Number(value))} disabled={loading} options={[{ value: 0, label: '根目录 / 通用素材', sublabel: '可在所有项目中使用' }, ...projects.map((project) => ({ value: project.id, label: project.title, sublabel: '项目总文件夹' }))]}/></Field>
    <Field label="分类"><SelectMenu value={category} onChange={(value) => setCategory(String(value))} options={[{ value: 'character', label: '角色' }, { value: 'scene', label: '场景' }, { value: 'prop', label: '道具' }, { value: 'other', label: '其他' }]}/></Field>
    <Field label="标签" hint="逗号分隔，方便在画面描述里自动匹配角色与场景"><input className="input" value={tags} onChange={(event) => setTags(event.target.value)} placeholder="女主，雨夜，风衣"/></Field>
    <div className="inline-tip"><ShieldCheck size={14}/>资产库保存独立图片副本，不随生成产物的保存期限自动删除。</div>
  </Modal>;
}
