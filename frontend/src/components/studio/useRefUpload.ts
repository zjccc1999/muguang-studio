// language: TypeScript, file: frontend/src/components/studio/useRefUpload.ts
// Shared "upload local files into the asset library, then attach them as references"
// flow for the video and image studios.
//
// Two bugs this exists to make impossible:
//  1. Reading the reference list from a captured `form` closure. Files upload
//     sequentially, so file #2 saw the list from before file #1 was attached and
//     the earlier file vanished. `readRefs` is always called at completion time.
//  2. Attaching to a shot the user already navigated away from. The shot identity
//     captured at pick time is compared at commit time.
import { useCallback, useRef, useState } from 'react';
import { api } from '../../api';
import type { Asset, AssetRef } from '../../types';
import { assetToRef } from './refMedia';

export interface UploadTarget {
  /** Assets are always filed under this project; omitted = the general folder. */
  projectId?: number | null;
  category?: string;
}

export interface UseRefUploadOptions {
  /** Current references, read at attach time rather than at pick time. */
  readRefs: () => AssetRef[];
  /** Merges new refs; returns how many landed and how many overflowed the cap. */
  attach: (refs: AssetRef[]) => { added: number; overflow: number };
  notify: (message: string, type?: 'success' | 'error' | 'info') => void;
  /** Identity that must still match when uploads finish, e.g. the active shot id. */
  isStillCurrent?: () => boolean;
  /** Message shown when the identity changed mid-upload; uploads are kept in the library. */
  staleMessage?: (uploaded: number) => string;
  /** Hard cap on files taken from one picker dialog. */
  maxPerPick?: number;
}

export interface UseRefUploadResult {
  uploading: boolean;
  /** Opens the file picker for `accept`; resolves after the user chooses or cancels. */
  upload: (files: FileList | null, target: UploadTarget) => Promise<void>;
  /** Uploads a single already-fetched image (used by "continue editing this image"). */
  uploadBlob: (blob: Blob, name: string, target: UploadTarget) => Promise<AssetRef | null>;
}

export function useRefUpload(options: UseRefUploadOptions): UseRefUploadResult {
  const { readRefs, attach, notify, isStillCurrent, staleMessage, maxPerPick = 8 } = options;
  const busyRef = useRef(false);
  const [uploading, setUploading] = useState(false);
  // Latest callbacks without re-creating `upload` on every render of the page.
  const latest = useRef({ readRefs, attach, isStillCurrent, staleMessage });
  latest.current = { readRefs, attach, isStillCurrent, staleMessage };

  const uploadBlob = useCallback(async (blob: Blob, name: string, target: UploadTarget): Promise<AssetRef | null> => {
    const fd = new FormData();
    fd.append('file', new File([blob], name, { type: blob.type || 'application/octet-stream' }));
    if (target.projectId) fd.append('projectId', String(target.projectId));
    fd.append('category', target.category || 'other');
    fd.append('name', name.replace(/\.[^.]+$/, '').slice(0, 60));
    try {
      const res = await api<{ asset: Asset }>('/assets', { method: 'POST', body: fd });
      return assetToRef(res.asset);
    } catch (error) {
      notify(`「${name}」上传失败：${(error as Error).message}`, 'error');
      return null;
    }
  }, [notify]);

  const upload = useCallback(async (files: FileList | null, target: UploadTarget) => {
    if (!files || !files.length || busyRef.current) return;
    const queue = Array.from(files).slice(0, maxPerPick);
    if (files.length > queue.length) notify(`一次最多上传 ${queue.length} 个文件，超出的已忽略`, 'info');
    busyRef.current = true;
    setUploading(true);
    const uploaded: AssetRef[] = [];
    try {
      for (const file of queue) {
        const ref = await uploadBlob(file, file.name, target);
        if (ref) uploaded.push(ref);
      }
      if (!uploaded.length) return;
      const { isStillCurrent: current, staleMessage: stale } = latest.current;
      if (current && !current()) {
        notify(stale ? stale(uploaded.length) : `已上传 ${uploaded.length} 个素材到资产库，但当前编辑对象已切换，未自动加入`, 'info');
        return;
      }
      const { added, overflow } = latest.current.attach(uploaded);
      if (added) notify(`已添加 ${added} 个参考素材`);
      if (overflow) notify(`已达参考素材上限，已忽略超出的 ${overflow} 项`, 'info');
    } finally {
      busyRef.current = false;
      setUploading(false);
    }
  }, [maxPerPick, notify, uploadBlob]);

  return { uploading, upload, uploadBlob };
}
