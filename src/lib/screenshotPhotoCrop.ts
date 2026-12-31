export interface ExtractedPhotoRegion {
  box_2d: [number, number, number, number]; // [ymin, xmin, ymax, xmax] normalized 0..1000
  label?: string;
  /** Optional index into the vertical slices sent to the AI for tall full-page captures. */
  sliceIndex?: number;
}

export interface VerticalSliceRect {
  index: number;
  sy: number;
  sh: number;
  label: string;
}

export interface PreparedListingScreenshot {
  dataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
  isTall: boolean;
  /** When tall, overlapping vertical slices sent so text and photos stay crisp. */
  slices: Array<{ index: number; label: string; sy: number; sh: number; dataUrl: string }>;
}

export interface CroppedListingPhoto {
  id: string;
  name: string;
  dataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface ExtractedScreenshotPayload {
  sourcePortal?: string;
  sourceRef?: string;
  title?: string;
  operation?: string;
  type?: string;
  price?: string;
  communityFee?: string;
  deposit?: string;
  availableFrom?: string;
  city?: string;
  province?: string;
  neighborhood?: string;
  postalCode?: string;
  street?: string;
  streetNumber?: string;
  floor?: string;
  areaSqm?: string;
  usableAreaSqm?: string;
  rooms?: string;
  bathrooms?: string;
  yearBuilt?: string;
  orientation?: string;
  heating?: string;
  condition?: string;
  energyRating?: string;
  energyConsumption?: string;
  emissionsRating?: string;
  hasElevator?: boolean | null;
  isFurnished?: boolean | null;
  hasTerrace?: boolean | null;
  hasBalcony?: boolean | null;
  hasGarage?: boolean | null;
  hasStorage?: boolean | null;
  hasAirConditioning?: boolean | null;
  hasWardrobes?: boolean | null;
  hasPool?: boolean | null;
  hasGarden?: boolean | null;
  isExterior?: boolean | null;
  isEquippedKitchen?: boolean | null;
  hasSecurityDoor?: boolean | null;
  hasConcierge?: boolean | null;
  isAccessible?: boolean | null;
  petsAllowed?: boolean | null;
  featuresList?: string[];
  advertiserName?: string;
  phoneFull?: string;
  ownerEmail?: string;
  description?: string;
  isParticular?: boolean | null;
  summary?: string;
  photoRegions?: ExtractedPhotoRegion[];
}

export function isTallListingScreenshot(width: number, height: number): boolean {
  if (width <= 0 || height <= 0) return false;
  return height / width > 2.2 && height > 2400;
}

/**
 * Pure helper: splits a tall full-page screenshot (e.g. 1366x12748 Idealista capture)
 * into overlapping vertical slices so text and individual photos stay sharp.
 */
export function computeVerticalSlices(
  width: number,
  height: number,
  options?: { maxSlices?: number; targetRatio?: number; overlapRatio?: number }
): VerticalSliceRect[] {
  if (!isTallListingScreenshot(width, height)) {
    return [{ index: 0, sy: 0, sh: height, label: 'completa' }];
  }
  const maxSlices = Math.max(2, options?.maxSlices ?? 8);
  const targetSliceH = Math.max(1200, Math.round(width * (options?.targetRatio ?? 1.75)));
  const overlapPx = Math.round(targetSliceH * (options?.overlapRatio ?? 0.1));

  // If natural slice count fits within maxSlices, walk cleanly top-to-bottom.
  const step = Math.max(400, targetSliceH - overlapPx);
  const estimated = Math.ceil(Math.max(1, height - overlapPx) / step);

  if (estimated <= maxSlices) {
    const slices: VerticalSliceRect[] = [];
    let sy = 0;
    let idx = 0;
    while (sy < height && idx < maxSlices) {
      const sh = Math.min(targetSliceH, height - sy);
      slices.push({
        index: idx,
        sy,
        sh,
        label: idx === 0 ? 'cabecera' : sy + sh >= height ? 'pie' : `tramo-${idx + 1}`,
      });
      if (sy + sh >= height) break;
      sy += step;
      idx += 1;
    }
    return slices;
  }

  // Extremely tall capture: distribute maxSlices evenly across full height with overlap.
  const evenSpan = Math.ceil(height / maxSlices);
  const evenH = Math.min(height, Math.round(evenSpan * 1.1));
  const slices: VerticalSliceRect[] = [];
  for (let i = 0; i < maxSlices; i++) {
    const sy = Math.min(height - Math.min(evenH, height), Math.round(i * evenSpan * 0.96));
    const sh = Math.min(evenH, height - sy);
    slices.push({
      index: i,
      sy,
      sh,
      label: i === 0 ? 'cabecera' : i === maxSlices - 1 ? 'pie' : `tramo-${i + 1}`,
    });
  }
  return slices;
}

function clamp01k(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1000, value));
}

