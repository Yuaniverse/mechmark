# MechMark 長截圖（捲動截圖）功能

## Context

MechMark 目前只能截「一個螢幕內」的區域。工程師常需要截取超過一屏的內容（長網頁規格表、PDF 圖說、CAD 樹狀清單）再標注。本計畫新增**手動捲動式長截圖**：使用者框選區域後自己捲動目標視窗，MechMark 定時擷取該區域並自動拼接，按「完成」後長圖進入標注畫布，之後走既有標注/匯出流程。

已確認的決策：
- **手動捲動**（不做自動送滾輪事件，對 CAD 等非標準捲動視窗更穩）
- 入口兩個：**系統匣選單「長截圖」** + **一般截圖 overlay 中按 `L` 切換模式**（不新增全域快捷鍵）

## 核心技術決策

1. **連續擷取用 `getDisplayMedia` video stream（在 overlay renderer 內）**，不重複呼叫 `desktopCapturer.getSources`（後者每 tick 對所有顯示器產全螢幕縮圖，50–150ms/次）。串流由 GPU 合成，每幀只做 `drawImage(video) + getImageData(選區)`，<10ms。main process 用 `session.defaultSession.setDisplayMediaRequestHandler`（Electron 31 支援）回應，source id 來自 session 開始時既有的 `captureDisplays()`（`makeShot` 順便記下 `sourceId`）。拼接就地在 overlay renderer 執行，零 raw-frame IPC。
2. **防 UI 入鏡：框線畫在選區外側 2px、工具列放選區外**（主要手段），加上 `win.setContentProtection(true)`（第二層；僅在 Windows build ≥ 19041 開啟，舊版會退成黑塊反而更糟）。
3. **擷取中操作以工具列按鈕為主**——使用者點目標視窗捲動後鍵盤焦點不在 overlay，Esc 不可靠。
4. **最終長圖在 renderer 端 `canvas.toBlob('image/png')` → ArrayBuffer 走 IPC**，main 端 `nativeImage.createFromBuffer` 寫剪貼簿、base64 直組 dataURL（不重編碼），沿用既有 `mechmark:capture` → `src/main.js` 的 `onCapture` 路徑**完全不用改 renderer 主程式**。

## 檔案修改

### 新增 `electron/scroll-stitch.js`（拼接核心，非 module script，暴露 `window.ScrollStitcher`）

- 資料結構：`chunks[]`（RGBA 列 buffer）、`totalHeight`、`tailSigs`（已拼接尾端列簽章）、`MAX_HEIGHT = 16000` device px。
- **列簽章**：每列取 64 個均勻取樣點的灰階 byte；取樣欄避開右緣 ~32px（捲軸 thumb）與左緣 8px。列比較用 SAD（容忍抗鋸齒/游標噪點），優於 exact hash。
- **push(imageData) 流程**：
  1. 全幀簽章；與上一幀 SAD 極小 → 回 `idle`（使用者停住時近零成本）
  2. 首幀整幀 append
  3. 取已拼接尾端 48 列簽章當 anchor（變異數過低時向上擴大）
  4. 在新幀中掃描所有垂直位移找最佳匹配（SAD + early-exit，~1–3ms）
  5. 匹配成功 → append 新幀 anchor 以下的新列；`newStart ≥ frameH` → `idle`
  6. 連續 3 次找不到匹配 → 整幀 append（接受一條接縫，不遺失內容）並回 `too-fast`
  7. 超過 `MAX_HEIGHT` → 截斷回 `at-cap`
- `assemble()`：canvas(width × totalHeight) 逐 chunk `putImageData`（1200×16000 遠低於 Chromium 32767 上限）。
- 已知限制（MVP 不處理，註明即可）：sticky header 快捲時可能重複、頁內動畫干擾、不支援橫向捲動與往回捲合併。

### `electron/capture.js`

