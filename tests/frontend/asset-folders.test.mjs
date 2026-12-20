import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indexAssetsByProject } from '../../src/components/assetFolders.ts';

test('asset grouping preserves order, general assets, counts, and four-image mosaics', () => {
  const assets = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, projectId: i > 8 ? null : 7, type: i === 8 ? 'video' : 'image' }));
  assets.push({ id: 13, projectId: 7, type: 'audio' }, { id: 14, projectId: 99, type: 'audio' });
  const original = structuredClone(assets);
  const grouped = indexAssetsByProject(assets);
  assert.deepEqual(grouped.get(7).assets.map((asset) => asset.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 13]);
  assert.deepEqual(grouped.get(7).images.map((asset) => asset.id), [1, 2, 3, 4]);
  assert.deepEqual(grouped.get(7).counts, { image: 8, video: 1, audio: 1 });
  assert.equal(grouped.get(0).assets.length, 3);
  assert.equal(grouped.get(99).counts.audio, 1);
  assert.deepEqual(assets, original);
});

test('asset grouping reads each project association once for large collections', () => {
  let reads = 0;
  const assets = Array.from({ length: 20000 }, (_, id) => ({ id, get projectId() { reads++; return id % 1000; }, type: ['image', 'video', 'audio'][id % 3] }));
  const grouped = indexAssetsByProject(assets);
  assert.equal(reads, assets.length);
  assert.equal(grouped.size, 1000);
  assert.equal([...grouped.values()].reduce((sum, folder) => sum + folder.assets.length, 0), 20000);
});
