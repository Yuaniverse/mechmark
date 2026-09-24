import { pngOutputName } from './filename.js';

// Transactional renderer-side open: decode away from the live scene, flush
// the outgoing document, then adopt the staged content. Dependencies are
// explicit so failure/order semantics can be tested without a browser.
export async function loadOpenFilePayload(payload, deps) {
  const name = typeof payload?.name === 'string' ? payload.name : '';
  const mime = typeof payload?.mime === 'string' ? payload.mime : '';
  const bytes = payload?.bytes;
  if (!name || !mime.startsWith('image/') || !(bytes instanceof Uint8Array)) {
    deps.toast?.('開啟圖片失敗', true);
    return false;
  }

  const staged = deps.createScene();
  try {
    await deps.decode(staged, new Blob([bytes], { type: mime }));
  } catch (err) {
    deps.logError?.(err);
    deps.toast?.(`無法開啟 ${name}`, true);
    return false;
  }

  const flushed = await deps.recent.flush();
  if (flushed === false) {
    deps.toast?.('目前工作無法儲存，已取消開啟新圖片', true);
    return false;
  }

  deps.adopt(staged);
  const saved = await deps.afterImage({ name: pngOutputName(name) });
  return saved !== false;
}