function computeIoU(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y2 - y1) * Math.max(0, x2 - x1);
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Sanitizes, filters noise, deduplicates overlapping boxes, and orders
 * normalized photo bounding boxes top-to-bottom, left-to-right.
 * Validates aspect ratio in pixel space when image dimensions are supplied so tall
 * full-page Idealista screenshots never drop normal vertical/landscape property photos.
 */
export function normalizePhotoRegions(
  rawRegions: unknown,
  maxCount = 16,
  imageSize?: { width: number; height: number }
): ExtractedPhotoRegion[] {
  if (!Array.isArray(rawRegions)) return [];

  const hasPixels = Boolean(imageSize && imageSize.width > 0 && imageSize.height > 0);
  const candidates: Array<{
    box_2d: [number, number, number, number];
    label: string;
    sliceIndex?: number;
    area: number;
  }> = [];

  for (const item of rawRegions) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { box_2d?: unknown; label?: unknown; sliceIndex?: unknown };
    if (!Array.isArray(obj.box_2d) || obj.box_2d.length !== 4) continue;
    const [rawY1, rawX1, rawY2, rawX2] = obj.box_2d.map((n) => Number(n));
    if ([rawY1, rawX1, rawY2, rawX2].some((n) => !Number.isFinite(n))) continue;

    const y1 = clamp01k(Math.min(rawY1, rawY2));
    const y2 = clamp01k(Math.max(rawY1, rawY2));
    const x1 = clamp01k(Math.min(rawX1, rawX2));
    const x2 = clamp01k(Math.max(rawX1, rawX2));

    const height = y2 - y1;
    const width = x2 - x1;

    // Skip icons, badges, thin dividers, or full-page boxes
    const minH = hasPixels && imageSize!.height > 3000 ? 15 : 35;
    if (width < 55 || height < minH) continue;
    if (width > 970 && height > 920) continue;

    const ratio = hasPixels
      ? ((width / 1000) * imageSize!.width) / Math.max(1, (height / 1000) * imageSize!.height)
      : width / height;
    if (ratio > 5.5 || ratio < 0.2) continue;

    const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 40) : '';
    const sliceIndex =
      typeof obj.sliceIndex === 'number' && Number.isInteger(obj.sliceIndex) && obj.sliceIndex >= 0
        ? obj.sliceIndex
        : undefined;
    candidates.push({ box_2d: [y1, x1, y2, x2], label, sliceIndex, area: width * height });
  }

  // Keep larger boxes first when deduplicating heavily overlapping detections inside the same image/slice
  candidates.sort((a, b) => b.area - a.area);
  const kept: ExtractedPhotoRegion[] = [];

  for (const cand of candidates) {
    if (
      kept.some(
        (existing) =>
          (existing.sliceIndex ?? -1) === (cand.sliceIndex ?? -1) &&
          computeIoU(existing.box_2d, cand.box_2d) > 0.65
      )
    ) {
      continue;
    }
    kept.push({
      box_2d: cand.box_2d,
      label: cand.label,
      ...(cand.sliceIndex !== undefined ? { sliceIndex: cand.sliceIndex } : {}),
    });
    if (kept.length >= maxCount) break;
  }

  // Natural reading order: slice order, then top row to bottom row, left to right
  kept.sort((a, b) => {
    const sliceDiff = (a.sliceIndex ?? 0) - (b.sliceIndex ?? 0);
    if (sliceDiff !== 0) return sliceDiff;
    const rowDiff = a.box_2d[0] - b.box_2d[0];
    if (Math.abs(rowDiff) > 40) return rowDiff;
    return a.box_2d[1] - b.box_2d[1];
  });

  return kept;
}

/**
 * Computes pixel crop rectangles from natural image dimensions and normalized regions,
 * applying a tiny inward trim so portal borders rarely leak into the cropped photos.
 */
