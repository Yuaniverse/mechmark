# MechMark 資安檢視報告

- 日期：2026-08-20
- 版本：0.1.9（package.json）
- 檢視範圍：`electron/`、`src/`、`tools/`、`index.html`、`package.json`、`build/`、`dist/` 產物
- 未檢視：`.claude/worktrees/`（分支副本）、`node_modules/`、`dist/win-unpacked` 內的 Chromium 原檔

---

## 一句話結論

**沒有找到可被外部直接攻擊的漏洞（無指令注入、無路徑穿越、無硬編碼金鑰）。真正的風險不在程式邏輯，而在「版本太舊」「沒簽章」「機密截圖長期留在硬碟」這三件事。**

---

## 風險清單（依嚴重度排序）

### 🔴 高：Electron 版本過舊，且沒有更新機制

| 項目 | 值 |
|---|---|
| 專案使用 | Electron **31.7.7** |
| 官方最新 | Electron **43.4.1** |
| 官方支援範圍 | 僅最新 3 個大版本（41 / 42 / 43） |

Electron 內含 Chromium。31 版早已停止安全維護，等同**瀏覽器核心累積約兩年未修補的漏洞**。
MechMark 會載入外部來源的影像（剪貼簿貼上、HEIC 解碼）與大量畫布運算，這正是 Chromium 影像/渲染類 CVE 的攻擊面。

加上專案**未整合 autoUpdater**，已發給同事的 0.1.x 版本無法遠端修補，只能靠人工重發安裝檔。

**建議**：升級到 Electron 43.x 後做一輪回歸測試（`desktopCapturer`、`protocol.handle`、`setContentProtection` 在 32→43 之間有行為變動）。若短期無法升級，至少評估導入 `electron-updater`。

---

### 🔴 高：安裝檔未做數位簽章

```
dist\MechMark Setup 0.1.9.exe → Get-AuthenticodeSignature: NotSigned
```

`package.json` 的 build 區段也沒有任何 `certificateFile` / `sign` 設定。

後果：
1. 使用者下載後 Windows SmartScreen 會跳「不明發行者」警告，逐步訓練同事忽略警告。
2. 收到 exe 的人**無法驗證檔案是不是你發的**。任何人都能改一份含後門的 `MechMark Setup.exe` 用同樣檔名在內部散布，接收者分辨不出來。
3. NSIS 設定為 `oneClick: true`、`perMachine: false`，安裝到 `%LOCALAPPDATA%`，不需管理員權限 —— 散布門檻低，冒名散布的成本也低。

**建議**：向 IT 申請公司程式碼簽章憑證（code signing certificate）。過渡期至少公布每個版本的 SHA256 雜湊值供核對。

---

### 🟠 中：常駐 PowerShell + 對其他視窗注入輸入 → 會被 EDR 視為惡意行為

涉及檔案：`electron/wheel-inject.js`、`electron/ocr.js`

實際行為：
- 以 `powershell.exe -EncodedCommand <base64 UTF-16LE>` 啟動**長時間常駐**的子行程
- 在其中用 `Add-Type` **執行期動態編譯 C#**，P/Invoke `SendInput`、`PostMessage(WM_MOUSEWHEEL)`、`SetCursorPos`、視窗區域挖洞
- 對**其他應用程式的視窗**送出合成滑鼠事件

功能上這是長截圖自動捲動所必需的。但這組行為特徵（base64 編碼指令 + 執行期編譯 + 跨行程輸入注入）與惡意軟體幾乎一致。CLAUDE.md 已記錄過 Cortex XDR 阻擋 build 的案例，代表公司 EDR 對本專案已有反應。

**注入漏洞本身：目前沒有。** 已逐一檢查所有串接進 PowerShell 的變數：
- `wheel-inject.js` 只串接經 `Number.isFinite` + `Math.round` 驗證後的整數（hwnd、座標、notches）
- `ocr.js` 只串接 `randomUUID()` 產生的暫存檔名
- 沒有任何渲染層字串直接進入 PowerShell 運算式

**風險在未來**：只要有人加一個「把視窗標題 / 檔名 / 使用者輸入串進 `sendCommand()`」的功能，立刻變成本機提權等級的指令注入。

**建議**：
1. 事前向 IT 資安報備此行為並申請應用程式白名單，避免部署後被大規模攔截。
2. 在 `wheel-inject.js` / `ocr.js` 檔頭加上「**此檔所有插值一律限定為已驗證數值或系統產生的 UUID，禁止插入任何字串**」的硬性註解規範。

---

### 🟠 中：機密截圖以明文長期留存