- `makeShot(display, image)`（line 80）加存 `sourceId: src.id`（呼叫點 line ~153/168/186 把 src 傳入）。
- `startCapture(mainWindow, opts = {})`：`session.mode = opts.mode === 'scroll' ? 'scroll' : 'normal'`；`armAndShow` payload（line 274）加 `mode`。
- `installIpc()`（line 368 起）新增：
  - `overlay:scroll-start` `{rect}`：存 `session.scrollRec`；隱藏其他 overlay（新 helper `hideOverlaysExcept(rec)`，不清 previews）；build ≥ 19041（`process.getSystemVersion()`）時 `rec.win.setContentProtection(true)`；`rec.win.setIgnoreMouseEvents(true, {forward:true})`；登記 `webContents.id → shot.sourceId` 到 `scrollSources` Map；回 `overlay:scroll-ready {sourceId}`。
  - `overlay:set-ignore-mouse` boolean：切換該 rec 的 `setIgnoreMouseEvents(ignore, {forward:true})`。
  - `overlay:scroll-commit` `{png: ArrayBuffer, width, height}`：`nativeImage.createFromBuffer(Buffer.from(png))` → `clipboard.writeImage` → `'data:image/png;base64,' + buf.toString('base64')` → `mechmark:capture` → `endSession()`。
  - 一次性安裝 `session.defaultSession.setDisplayMediaRequestHandler`：用 `webContents.fromFrame(request.frame)?.id` 查 `scrollSources`，命中則 `callback({video: {id: sourceId, name: 'MechMark'}})`。
- **`hideAllOverlays()`（line 290）必須復原 pool 狀態**：`setIgnoreMouseEvents(false)`、`setContentProtection(false)`——否則下一次一般截圖 overlay 點不到（最容易踩的雷）。`endSession()` 清 `scrollSources`。

### `electron/overlay.js` — 狀態機從單一 select 流程改為三態

```
IDLE --拖曳--> SELECTING --mouseup(normal)--> commit（現行不變）
                         --mouseup(scroll)--> SCROLL_CAPTURE
SCROLL_CAPTURE --完成--> stitcher.assemble → scrollCommit
               --取消/stream ended--> cancel
任一態 --onDisarm--> resetState（stop tracks + clear interval + 釋放 chunks）
```

- `onArm` 讀 `mode`；IDLE/SELECTING 按 `L` 切換 normal/scroll，更新 badge 與 hint。
- scroll 模式 mouseup 後：加 `body.scroll-capturing` class（隱藏 shot/scrim/hint/readout）、`#sel` 改 outset 框線、工具列定位（選區下方 8px → 不夠放上方 → 再不行選區內右下角）、`host.scrollStart(curRect)`。
- `onScrollReady` 後開串流：優先 `getDisplayMedia({video:{frameRate:{ideal:5,max:10}}, audio:false})`，失敗 fallback legacy `getUserMedia + chromeMediaSourceId`（用回傳的 sourceId）。`loadedmetadata` 後以 `videoWidth / armPayload.width` 現場推導 sx/sy（與 `commitSelection` line 338-345 同哲學，處理 fractional DPI），把 DIP 選區換算成 device px crop 矩形（round 邊緣法）。
- 擷取迴圈 `setInterval(300ms)`：video → offscreen canvas crop → `getImageData` → `stitcher.push()` → 更新工具列高度讀數與狀態提示（`too-fast`「請放慢捲動」/ `at-cap` 自動停）。
- 工具列 click-through 管理：click-through + `forward:true` 下仍收得到 `mousemove`，指標進入工具列 bounding box → `host.setIgnoreMouse(false)`，離開 → `true`。
- track `ended`（鎖屏等）：有內容 → 自動完成；無 → cancel。

### `electron/overlay.html`

- 新 DOM：`#mode-badge`（長截圖模式標記）、`#scroll-toolbar`（高度讀數 + 警示 + 完成/取消按鈕）、隱藏的 `<video id="cap-video" muted playsinline>`。
- 新 CSS：`body.scroll-capturing` 隱藏截圖底圖與 scrim；outset 框線樣式；工具列樣式。
- `#hint` 加「按 L 切換長截圖」提示；`<script src="./scroll-stitch.js">` 置於 overlay.js 前。