export function toPixelCropRect(
  region: ExtractedPhotoRegion,
  naturalWidth: number,
  naturalHeight: number
): { sx: number; sy: number; sw: number; sh: number } | null {
  if (naturalWidth < 100 || naturalHeight < 100) return null;
  const [y1, x1, y2, x2] = region.box_2d;
  const rawX = Math.round((x1 / 1000) * naturalWidth);
  const rawY = Math.round((y1 / 1000) * naturalHeight);
  const rawW = Math.round(((x2 - x1) / 1000) * naturalWidth);
  const rawH = Math.round(((y2 - y1) / 1000) * naturalHeight);

  const trimX = rawW > 120 ? Math.min(3, Math.round(rawW * 0.006)) : 0;
  const trimY = rawH > 120 ? Math.min(3, Math.round(rawH * 0.006)) : 0;

  const sx = Math.max(0, rawX + trimX);
  const sy = Math.max(0, rawY + trimY);
  const sw = Math.min(naturalWidth - sx, Math.max(0, rawW - trimX * 2));
  const sh = Math.min(naturalHeight - sy, Math.max(0, rawH - trimY * 2));

  if (sw < 60 || sh < 45) return null;
  return { sx, sy, sw, sh };
}

function estimateDataUrlBytes(dataUrl: string): number {
  const base64 = dataUrl.split(',')[1] || '';
  return Math.round((base64.length * 3) / 4);
}

/**
 * Browser-only helper: prepares ANY listing screenshot (including very tall 1366x12748
 * full-page captures from Idealista, Fotocasa, Pisos.com, etc.) WITHOUT hitting the
 * 420 KB Firestore proof limit. Produces overlapping vertical slices when tall so AI OCR
 * and photo-region detection remain accurate on every section.
 */
export async function prepareListingScreenshotFile(
  file: File
): Promise<PreparedListingScreenshot> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Selecciona o pega un archivo de imagen válido (PNG, JPG o WebP).');
  }
  if (file.size > 25 * 1024 * 1024) {
    throw new Error('La imagen supera el máximo de 25 MB.');
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('No se pudo leer la imagen seleccionada.'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('El archivo no contiene una imagen válida.'));
    el.src = rawDataUrl;
  });

  const origW = img.naturalWidth || img.width || 1;
  const origH = img.naturalHeight || img.height || 1;
  const maxW = 1280;
  const scale = origW > maxW ? maxW / origW : 1;
  const targetW = Math.max(1, Math.round(origW * scale));
  const targetH = Math.max(1, Math.round(origH * scale));
  const tall = isTallListingScreenshot(targetW, targetH);

  // Full-resolution canvas kept client-side for crisp photo cropping (capped only for browser memory safety)
  const MAX_CANVAS_H = 14000;
  const safeScale = targetH > MAX_CANVAS_H ? MAX_CANVAS_H / targetH : 1;
  const cw = Math.max(1, Math.round(targetW * safeScale));
  const ch = Math.max(1, Math.round(targetH * safeScale));

  const fullCanvas = document.createElement('canvas');
  fullCanvas.width = cw;
  fullCanvas.height = ch;
  const fullCtx = fullCanvas.getContext('2d');
  if (!fullCtx) {
    throw new Error('Tu navegador no permite preparar la captura.');
  }
  fullCtx.fillStyle = '#ffffff';
  fullCtx.fillRect(0, 0, cw, ch);
  fullCtx.drawImage(img, 0, 0, cw, ch);

  const fullDataUrl = fullCanvas.toDataURL('image/jpeg', tall ? 0.72 : 0.82);

  if (!tall) {
    return {
      dataUrl: fullDataUrl,
      width: cw,
      height: ch,
      sizeBytes: estimateDataUrlBytes(fullDataUrl),
      isTall: false,
      slices: [],
    };
  }

  // Generate crisp overlapping vertical slices for the AI to read text + locate photos accurately
  const sliceRects = computeVerticalSlices(cw, ch, { maxSlices: 6, targetRatio: 1.85, overlapRatio: 0.1 });
  const slices: PreparedListingScreenshot['slices'] = [];
  for (const sr of sliceRects) {
    const sliceW = Math.min(cw, 1080);
    const sliceScale = sliceW / cw;
    const sliceH = Math.max(1, Math.round(sr.sh * sliceScale));
    const sc = document.createElement('canvas');
    sc.width = sliceW;
    sc.height = sliceH;
    const sctx = sc.getContext('2d');
    if (!sctx) continue;
    sctx.fillStyle = '#ffffff';
    sctx.fillRect(0, 0, sliceW, sliceH);
    sctx.drawImage(fullCanvas, 0, sr.sy, cw, sr.sh, 0, 0, sliceW, sliceH);
    const sliceDataUrl = sc.toDataURL('image/jpeg', 0.72);
    slices.push({
      index: sr.index,
      label: sr.label,
      sy: sr.sy,
      sh: sr.sh,
      dataUrl: sliceDataUrl,
    });
  }

  return {
    dataUrl: fullDataUrl,
    width: cw,
    height: ch,
    sizeBytes: estimateDataUrlBytes(fullDataUrl),
    isTall: true,
    slices,
  };
}

