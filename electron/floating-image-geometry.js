// Electron bounds are DIPs; PNG dimensions are physical pixels. At 100%,
// one image pixel occupies one display pixel, including mixed-DPI monitors.
export const MIN_ZOOM = 0.01;
export const MAX_ZOOM = 8;
export const MIN_OPACITY = 0.2;

export function clampZoom(value) {
  if (!Number.isFinite(value)) throw new Error('無效的縮放比例');
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

export function clampOpacity(value) {
  if (!Number.isFinite(value)) throw new Error('無效的透明度');
  return Math.min(1, Math.max(MIN_OPACITY, value));
}

export function imageLayout(width, height, zoom, display, center) {
  const area = display.workArea;
  const dpr = display.scaleFactor || 1;
  const maxWidth = Math.max(1, area.width - 24);
  const maxHeight = Math.max(1, area.height - 24);
  // A reference image should leave room for the CAD window. Fit starts as a
  // compact desktop reference; 100% remains available with a scroll viewport.
  const fitWidth = Math.min(900, Math.max(1, maxWidth * 0.65 - 2));
  const fitHeight = Math.min(650, Math.max(1, maxHeight * 0.65 - 2));
  const fitZoom = clampZoom(Math.min(1, fitWidth * dpr / width, fitHeight * dpr / height));
  const scale = clampZoom(zoom ?? fitZoom);
  const imageWidth = width * scale / dpr;
  const imageHeight = height * scale / dpr;
  const windowWidth = Math.min(maxWidth, Math.max(Math.min(260, maxWidth), Math.ceil(imageWidth) + 2));
  const windowHeight = Math.min(maxHeight, Math.max(Math.min(110, maxHeight), Math.ceil(imageHeight) + 2));
  const cx = center?.x ?? area.x + area.width * 0.66;
  const cy = center?.y ?? area.y + area.height * 0.4;
  const x = Math.round(Math.max(area.x + 12, Math.min(area.x + area.width - 12 - windowWidth, cx - windowWidth / 2)));
  const y = Math.round(Math.max(area.y + 12, Math.min(area.y + area.height - 12 - windowHeight, cy - windowHeight / 2)));
  return { bounds: { x, y, width: windowWidth, height: windowHeight }, imageWidth, imageHeight, zoom: scale, fitZoom, dpr };
}

export const RESIZE_CORNERS = ['nw', 'ne', 'sw', 'se'];

// Project the requested corner onto the proportional size path. Minimum
// window dimensions add letterboxing for narrow images, so those dimensions
// must stop contributing to the projection while they remain at the minimum.
export function cornerLayout(width, height, bounds, corner, delta, display) {
  if (!RESIZE_CORNERS.includes(corner)) throw new Error('無效的縮放角落');
  const east = corner.endsWith('e'), south = corner.startsWith('s');
  const area = display.workArea, dpr = display.scaleFactor || 1;
  const anchorX = east ? bounds.x : bounds.x + bounds.width;
  const anchorY = south ? bounds.y : bounds.y + bounds.height;
  const maxWidth = Math.max(3, east ? area.x + area.width - 12 - anchorX : anchorX - area.x - 12);
  const maxHeight = Math.max(3, south ? area.y + area.height - 12 - anchorY : anchorY - area.y - 12);
  const minWidth = Math.min(260, maxWidth), minHeight = Math.min(110, maxHeight);
  const w = width / dpr, h = height / dpr;
  const ceiling = Math.min(MAX_ZOOM, (maxWidth - 2) / w, (maxHeight - 2) / h);
  const floor = Math.min(ceiling, Math.max(MIN_ZOOM, Math.min((minWidth - 2) / w, (minHeight - 2) / h)));
  const targetWidth = bounds.width + (east ? delta.x : -delta.x);
  const targetHeight = bounds.height + (south ? delta.y : -delta.y);
  const limit = z => Math.max(floor, Math.min(ceiling, z));
  const breaks = [...new Set([floor, ceiling, limit((minWidth - 2) / w), limit((minHeight - 2) / h)])].sort((a, b) => a - b);
  const candidates = [...breaks];
  for (let i = 1; i < breaks.length; i++) {
    const middle = (breaks[i - 1] + breaks[i]) / 2;
    const wx = w * middle + 2 > minWidth ? w : 0;
    const hy = h * middle + 2 > minHeight ? h : 0;
    if (!wx && !hy) continue;
    const projected = (wx * (targetWidth - 2) + hy * (targetHeight - 2)) / (wx * wx + hy * hy);
    candidates.push(Math.max(breaks[i - 1], Math.min(breaks[i], projected)));
  }
  const error = z => (Math.max(minWidth, w * z + 2) - targetWidth) ** 2 + (Math.max(minHeight, h * z + 2) - targetHeight) ** 2;
  const zoom = candidates.reduce((best, z) => error(z) < error(best) ? z : best, ceiling);
  const windowWidth = Math.min(maxWidth, Math.max(minWidth, Math.ceil(w * zoom) + 2));
  const windowHeight = Math.min(maxHeight, Math.max(minHeight, Math.ceil(h * zoom) + 2));
  return {
    bounds: { x: east ? anchorX : anchorX - windowWidth, y: south ? anchorY : anchorY - windowHeight, width: windowWidth, height: windowHeight },
    imageWidth: w * zoom, imageHeight: h * zoom, zoom, dpr,
    fitZoom: imageLayout(width, height, null, display).fitZoom,
  };
}
