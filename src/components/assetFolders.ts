import type { Asset } from '../types';

export interface AssetFolderBucket {
  assets: Asset[];
  images: Asset[];
  counts: Record<string, number>;
}

export function emptyAssetFolder(): AssetFolderBucket {
  return { assets: [], images: [], counts: { image: 0, video: 0, audio: 0 } };
}

export function indexAssetsByProject(assets: Asset[]): Map<number, AssetFolderBucket> {
  const folders = new Map<number, AssetFolderBucket>();
  for (const asset of assets) {
    const key = asset.projectId || 0;
    let folder = folders.get(key);
    if (!folder) { folder = emptyAssetFolder(); folders.set(key, folder); }
    folder.assets.push(asset);
    folder.counts[asset.type] = (folder.counts[asset.type] || 0) + 1;
    if (asset.type === 'image' && folder.images.length < 4) folder.images.push(asset);
  }
  return folders;
}
