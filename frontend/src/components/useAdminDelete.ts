import { useCallback, useEffect, useRef, useState } from 'react';
import { del } from '../api';
import { useApp } from '../context';

interface AdminDeleteOptions<T> {
  path: (item: T) => string;
  successMessage: (item: T) => string;
  onDeleted?: (item: T) => void | Promise<void>;
}

// Single place for the "only admins may delete" UI contract:
// non-admins can never open a confirm dialog, the handler re-checks the role,
// double submits are blocked synchronously, and 403 messages surface cleanly.
export function useAdminDelete<T>(options: AdminDeleteOptions<T>) {
  const { user, notify } = useApp();
  const isAdmin = user?.role === 'admin';
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [target, setTarget] = useState<T | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const requestDelete = useCallback((item: T) => {
    if (user?.role !== 'admin') { notify('只有管理员可以删除内容', 'error'); return; }
    if (!busyRef.current) setTarget(item);
  }, [user?.role, notify]);

  const cancelDelete = useCallback(() => {
    if (!busyRef.current) setTarget(null);
  }, []);

  const confirmDelete = useCallback(async () => {
    const item = target;
    if (!item || busyRef.current) return;
    if (user?.role !== 'admin') {
      setTarget(null);
      notify('只有管理员可以删除内容', 'error');
      return;
    }
    const { path, successMessage, onDeleted } = optionsRef.current;
    busyRef.current = true;
    setBusy(true);
    let deleted = false;
    try {
      await del(path(item));
      deleted = true;
      notify(successMessage(item));
      setTarget(null);
    } catch (error: any) {
      notify(error?.message || '删除失败，请稍后重试', 'error');
      if (error?.status === 403 || error?.status === 404) setTarget(null);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
    if (!deleted) return;
    try {
      await onDeleted?.(item);
    } catch (error: any) {
      notify(error?.message || '列表刷新失败，请手动刷新', 'error');
    }
  }, [target, user?.role, notify]);

  // Role can change after a refreshUser() (e.g. another tab demotes the admin).
  const wasAdmin = useRef(isAdmin);
  useEffect(() => {
    if (wasAdmin.current && !isAdmin) setTarget(null);
    wasAdmin.current = isAdmin;
  }, [isAdmin]);

  return { isAdmin, target, busy, requestDelete, cancelDelete, confirmDelete };
}
