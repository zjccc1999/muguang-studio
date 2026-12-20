import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowRight, Eye, EyeOff, LockKeyhole, Mail, Play, WandSparkles } from 'lucide-react';
import { useApp } from '../context';
import { Brand } from '../components/Shells';
import { Spinner } from '../components/ui';
import { ApiError } from '../api';

export default function LoginPage() {
  const { login, notify, config } = useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState('');

  async function doLogin(accountEmail = email, accountPassword = password, key = 'form') {
    if (!accountEmail.trim() || !accountPassword) { setError('请输入邮箱和密码'); return; }
    setError('');
    setLoading(key);
    try {
      const user = await login(accountEmail.trim(), accountPassword);
      notify(`欢迎回来，${user.name}`, 'success');
      const from = (location.state as any)?.from;
      navigate(from && from !== '/login' ? from : '/', { replace: true });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '登录失败，请稍后重试');
    } finally {
      setLoading(null);
    }
  }

  return (
    <div className="login-page">
      <section className="login-hero">
        <div className="login-hero-bg"><img src="/artwork/scene-harbor.svg" alt=""/></div>
        <div className="login-hero-shade"/>
        <div className="login-hero-inner">
          <div className="login-hero-top">
            <Brand light/>
            <span className="local-badge"><span className="live-dot"/>LOCAL EDITION · 数据仅存本机</span>
          </div>
          <div className="login-hero-copy">
            <div className="hero-kicker"><span/>SHORT DRAMA · AI VIDEO WORKBENCH</div>
            <h1>把一句灵感，<br/>拍成一集<span>短剧。</span></h1>
            <p>从分集、片段、角色参考到多模型视频生成，<br className="desktop-only"/>在一个安静的工作台里，把每束光落到该落的地方。</p>
          </div>
          <div className="login-collage" aria-hidden="true">
            <div className="collage-card c1"><img src="/artwork/scene-studio.svg" alt=""/><span>E01-F002 · 照相馆重逢</span></div>
            <div className="collage-card c2"><img src="/artwork/scene-harbor.svg" alt=""/><span>E01-F001 · 雨夜入港</span></div>
            <div className="collage-card c3"><img src="/artwork/scene-shop.svg" alt=""/><span>E01-F001 · 风铃响了</span></div>
            <div className="collage-play"><Play size={18} fill="currentColor"/></div>
          </div>
          <div className="login-hero-foot">
            <div><strong>02</strong><span>真实 API 协议<br/>Seedance / Ark / OpenAI</span></div>
            <i/>
            <div><strong>04+</strong><span>分辨率档位<br/>480P – 4K</span></div>
            <i/>
            <div><strong>∞</strong><span>短剧分集 × 片段<br/>一路沉淀到成片</span></div>
          </div>
        </div>
      </section>
      <section className="login-panel">
        <div className="login-box">
          <div className="login-panel-brand"><Brand/></div>
          <div className="login-title">
            <span className="eyebrow">WELCOME BACK</span>
            <h2>登录创作工作台</h2>
            <p>进入 {config?.siteName || '幕光 AI'}，继续你的下一集。</p>
          </div>
          <form onSubmit={(e) => { e.preventDefault(); doLogin(); }} className="login-form">
            <label className="form-field">
              <span className="form-label">邮箱</span>
              <span className="input-with-icon"><Mail size={17}/><input className="input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@muguang.local"/></span>
            </label>
            <label className="form-field">
              <span className="form-label">密码</span>
              <span className="input-with-icon"><LockKeyhole size={17}/><input className="input" type={showPw ? 'text' : 'password'} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="输入登录密码"/><button type="button" className="input-tail-btn" onClick={() => setShowPw((v) => !v)} aria-label={showPw ? '隐藏密码' : '显示密码'}>{showPw ? <EyeOff size={16}/> : <Eye size={16}/>}</button></span>
            </label>
            {error && <div className="form-error" role="alert">{error}</div>}
            <button type="submit" className="btn btn-primary btn-lg login-submit" disabled={loading !== null}>
              {loading === 'form' ? <Spinner size={17}/> : <WandSparkles size={17}/>}进入工作台<ArrowRight size={17}/>
            </button>
          </form>
          <p className="login-footnote"><LockKeyhole size={13}/>首次启动默认管理员为 <code>admin@zjccc</code>，密码为 <code>zjccc</code>。自定义配置以本机 <code>data/initial-admin.txt</code> 为准。</p>
          <p className="login-footnote"><LockKeyhole size={13}/>账号和密钥只保存在这台机器上，不会上传到第三方。</p>
        </div>
      </section>
    </div>
  );
}
