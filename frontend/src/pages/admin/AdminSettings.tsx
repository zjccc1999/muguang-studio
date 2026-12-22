// language: TSX, file: frontend/src/pages/admin/AdminSettings.tsx
// Admin · system settings: site identity, creation defaults, network/storage,
// retention windows, runtime info and the self-update controls.
import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle, CheckCircle2, Clapperboard, Download, Eye, FolderOpen, HardDrive, Layers3,
  MemoryStick, RefreshCw, Save, Settings, ShieldCheck, Sparkles, Trash2
} from 'lucide-react';
import { api, post, put } from '../../api';
import { useApp } from '../../context';
import { ConfirmDialog, EmptyState, Field, SelectMenu, Spinner, Switch } from '../../components/ui';
import { formatDateTime } from '../../utils';
import '../../styles/admin.css';
// ================= Settings =================
export function AdminSettings() {
  const { notify, refreshConfig, copy } = useApp();
  const [loading, setLoading] = useState(true); const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(''); const [reloadKey, setReloadKey] = useState(0);
  const saveRef = useRef(false); const checkRef = useRef(false); const downloadRef = useRef(false);
  const [channels, setChannels] = useState<{ id: number; name: string; provider: string; enabled: boolean }[]>([]);
  const [storage, setStorage] = useState<any>(null);
  const [runtime, setRuntime] = useState<any>(null);
  const [retention, setRetention] = useState<any>(null);
  const [network, setNetwork] = useState<{ localUrl: string; lanUrls: string[]; lanEnabled: boolean; boundHost: string } | null>(null);
  const [networkConfirm, setNetworkConfirm] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<any>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [showUpdateNotes, setShowUpdateNotes] = useState(true);
  const retentionOptions = [7, 15, 30, 90, 365, 0].map((days) => ({ value: days, label: days === 0 ? '永久保存' : `${days} 天`, sublabel: days === 30 ? '默认' : undefined }));
  const [form, setForm] = useState<any>({ siteName: '幕光 AI', siteTagline: '短剧视频工坊', defaultVideoModel: 'happywan-standard-r2v', defaultResolution: '1080P', defaultRatio: '9:16', defaultDuration: 5, defaultChannelId: 0, allowRegistration: false, defaultCredits: 20000, publicBaseUrl: '', outboundProxy: '', updateProxy: '', storageNote: '', generatedRetentionDays: 30, logRetentionDays: 30, lanEnabled: false, updateChannel: 'stable', updateNotesMode: 'before', updateButtonEnabled: true, autoCheckUpdates: false, updateCheckIntervalMinutes: 360, autoDownloadUpdates: false, autoRestartAfterUpdate: false });
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setLoadError('');
    api<{ settings: any; channels: any[]; storage: any; retention: any; network: any; runtime: any }>('/admin/settings', { signal: controller.signal })
      .then((r) => {
        if (controller.signal.aborted) return;
        setForm((f: any) => ({ ...f, ...r.settings, defaultChannelId: r.settings.defaultChannelId || 0 }));
        setChannels(r.channels || []); setStorage(r.storage); setRuntime(r.runtime || null); setRetention(r.retention); setNetwork(r.network);
      })
      .catch((e: any) => {
        if (controller.signal.aborted) return;
        setLoadError(e.message || '系统设置加载失败，请稍后重试');
        notify(e.message || '系统设置加载失败', 'error');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reloadKey]);
  const set = (p: any) => setForm((f: any) => ({ ...f, ...p }));
  async function save() {
    if (saveRef.current) return;
    saveRef.current = true;
    setSaving(true);
    try {
      const r = await put<{ retention: any; network: typeof network; networkChanging: boolean }>('/admin/settings', form);
      setRetention(r.retention); setNetwork(r.network);
      notify(r.networkChanging ? `设置已保存，正在${form.lanEnabled ? '启用局域网访问' : '切回本机访问'}。监听切换期间连接可能短暂中断。` : '系统设置已保存');
      if (!r.networkChanging) await refreshConfig();
    }
    catch (e: any) { notify(e.message, 'error'); } finally { saveRef.current = false; setSaving(false); }
  }
  async function refreshRuntime() {
    try {
      const r = await api<{ runtime: any; storage: any; network: any }>('/admin/settings');
      setRuntime(r.runtime || null); setStorage(r.storage || null); setNetwork(r.network || null);
    } catch (e: any) { notify(e.message, 'error'); }
  }
  async function openConfigDir() {
    try {
      const r = await post<{ ok: boolean; path: string }>('/admin/open-config-dir');
      notify(`已请求打开配置目录：${r.path}`);
    } catch (e: any) { notify(e.message, 'error'); }
  }
  async function checkUpdates() {
    if (checkRef.current) return;
    checkRef.current = true;
    setCheckingUpdate(true);
    try {
      const r = await post<any>('/admin/updates/check');
      setUpdateCheck(r); setShowUpdateNotes(true);
      notify(r.updateAvailable ? `发现新版本 ${r.latestVersion}` : (r.latestVersion ? `当前已是最新版本 ${r.latestVersion}` : (r.message || '暂无可用发行版')));
    } catch (e: any) { notify(e.message, 'error'); } finally { checkRef.current = false; setCheckingUpdate(false); }
  }
  async function downloadUpdate() {
    if (downloadRef.current) return;
    downloadRef.current = true;
    setDownloadingUpdate(true);
    try {
      const r = await post<any>('/admin/updates/download');
      notify(r.upToDate ? '当前已是最新版本' : `更新包已下载到 ${r.path}`);
      if (!r.upToDate) await refreshRuntime();
    } catch (e: any) { notify(e.message, 'error'); } finally { downloadRef.current = false; setDownloadingUpdate(false); }
  }
  if (loading) return <div className="page-loading inner"><Spinner size={22}/><span>加载系统设置…</span></div>;
  if (loadError) return <div className="admin-page"><div className="panel"><EmptyState icon={<Settings size={24}/>} title="系统设置暂时打不开" description={loadError} action={<button type="button" className="btn btn-primary" onClick={() => setReloadKey((key) => key + 1)}>重新加载</button>}/></div></div>;
  return (
    <div className="admin-page settings-page">
      <div className="settings-grid">
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>站点信息</h3><p>显示在登录页、导航栏与浏览器标题</p></div><Settings size={18}/></div>
          <div className="form-grid-2"><Field label="站点名称"><input className="input" value={form.siteName} onChange={(e) => set({ siteName: e.target.value })} maxLength={20}/></Field><Field label="副标题"><input className="input" value={form.siteTagline} onChange={(e) => set({ siteTagline: e.target.value })} maxLength={30}/></Field></div>
          <Field label="新成员默认算力" hint="新增成员时默认赠送的可用算力"><input className="input" type="number" min={0} value={form.defaultCredits} onChange={(e) => set({ defaultCredits: Number(e.target.value) || 0 })}/></Field>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>创作默认项</h3><p>新建短剧项目和新建片段时自动带入的参数</p></div><Clapperboard size={18}/></div>
          <div className="form-grid-2">
            <Field label="默认视频通道"><SelectMenu value={form.defaultChannelId} onChange={(v) => set({ defaultChannelId: Number(v) })} options={[{ value: 0, label: '不指定，取第一个启用渠道' }, ...channels.map((c) => ({ value: c.id, label: c.name, sublabel: c.enabled ? '已启用' : '已停用', tag: c.provider === 'seedance' ? 'Seedance' : c.provider }))]}/></Field>
            <Field label="默认视频模型 Key" hint="当前需求默认：happywan-standard-r2v"><input className="input mono-input" value={form.defaultVideoModel || ''} onChange={(e) => set({ defaultVideoModel: e.target.value })} placeholder="happywan-standard-r2v"/></Field>
            <Field label="默认分辨率"><SelectMenu value={form.defaultResolution} onChange={(v) => set({ defaultResolution: String(v) })} options={['480P', '720P', '1080P', '2K', '4K'].map((r) => ({ value: r, label: r }))}/></Field>
            <Field label="默认画幅"><SelectMenu value={form.defaultRatio} onChange={(v) => set({ defaultRatio: String(v) })} options={['9:16', '16:9', '1:1', '4:3', '3:4', '21:9'].map((r) => ({ value: r, label: r }))}/></Field>
            <Field label="默认视频时长（秒）"><input className="input" type="number" min={4} max={60} value={form.defaultDuration} onChange={(e) => set({ defaultDuration: Number(e.target.value) || 5 })}/></Field>
          </div>
          <div className="inline-switch-card"><div><strong>允许自主注册</strong><span>当前版本仅支持管理员在「用户管理」创建账号，此项作为预留开关保存</span></div><Switch checked={Boolean(form.allowRegistration)} onChange={(v) => set({ allowRegistration: v })}/></div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>网络与公网素材</h3><p>可选配置；不填时直接连接渠道、只使用 Base64 或渠道上传</p></div><Sparkles size={18}/></div>
          <div className="inline-switch-card" style={{ marginBottom: 12 }}><div><strong>允许局域网访问</strong><span>默认开启；保存后即时切换监听。关闭时仅允许本机访问；开启后其他设备仍须登录。</span></div><Switch checked={Boolean(form.lanEnabled)} onChange={(value) => value ? setNetworkConfirm(true) : set({ lanEnabled: false })}/></div>
          <div className="storage-info-list" style={{ marginBottom: 12 }}>
            <div><span>本机访问地址</span><code>{network?.localUrl || window.location.origin}</code></div>
            {form.lanEnabled && (network?.lanUrls.length ? network.lanUrls.map((url) => <div key={url}><span>局域网访问地址</span><code>{url}</code><button type="button" className="text-btn" onClick={() => { void copy(url, '局域网地址已复制'); }}>复制地址</button></div>) : <div><span>局域网地址</span><strong>未检测到活动 IPv4 网卡，请检查网络连接。</strong></div>)}
          </div>
          {form.lanEnabled && <div className="inline-tip"><AlertCircle size={14}/><span>请在同一局域网设备打开上方地址。系统防火墙需要允许该端口入站；不会自动修改防火墙或路由器端口映射。服务器容器请同时配置端口发布。</span></div>}
          <Field label="全局出站代理" hint="例如 http://127.0.0.1:7890；留空表示直连。单个渠道可在渠道配置中单独覆盖。"><input className="input mono-input" value={form.outboundProxy} onChange={(e) => set({ outboundProxy: e.target.value })} placeholder="http://127.0.0.1:7890"/></Field>
          <Field label="公网媒体地址 PUBLIC_BASE_URL" hint="仅 Ark 兼容渠道的参考视频需要；填写映射到本机 /media 的公网 HTTPS 地址"><input className="input mono-input" value={form.publicBaseUrl} onChange={(e) => set({ publicBaseUrl: e.target.value })} placeholder="https://your-tunnel.example.com"/></Field>
          <Field label="存储说明"><textarea className="input textarea" rows={2} value={form.storageNote || ''} onChange={(e) => set({ storageNote: e.target.value })}/></Field>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>本机存储</h3><p>数据库、素材与成片坚持本地保存</p></div><Layers3 size={18}/></div>
          <div className="storage-info-list">
            <div><span>数据库文件</span><code>{storage?.dbFile || '—'}</code></div>
            <div><span>数据目录</span><code>{storage?.dataDir || '—'}</code></div>
            <div><span>媒体存储目录</span><code>{storage?.storageDir || '—'}</code></div>
            <div><span>已保存成片 / 图片</span><strong>{storage?.outputsCount || 0} 个视频 · {storage?.imageOutputsCount || 0} 张图片 · {storage?.assetsCount || 0} 个素材</strong></div>
          </div>
          <div className="inline-tip"><ShieldCheck size={14}/><span>API Key 使用 AES-256-GCM 加密后存入本机 SQLite，不会通过接口返回明文；请备份 data 与 storage 目录。</span></div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>保存期限与自动清理</h3><p>生成产物与日志分别设置，默认各保存 30 天</p></div><Trash2 size={18}/></div>
          <div className="form-grid-2">
            <Field label="生成产物保存期限" hint="从任务完成时间计算，覆盖生成的视频、图片、缩略图和技能输出文本。"><SelectMenu value={form.generatedRetentionDays} onChange={(v) => set({ generatedRetentionDays: Number(v) })} options={retentionOptions}/></Field>
            <Field label="日志保存期限" hint="覆盖操作日志，以及已结束的视频、图片和技能任务中的到期日志条目。"><SelectMenu value={form.logRetentionDays} onChange={(v) => set({ logRetentionDays: Number(v) })} options={retentionOptions}/></Field>
          </div>
          <div className="inline-tip"><AlertCircle size={14}/><span>每天分批清理一次，到期文件与技能输出会被实际删除。首次启用或缩短期限后有 24 小时宽限，设置也适用于已有产物，请提前下载所需文件。运行中的任务不会被清理。</span></div>
          <div className="inline-tip"><ShieldCheck size={14}/><span>永久保留项目源剧本、上传素材、渠道、账号及任务基本记录。任务仍显示原完成状态，并标注产物过期；费用、实扣算力、退款状态和渠道任务 ID 保留，Agent 请求幂等审计不参与清理。操作日志中的费用文字随日志期限清理。</span></div>
          <div className="storage-info-list">
            <div><span>自动清理</span><strong>{retention?.autoCleanupEnabled === false ? '已通过环境变量关闭' : '每天一次 · 每类最多 100 条'}</strong></div>
            <div><span>产物宽限截止</span><strong>{retention?.outputsNotBefore ? formatDateTime(retention.outputsNotBefore) : '首次启动清理服务后计时'}</strong></div>
            <div><span>日志宽限截止</span><strong>{retention?.logsNotBefore ? formatDateTime(retention.logsNotBefore) : '首次启动清理服务后计时'}</strong></div>
            <div><span>最近清理检查</span><strong>{retention?.lastRunAt ? formatDateTime(retention.lastRunAt) : '尚未执行'}</strong></div>
          </div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>配置目录与内存占用</h3><p>当前 Go 后端进程的资源状态与本地配置位置</p></div><MemoryStick size={18}/></div>
          <div className="storage-info-list">
            <div><span>配置目录</span><code>{storage?.configDir || storage?.dataDir || '—'}</code><button type="button" className="text-btn" onClick={openConfigDir}><FolderOpen size={13}/>打开目录</button></div>
            <div><span>内存占用</span><strong>{runtime?.memory?.memoryUsageMB !== undefined ? `${runtime.memory.memoryUsageMB} MB` : '—'}</strong><button type="button" className="text-btn" onClick={refreshRuntime}><RefreshCw size={13}/>刷新</button></div>
            <div><span>堆内存 / 协程</span><strong>{runtime?.memory?.memoryHeapMB !== undefined ? `${runtime.memory.memoryHeapMB} MB · ${runtime.memory.goroutines} goroutines` : '—'}</strong></div>
            <div><span>运行信息</span><strong>{runtime ? `Go ${runtime.memory.goVersion} · ${runtime.memory.os}/${runtime.memory.arch} · PID ${runtime.memory.pid}` : '—'}</strong></div>
          </div>
          <div className="inline-tip"><HardDrive size={14}/><span>配置目录保存 SQLite 数据库、主密钥与更新暂存包；内存占用为 Go 运行时统计，刷新即可重新采样。点击「打开目录」会调用本机文件管理器。</span></div>
        </section>
        <section className="admin-panel">
          <div className="admin-panel-head"><div><h3>版本与更新</h3><p>当前 Go 版 {form.currentVersion || updateCheck?.currentVersion || '1.0.2'} · 更新包只下载到配置目录 updates 暂存</p></div><Download size={18}/></div>
          <div className="storage-info-list" style={{ marginBottom: 12 }}>
            <div><span>当前版本</span><strong>{updateCheck?.currentVersion || form.currentVersion || '1.0.2'}</strong></div>
            <div><span>最新可用版本</span><strong>{updateCheck ? (updateCheck.latestVersion || '暂无可用发行版') : '尚未检查'}</strong>{updateCheck && <button type="button" className="text-btn" onClick={() => setShowUpdateNotes((v) => !v)}><Eye size={13}/>更新内容</button>}</div>
            {updateCheck?.tag && <div><span>发行标签</span><code>{updateCheck.tag}</code><button type="button" className="text-btn" onClick={() => { void checkUpdates(); }} disabled={checkingUpdate}><RefreshCw size={13} className={checkingUpdate ? 'spin' : ''}/>重新检查</button></div>}
          </div>
          {updateCheck?.notes && showUpdateNotes && <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 150, overflow: 'auto', background: 'var(--surface-soft, #f6f8fc)', borderRadius: 10, padding: '10px 12px', fontSize: 12, marginBottom: 12 }}>{updateCheck.notes}</pre>}
          {updateCheck?.updateAvailable && <div className="inline-tip" style={{ marginBottom: 12 }}><Download size={14}/><span>发现新版本 {updateCheck.latestVersion}；下载资产 {updateCheck.assetName || '（无匹配资产）'} 并校验 SHA-256 后保存到暂存目录。不会自动替换正在运行的程序。</span><button type="button" className="btn btn-primary btn-sm" onClick={() => { void downloadUpdate(); }} disabled={downloadingUpdate || !updateCheck.assetName}>{downloadingUpdate ? <Spinner size={13}/> : <Download size={13}/>}下载更新</button></div>}
          <div className="form-grid-2">
            <Field label="更新渠道" hint="稳定版只匹配正式 go-v* 发行；尝鲜版也接受预发布标记"><SelectMenu value={form.updateChannel} onChange={(v) => set({ updateChannel: String(v) })} options={[{ value: 'stable', label: '稳定版' }, { value: 'beta', label: '尝鲜版（含预发布）' }]}/></Field>
            <Field label="何时显示更新内容"><SelectMenu value={form.updateNotesMode} onChange={(v) => set({ updateNotesMode: String(v) })} options={[{ value: 'before', label: '更新前显示' }, { value: 'always', label: '总是显示' }, { value: 'never', label: '不显示' }]}/></Field>
          </div>
          <Field label="版本更新代理（可选）" hint="检查更新与下载更新包时使用，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:7890；留空则沿用「全局出站代理」，都为空时直连。保存后生效。">
            <input className="input mono-input" value={form.updateProxy || ''} onChange={(e) => set({ updateProxy: e.target.value })} placeholder="http://127.0.0.1:7890" disabled={saving}/>
          </Field>
          <div className="inline-switch-card"><div><strong>更新按钮</strong><span>开启后允许在后台手动检查更新；关闭只隐藏检查入口</span></div><Switch checked={Boolean(form.updateButtonEnabled)} onChange={(v) => set({ updateButtonEnabled: v })}/></div>
          <div className="inline-switch-card"><div><strong>自动检查更新</strong><span>按下方间隔查询 GitHub Releases</span></div><Switch checked={Boolean(form.autoCheckUpdates)} onChange={(v) => set({ autoCheckUpdates: v })}/></div>
          <div className="form-field"><span className="form-label">检查更新间隔</span><div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{[{ value: 30, label: '30 分钟' }, { value: 60, label: '1 小时' }, { value: 360, label: '6 小时' }, { value: 1440, label: '24 小时' }].map((it) => <button key={it.value} type="button" className={`btn btn-sm ${Number(form.updateCheckIntervalMinutes) === it.value ? 'btn-primary' : 'btn-soft'}`} onClick={() => set({ updateCheckIntervalMinutes: it.value })}>{it.label}</button>)}</div></div>
          <div className="inline-switch-card"><div><strong>自动下载更新</strong><span>仅下载并校验到 updates 暂存目录，不自动替换二进制</span></div><Switch checked={Boolean(form.autoDownloadUpdates)} onChange={(v) => set({ autoDownloadUpdates: v })}/></div>
          <div className="inline-switch-card"><div><strong>自动重启更新</strong><span>当前版本只保存偏好；替换运行中的程序前需要手动确认</span></div><Switch checked={Boolean(form.autoRestartAfterUpdate)} onChange={(v) => set({ autoRestartAfterUpdate: v })}/></div>
          <div className="form-field" style={{ marginTop: 8 }}><button type="button" className="btn btn-secondary" onClick={() => { void checkUpdates(); }} disabled={checkingUpdate || form.updateButtonEnabled === false}>{checkingUpdate ? <Spinner size={14}/> : <RefreshCw size={14}/>}立即检查更新</button><span className="form-hint" style={{ marginLeft: 10 }}>当前版本号 {form.currentVersion || '1.0.2'}</span></div>
        </section>
      </div>
      <div className="settings-save-bar"><span><CheckCircle2 size={15}/>保存后生效，清理按每日计划和宽限时间执行</span><button type="button" className="btn btn-primary btn-lg" onClick={() => { void save(); }} disabled={saving}>{saving ? <Spinner size={16}/> : <Save size={16}/>}保存系统设置</button></div>
      <ConfirmDialog open={networkConfirm} title="允许局域网访问" description="开启并保存后，会监听所有 IPv4 网卡。同一局域网中的设备可以打开登录页和媒体地址，创作与后台操作仍须账号权限。系统不会自动开放路由器或防火墙。" confirmText="启用开关" onClose={() => setNetworkConfirm(false)} onConfirm={() => { set({ lanEnabled: true }); setNetworkConfirm(false); }}/>
    </div>
  );
}