`electron/recent-store.js` + `electron/main.js`

- 位置：`%APPDATA%\MechMark\recent\`
- 內容：`<id>.png`（可再編輯）、`<id>.thumb.png`、`<id>.orig.png`（**原始未編輯截圖，永不覆寫**）
- 保留量：預設 20 筆，可調到 100；總量上限 400 MB
- 加密：**無**。純 PNG 檔
- 釘選（pinned）項目**不會被自動清除**，永久留存

這個工具的用途就是截 CAD 圖面，內容天然屬於機密。任何能讀取該 Windows 使用者設定檔的人（本機管理員、備份系統、雲端同步資料夾、電腦轉移/報修）都能取得完整圖面歷史。

刪除採 `unlinkSync`，屬一般刪除，未做覆寫抹除。

**建議**：
1. 在 UI 明確告知使用者「截圖歷史會存放於本機」與實際路徑。
2. 提供「關閉歷史紀錄」開關，並考慮把預設保留量調低。
3. 若要發給更多同事，把這一點寫進使用說明，避免同事誤以為是純暫存。

---

### 🟠 中：OCR 會把整張截圖寫到系統暫存資料夾

`electron/ocr.js:680`

```js
tempPath = join(TEMP_DIR, `${randomUUID()}.png`);  // %TEMP%\mechmark-ocr\
writeFileSync(tempPath, buffer);
```

`finally` 區塊有 `unlinkSync` 刪除，正常流程沒問題。但**程式當掉或被強制結束時檔案會殘留**在 `%TEMP%`，而 `%TEMP%` 通常不在使用者的清理習慣內。

**建議**：啟動時清空 `%TEMP%\mechmark-ocr\` 目錄。

---

### ✅ 已修正（2026-08-20）：每次啟動都對外連線 Google Fonts

`index.html:7-9`

```html
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans...">
```

CSP 也對應開放了 `style-src` / `font-src` / `connect-src` 給 Google 網域。

- 一個號稱離線的內部工具，每次開啟都對外部 CDN 發出請求 —— 公司網路政策上通常屬於需報備事項，也會把使用行為（IP、時間、頻率）洩漏給第三方。
- 離線或防火牆環境下字體會 fallback，畫面與預期不同。

**處理結果（已完成）**：

| 動作 | 內容 |
|---|---|
| 新增 | `vendor/fonts/` — IBM Plex Sans 400/500/600/700 + IBM Plex Mono 400/500/600，latin subset woff2，共 **140 KB** |
| 新增 | `vendor/fonts/IBM-Plex-LICENSE.txt` — SIL Open Font License 1.1，允許嵌入應用程式散布 |
| 修改 | `src/styles.css` — 檔首加入 7 組 `@font-face`，路徑 `../vendor/fonts/*.woff2`（相對 `src/`，在 `app://bundle/` 與 dev server 下都能解析）|
| 修改 | `index.html` — 移除 3 行 Google `<link>`（2 個 preconnect + 1 個 stylesheet）|
| 修改 | `electron/main.js` CSP — `style-src` / `font-src` / `connect-src` 拿掉 Google 網域，現在全部只剩 `'self' app:` |

刻意保留 IBM Plex 本身、未改用系統字型：`draw.js` 的 `computeDimStage(S, textW, aLen)` 以**量測到的文字寬度**決定尺寸線的 degrade 階段（箭頭是否外翻、數字是否拉到引線上）。換字型等於改變文字寬度，會讓既有截圖重新開啟時排版與原本不同。維持同一套字型可讓這個風險為零。

驗證紀錄：
- 全專案（排除 `dist/`、worktrees、`node_modules`）已無任何 `fonts.googleapis` / `fonts.gstatic` 實際參照，僅剩註解說明
- `node --check electron/main.js` 通過
- dev server 實測：`styles.css` 200（7 組 `@font-face`）、7 個 woff2 全部 200、`index.html` 遠端 `<link>` 數 = **0**

⚠️ 尚未做：Electron 環境的真人目視驗收（字有沒有正常顯示、UI 有沒有跑版）。

---

### 🟡 低（僅開發環境）：dev server 綁定所有網卡 + 路徑防護有缺口

`tools/devserver.js`

問題 1 —— 監聽介面：
```js
.listen(PORT, ...)   // 未指定 host → 綁 0.0.0.0
```
執行 `npm run dev` 期間，**同網段任何人都能連 `http://<你的IP>:5174/` 讀取整個專案原始碼**。你在公司網路，這代表整個辦公室網段。

問題 2 —— 路徑防護少了分隔符號：
```js
if (!full.startsWith(ROOT)) { 403 }
```
`ROOT` 結尾沒有 `\`，所以 `D:\Coding Project\mechmark-anything\...` 也會通過檢查。請求 `/../mechmark-private/secret.txt` 即可讀出專案外的同前綴目錄。
（對照組：`electron/main.js` 的 `resolveAppPath()` 有正確補上 `sep`，寫法是對的。）

**建議**：`.listen(PORT, '127.0.0.1')`，並把守衛改成 `ROOT + sep` 前綴比對。

---

### 🟡 低：其他觀察

| 項目 | 說明 |
|---|---|
| `sandbox: false` | 主視窗與 overlay 皆是。因為 preload 需要 `ipcRenderer`。有 `contextIsolation: true` 撐著，屬可接受取捨，但少一層防護。Electron 20+ 其實可在 sandbox 下使用 preload，升級時可一併檢討。 |
| IPC 面 | 渲染層可透過 `mechmark:set-hotkey` 註冊**任意**全域熱鍵、透過 `clipboard:read-image` 讀系統剪貼簿影像。目前渲染層是自家程式碼，僅在渲染層先被攻破時才會被放大利用。 |
| `innerHTML` | `src/main.js` 有數處，內容皆為靜態模板字串。CSP 未開 `unsafe-inline` script，可擋下多數 XSS 後果。低風險，但 `helpPanelBody.innerHTML = html` 這類寫法後續若接上動態內容需留意。 |
| 除錯環境變數 | `MECHMARK_SCROLL_DEBUG` / `MECHMARK_TEST_*` / `MECHMARK_USER_DATA` 預設關閉，開啟後會把截圖 dump 到 `%TEMP%\mechmark-debug\`。正式版不受影響，但別在共用機器上開啟。 |
| `dist/` 內有 10 個歷史 exe | 已被 `.gitignore` 排除，未進版控。僅佔約 700 MB 磁碟，非資安問題。 |

---

## 做對的部分（維持現狀）

1. **Electron 安全基線正確**：`contextIsolation: true`、`nodeIntegration: false`（主視窗與 overlay 皆是）
2. **preload 是白名單設計**：`contextBridge` 只暴露具名函式，未把 `ipcRenderer` 或 node 原生物件丟給渲染層
3. **導覽已加固**：`setWindowOpenHandler` 一律 deny，`will-navigate` 限制在 `app://bundle/`
4. **有 CSP**：`default-src 'none'`、`object-src 'none'`、`frame-src 'none'`、`form-action 'none'`，且 `script-src` **沒有** `unsafe-inline` / `unsafe-eval`
5. **`app://` 路徑穿越防護寫法正確**：`abs !== ROOT && !abs.startsWith(ROOT + sep)`
6. **檔案 ID 白名單當防護**：`RECENT_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/`，每個吃 id 的函式都先驗證再組路徑
7. **PowerShell 插值僅限已驗證數值**（見上）
8. **`npm audit` 0 個漏洞**，且執行期沒有任何第三方 npm 相依（只有 devDependencies）
9. **無硬編碼金鑰 / 密碼 / token**
10. **設定值有夾限**：`recentLimit` 在主行程端重新 clamp 1..100，不信任渲染層傳入值

---

## 建議行動順序

| 順序 | 動作 | 成本 | 降低的風險 |
|---|---|---|---|
| 1 | 升級 Electron 31 → 43，做一輪截圖/長截圖/OCR 回歸測試 | 高 | 兩年份 Chromium CVE |
| 2 | 申請公司程式碼簽章憑證並簽 exe（過渡期先公布 SHA256） | 中 | 冒名散布、SmartScreen 警告 |
| 3 | 向 IT 資安報備 PowerShell 注入行為，申請白名單 | 低 | 部署後被 EDR 大規模攔截 |
| 4 | 明確定義截圖歷史保存政策，UI 上告知使用者 | 低 | 機密圖面外洩 |
| ~~5~~ | ~~Google Fonts 改為本機打包，CSP 移除外部網域~~ | — | ✅ **已於 2026-08-20 完成**，待真人目視驗收 |
| 6 | devserver 綁 `127.0.0.1`、路徑守衛補 `sep` | 極低 | 開發期原始碼外洩 |
| 7 | 啟動時清空 `%TEMP%\mechmark-ocr\` | 極低 | 暫存殘留 |
| 8 | 在 `wheel-inject.js` / `ocr.js` 加註「禁止插入字串」規範 | 極低 | 未來被引入指令注入 |
