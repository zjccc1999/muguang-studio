// language: TypeScript, file: frontend/src/videoPricing.ts
// Resolution-aware video price estimation. Mirrors the backend mediaVideoUnitPrice /
// mediaVideoPriceWithVideoRef logic so the studio footer, the canvas composer and the charge agree.
import type { VideoModel } from './types';

type PricedVideoModel = Pick<VideoModel, 'pricePerSecond'> &
  Pick<
    Partial<VideoModel>,
    | 'pricePerSecondByResolution'
    | 'billingUnit'
    | 'pricePerVideo'
    | 'pricePerVideoByResolution'
    | 'pricePerSecondWithVideoRef'
    | 'pricePerSecondByResolutionWithVideoRef'
  >;

/** True when the model charges one flat CNY price per generated video (按条) instead of per second. */
export function videoBilledPerVideo(model: PricedVideoModel | null | undefined): boolean {
  const unit = String(model?.billingUnit || '').trim().toLowerCase();
  return unit === 'video' || unit === 'generation';
}

function finiteRate(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(value, 1000000);
}

function lookupResolution(table: Record<string, number> | undefined, resolution?: string | null): number | null {
  const key = String(resolution || '').trim().toUpperCase();
  if (!table || !key) return null;
  for (const [k, v] of Object.entries(table)) {
    if (k.trim().toUpperCase() === key && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      return Math.min(v, 1000000);
    }
  }
  return null;
}

/**
 * True when the model publishes a separate per-second tier for generations that include a
 * reference video (Seedance 2.5 按秒折扣版 prices 480P–4K higher once a video reference is attached).
 * A missing or invalid flat reference rate keeps the tier disabled, matching the backend.
 */
export function videoRefTierConfigured(model: PricedVideoModel | null | undefined): boolean {
  return finiteRate(model?.pricePerSecondWithVideoRef) !== null;
}

/**
 * CNY per second for a model at the given resolution. Per-resolution entries win; otherwise the
 * flat rate. With hasVideoRef the reference-video table/flat rate is used when configured.
 */
export function videoRateFor(
  model: PricedVideoModel | null | undefined,
  resolution?: string | null,
  hasVideoRef = false,
): number {
  if (!model) return 0;
  const useRef = hasVideoRef && videoRefTierConfigured(model);
  const table = useRef ? model.pricePerSecondByResolutionWithVideoRef : model.pricePerSecondByResolution;
  const hit = lookupResolution(table, resolution);
  if (hit !== null) return hit;
  return finiteRate(useRef ? model.pricePerSecondWithVideoRef : model.pricePerSecond) ?? 0;
}

/** CNY for one generated video of a per-video model. Per-resolution entries win; otherwise pricePerVideo. */
export function videoFlatPriceFor(model: PricedVideoModel | null | undefined, resolution?: string | null): number {
  if (!model) return 0;
  const hit = lookupResolution(model.pricePerVideoByResolution, resolution);
  if (hit !== null) return hit;
  return finiteRate(model.pricePerVideo) ?? 0;
}

/** Estimated cost in CNY, rounded to cents like the backend. Per-video (按条) models ignore hasVideoRef. */
export function videoCostFor(
  model: PricedVideoModel | null | undefined,
  duration: number,
  resolution?: string | null,
  hasVideoRef = false,
): number {
  if (!model) return 0;
  if (videoBilledPerVideo(model)) {
    // 按条计费：上游 4–30 秒同价，时长不参与计算。
    return Math.round(videoFlatPriceFor(model, resolution) * 100) / 100;
  }
  const secs = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const raw = videoRateFor(model, resolution, hasVideoRef) * secs;
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.round(Math.min(raw, 1000000) * 100) / 100;
}

/** Estimated credits (1 元 = 100 算力). The cost is already whole cents, so round like the backend. */
export function videoCreditsFor(
  model: PricedVideoModel | null | undefined,
  duration: number,
  resolution?: string | null,
  hasVideoRef = false,
): number {
  return Math.round(videoCostFor(model, duration, resolution, hasVideoRef) * 100);
}
