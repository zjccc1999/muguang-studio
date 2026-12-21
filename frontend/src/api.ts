export class ApiError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers = new Headers(options.headers);
  if (!isForm && options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { credentials: 'include', ...options, headers });
  } catch (error) {
    if (options.signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    throw new ApiError('无法连接本地服务，请确认后端已启动', 0);
  }
  let text = '';
  try {
    text = await res.text();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError('读取响应失败，请稍后重试', res.status);
  }
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('muguang:auth-expired'));
    }
    let message = typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : '';
    if (!message && res.status === 401) message = '登录状态已失效，请重新登录';
    if (!message && res.status === 403) message = '只有管理员可以执行此操作';
    throw new ApiError(message || `请求失败（${res.status}）`, res.status);
  }
  return data as T;
}

export const post = <T = any>(path: string, body?: any) =>
  api<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export const patch = <T = any>(path: string, body: any) =>
  api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });

export const put = <T = any>(path: string, body: any) =>
  api<T>(path, { method: 'PUT', body: JSON.stringify(body) });

export const del = <T = any>(path: string) => api<T>(path, { method: 'DELETE' });
