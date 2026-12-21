import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';
import { api, ApiError, post } from './api';
import type { AppConfig, User } from './types';
import { copyText } from './utils';

interface ToastItem {
  id: number;
  message: string;
  type: 'success' | 'error' | 'info';
}

interface AppContextValue {
  user: User | null;
  config: AppConfig | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<User>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<User | null>;
  refreshConfig: () => Promise<void>;
  setUser: (user: User | null) => void;
  notify: (message: string, type?: 'success' | 'error' | 'info') => void;
  copy: (text: string, successMessage?: string, emptyMessage?: string) => Promise<boolean>;
}

const defaultConfig: AppConfig = {
  siteName: '幕光 AI', siteTagline: '短剧视频工坊', defaultChannelId: null,
  defaultVideoModel: 'happywan-standard-r2v',
  defaultResolution: '1080P', defaultRatio: '9:16', defaultDuration: 5, allowRegistration: false
};

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastId = useRef(1);
  const toastTimers = useRef(new Map<number, number>());

  const dismissToast = useCallback((id: number) => {
    window.clearTimeout(toastTimers.current.get(id));
    toastTimers.current.delete(id);
    setToasts((list) => list.filter((toast) => toast.id !== id));
  }, []);

  const notify = useCallback((message: string, type: 'success' | 'error' | 'info' = 'success') => {
    const id = toastId.current++;
    setToasts((list) => [...list.slice(-3), { id, message, type }]);
    toastTimers.current.set(id, window.setTimeout(() => dismissToast(id), type === 'error' ? 5200 : 3400));
  }, [dismissToast]);

  useEffect(() => () => {
    for (const timer of toastTimers.current.values()) window.clearTimeout(timer);
    toastTimers.current.clear();
  }, []);

  const refreshConfig = useCallback(async () => {
    try {
      const path = user ? '/config' : '/public/config';
      const data = await api<AppConfig>(path);
      setConfig({ ...defaultConfig, ...data });
    } catch {
      setConfig((c) => c || defaultConfig);
    }
  }, [user]);

  const copy = useCallback(async (text: string, successMessage = '已复制到剪贴板', emptyMessage = '没有可复制的内容') => {
    if (!text) { notify(emptyMessage, 'error'); return false; }
    try {
      await copyText(text);
      notify(successMessage);
      return true;
    } catch {
      notify('复制失败，请手动选择内容复制', 'error');
      return false;
    }
  }, [notify]);

  useEffect(() => {
    const onExpired = () => setUser(null);
    window.addEventListener('muguang:auth-expired', onExpired);
    return () => window.removeEventListener('muguang:auth-expired', onExpired);
  }, []);

  const refreshUser = useCallback(async () => {
    try {
      const data = await api<{ user: User }>('/auth/me');
      setUser(data.user);
      return data.user;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setUser(null);
      return null;
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      let sessionUser: User | null = null;
      try {
        const me = await api<{ user: User }>('/auth/me', { signal: controller.signal });
        sessionUser = me.user;
      } catch {}
      if (controller.signal.aborted) return;
      setUser(sessionUser);
      try {
        const cfg = await api<AppConfig>(sessionUser ? '/config' : '/public/config', { signal: controller.signal });
        if (!controller.signal.aborted) setConfig({ ...defaultConfig, ...cfg });
      } catch {
        if (!controller.signal.aborted) setConfig(defaultConfig);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (config?.siteName) document.title = `${config.siteName} · ${config.siteTagline || '短剧视频工坊'}`;
  }, [config?.siteName, config?.siteTagline]);

  const login = useCallback(async (email: string, password: string) => {
    const data = await post<{ user: User }>('/auth/login', { email, password });
    setUser(data.user);
    try {
      const cfg = await api<AppConfig>('/config');
      setConfig({ ...defaultConfig, ...cfg });
    } catch {}
    return data.user;
  }, []);

  const logout = useCallback(async () => {
    try { await post('/auth/logout'); } catch {}
    setUser(null);
    try {
      const cfg = await api<AppConfig>('/public/config');
      setConfig({ ...defaultConfig, ...cfg });
    } catch {}
  }, []);

  const value = useMemo<AppContextValue>(() => ({
    user, config, loading, login, logout, refreshUser, refreshConfig, setUser, notify, copy
  }), [user, config, loading, login, logout, refreshUser, refreshConfig, notify, copy]);

  return (
    <AppContext.Provider value={value}>
      {children}
      <div className="toast-viewport" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.type}`}>
            {t.type === 'success' ? <CheckCircle2 size={18}/> : t.type === 'error' ? <AlertCircle size={18}/> : <Info size={18}/>}
            <span>{t.message}</span>
            <button type="button" onClick={() => dismissToast(t.id)} aria-label="关闭提示"><X size={14}/></button>
          </div>
        ))}
      </div>
    </AppContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
