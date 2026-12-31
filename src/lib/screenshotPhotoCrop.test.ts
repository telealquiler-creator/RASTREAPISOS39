import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeVerticalSlices,
  isTallListingScreenshot,
  normalizePhotoRegions,
  toPixelCropRect,
} from './screenshotPhotoCrop';

test('normalizePhotoRegions clamps, swaps inverted coords, and filters tiny noise', () => {
  const result = normalizePhotoRegions([
    { label: 'Salón', box_2d: [300, 420, 120, 80] }, // inverted coords
    { label: 'Icono', box_2d: [10, 10, 28, 30] }, // too small
    { label: 'Banner', box_2d: [0, 0, 990, 995] }, // full page noise
    { label: 'Cocina', box_2d: [-20, 500, 280, 1040] }, // out-of-bounds clamped
  ]);

  assert.equal(result.length, 2);
  assert.equal(result[0].label, 'Cocina');
  assert.deepEqual(result[0].box_2d, [0, 500, 280, 1000]);
  assert.equal(result[1].label, 'Salón');
  assert.deepEqual(result[1].box_2d, [120, 80, 300, 420]);
});

test('normalizePhotoRegions deduplicates heavily overlapping detections and orders reading flow', () => {
  const result = normalizePhotoRegions([
    { label: 'Salón duplicado', box_2d: [105, 55, 305, 445] },
    { label: 'Salón principal', box_2d: [100, 50, 310, 450] },
    { label: 'Dormitorio', box_2d: [100, 500, 300, 900] },
    { label: 'Baño', box_2d: [380, 50, 560, 420] },
  ]);

  assert.equal(result.length, 3);
  assert.deepEqual(
    result.map((r) => r.label),
    ['Salón principal', 'Dormitorio', 'Baño']
  );
});

test('normalizePhotoRegions keeps normal Idealista photos on ultra-tall full-page captures', () => {
  // Inside a 1366x12748 capture, a 680x900 photo has normalized width=498, height=71 (norm ratio 7.01, pixel ratio 0.75)
  const kept = normalizePhotoRegions(
    [
      { label: 'Dormitorio', box_2d: [200, 50, 271, 548] },
      { label: 'Cocina', box_2d: [280, 50, 351, 548] },
    ],
    16,
    { width: 1366, height: 12748 }
  );
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map((r) => r.label), ['Dormitorio', 'Cocina']);
});

test('computeVerticalSlices splits tall Idealista captures with overlap covering top to bottom', () => {
  assert.equal(isTallListingScreenshot(1280, 900), false);
  assert.equal(isTallListingScreenshot(1280, 11946), true);

  const slices = computeVerticalSlices(1280, 11946, { maxSlices: 6 });
  assert.equal(slices.length, 6);
  assert.equal(slices[0].sy, 0);
  assert.equal(slices[0].label, 'cabecera');
  const last = slices[slices.length - 1];
  assert.equal(last.label, 'pie');
  assert.equal(last.sy + last.sh, 11946);
  // Ensure every consecutive slice overlaps slightly
  for (let i = 1; i < slices.length; i++) {
    assert.ok(slices[i].sy < slices[i - 1].sy + slices[i - 1].sh);
  }
});

test('toPixelCropRect maps normalized box to valid pixel rect with small border trim', () => {
  const rect = toPixelCropRect(
    { label: 'Salón', box_2d: [100, 100, 500, 600] },
    1200,
    2000
  );
  assert.ok(rect);
  assert.ok(rect.sx >= 120 && rect.sx <= 123);
  assert.ok(rect.sy >= 200 && rect.sy <= 203);
  assert.ok(rect.sw > 580 && rect.sw <= 600);
  assert.ok(rect.sh > 780 && rect.sh <= 800);

  assert.equal(
    toPixelCropRect({ box_2d: [100, 100, 120, 120] }, 500, 500),
    null
  );
});