/**
 * Browser-only helper: crops each detected photo region from a full-page listing screenshot
 * (or from one of its vertical slices) into an individual compressed JPEG data URL.
 */
export async function cropPhotoRegionsFromDataUrl(
  screenshotDataUrl: string,
  rawRegions: unknown,
  options?: {
    maxWidth?: number;
    quality?: number;
    maxCount?: number;
    slices?: Array<{ index: number; sy: number; sh: number; dataUrl: string }>;
  }
): Promise<CroppedListingPhoto[]> {
  if (!Array.isArray(rawRegions) || rawRegions.length === 0 || typeof document === 'undefined') {
    return [];
  }

  const maxWidth = options?.maxWidth ?? 960;
  const quality = options?.quality ?? 0.8;
  const maxCount = options?.maxCount ?? 16;
  const slicesByIndex = new Map<number, { sy: number; sh: number; dataUrl: string }>();
  for (const s of options?.slices || []) {
    slicesByIndex.set(s.index, s);
  }

  const loadImage = (src: string) =>
    new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No se pudo leer la captura para recortar fotos.'));
      el.src = src;
    });

  const baseImg = await loadImage(screenshotDataUrl);
  const fullW = baseImg.naturalWidth;
  const fullH = baseImg.naturalHeight;

  const regions = normalizePhotoRegions(rawRegions, maxCount, {
    width: fullW,
    height: fullH,
  });

  const results: CroppedListingPhoto[] = [];

  for (let idx = 0; idx < regions.length; idx++) {
    const region = regions[idx];
    const slice =
      region.sliceIndex !== undefined ? slicesByIndex.get(region.sliceIndex) : undefined;

    let rect: { sx: number; sy: number; sw: number; sh: number } | null = null;
    if (slice) {
      const local = toPixelCropRect(region, fullW, slice.sh);
      if (local) {
        rect = {
          sx: local.sx,
          sy: Math.max(0, Math.min(fullH - 1, slice.sy + local.sy)),
          sw: local.sw,
          sh: Math.min(fullH - Math.max(0, slice.sy + local.sy), local.sh),
        };
      }
    } else {
      rect = toPixelCropRect(region, fullW, fullH);
    }
    if (!rect || rect.sw < 60 || rect.sh < 45) continue;

    // Deduplicate identical crops overlapping across adjacent vertical slices
    if (
      results.some((existing) => {
        const meta = (existing as CroppedListingPhoto & { _rect?: typeof rect })._rect;
        if (!meta) return false;
        const y1 = Math.max(meta.sy, rect!.sy);
        const x1 = Math.max(meta.sx, rect!.sx);
        const y2 = Math.min(meta.sy + meta.sh, rect!.sy + rect!.sh);
        const x2 = Math.min(meta.sx + meta.sw, rect!.sx + rect!.sw);
        const inter = Math.max(0, y2 - y1) * Math.max(0, x2 - x1);
        if (inter <= 0) return false;
        const union = meta.sw * meta.sh + rect!.sw * rect!.sh - inter;
        return union > 0 && inter / union > 0.55;
      })
    ) {
      continue;
    }

    const scale = rect.sw > maxWidth ? maxWidth / rect.sw : 1;
    const width = Math.max(1, Math.round(rect.sw * scale));
    const height = Math.max(1, Math.round(rect.sh * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(baseImg, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, width, height);

    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const photo: CroppedListingPhoto & { _rect?: typeof rect } = {
      id: `crop-${Date.now().toString(36)}-${idx}`,
      name: region.label ? `${region.label} (${results.length + 1})` : `Foto ${results.length + 1}`,
      dataUrl,
      width,
      height,
      sizeBytes: estimateDataUrlBytes(dataUrl),
      _rect: rect,
    };
    results.push(photo);
  }

  return results.map(({ id, name, dataUrl, width, height, sizeBytes }) => ({
    id,
    name,
    dataUrl,
    width,
    height,
    sizeBytes,
  }));
}