### `electron/overlay-preload.cjs`

新增 bridge：`scrollStart(rect)`、`onScrollReady(cb)`、`setIgnoreMouse(bool)`、`scrollCommit({png, width, height})`。

### `electron/main.js`

- `triggerCapture(opts)`（line 148）把 opts 傳給 `startCapture`。
- Tray 選單（line ~256）「截圖」後插入「長截圖」→ `triggerCapture({mode:'scroll'})`。

### `src/io.js`

`renderToCanvas`（line 8）加防護：`scale = Math.min(scale, MAX_DIM / w, MAX_DIM / h)`（MAX_DIM = 16384，下限 clamp 0.5）——16000px 高的長圖在預設 scale=2 匯出時會產 32000px canvas 而失敗，clamp 後複製/存檔兩條路徑一次修好。

### 不動的檔案

`src/main.js`（`onCapture` line 854 原樣收長圖）、`electron/preload.cjs`、`src/app.js`。

## 新增 IPC 協定

| Channel | 方向 | Payload |
|---|---|---|
| `overlay:arm`（擴充） | main→overlay | + `mode` |
| `overlay:scroll-start` | overlay→main | `{rect}` (DIP) |
| `overlay:scroll-ready` | main→overlay | `{sourceId}` |
| `overlay:set-ignore-mouse` | overlay→main | boolean |
| `overlay:scroll-commit` | overlay→main | `{png: ArrayBuffer, width, height}` |

## 實作順序（worker 分工、各階段可獨立驗證）

- **Phase A — 模式 plumbing**：`startCapture(opts)`、arm 帶 mode、tray 項目、overlay `L` 切換 + badge。scroll commit 暫走一般 commit。驗證：兩入口可達、badge 切換、一般截圖零回歸。
- **Phase B — 捲動 session（單幀端到端）**：全套新 IPC、UI 轉場、click-through + hover 切換、content protection、getDisplayMedia 串流、「完成」抓單幀 crop 走 commit。驗證：可操作底下視窗、框線不入鏡、完成後畫布載入該幀、取消後一般截圖正常（pool 復原）。
- **Phase C — 拼接**：scroll-stitch.js + 300ms 迴圈 + 高度讀數 + too-fast 警示 + 16000px 上限。驗證：長網頁慢捲無縫、停住高度凍結、快捲有警示。
- **Phase D — 硬化**：io.js export clamp、track ended、150% DPI 與雙螢幕實測、PDF/CAD 視窗實測、閾值調參。

## 風險與 fallback

1. Win10 <2004 content protection 退成黑塊 → build 檢查不開啟；UI 本來就在選區外。
2. Win11 WGC 黃色擷取邊框 → 純視覺、不入鏡，接受。
3. `setDisplayMediaRequestHandler` frame 匹配異常 → fallback legacy `getUserMedia + sourceId`（scroll-ready 已帶）。
4. `forward:true` mousemove 轉發不穩 → fallback：工具列所在水平帶整條不 click-through。
5. Pool 狀態殘留（風險最高）→ `hideAllOverlays` 復原 + renderer `resetState` 徹底清理，Phase B 驗證明確涵蓋。
6. 長圖 dataURL IPC 5–20MB → 一次性 <1s 延遲，可接受。

## 驗證（手動）

1. Tray「長截圖」→ 框選瀏覽器 → 滾輪慢捲 3 頁 → 完成 → 畫布出現無縫長圖、可貼到小畫家。
2. Ctrl+Shift+2 → 按 `L` → 同上；再按 `L` 切回一般模式行為不變。
3. 擷取中：框線/工具列不入鏡、停住高度凍結、快甩捲軸出警示且無大段遺失（允許接縫）。
4. 取消路徑：選區前 Esc / 擷取中按取消 / 鎖屏 —— 之後一般截圖均正常。
5. 150% DPI 與雙螢幕各跑一次；16000px 長圖複製與存 PNG 成功。
