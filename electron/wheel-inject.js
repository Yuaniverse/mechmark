// ===== MechMark OS wheel-event injection (auto-scroll infrastructure) =====
// ESM — imported by electron/capture.js.
//
// WHAT THIS IS: a thin wrapper around a single, long-lived PowerShell helper
// process that can (a) move the OS mouse cursor to an arbitrary screen point
// and (b) inject a native mouse-wheel event via SendInput. It is the low-level
// primitive the "auto-scroll" long-screenshot mode uses to scroll whatever
// window sits under the capture selection, once per tick, WITHOUT the user's
// real mouse moving. This module does NOT implement the auto-scroll loop
// itself (timing, frame grabbing, stitching) — that lives in the overlay
// renderer, which drives this module's functionality through capture.js's
// 'overlay:auto-scroll-tick' IPC handler.
//
// WHY A PERSISTENT PROCESS: cold-starting powershell.exe costs 200ms+
// (profile/JIT warmup) — spawning one per tick would blow the auto-scroll
// loop's per-tick budget many times over. Instead, ONE PowerShell child is
// spawned lazily on first use and kept alive for the lifetime of a scroll
// session; commands are pushed as single lines to its stdin and it stays
// alive as long as stdin remains open.
//
// PROCESS ARCHITECTURE (`-EncodedCommand` + an explicit ReadLine loop, NOT
// `-Command -`): the natural-looking design — spawn `powershell -Command -`
// and stream commands line-by-line to its stdin, letting PowerShell's own
// "read a script from stdin" mode execute each line as it arrives — DOES
// work for simple scripts (verified), but was found EMPIRICALLY to hang
// indefinitely as soon as the bootstrapped Add-Type C# source grew to
// include this module's SendInput/INPUT/MOUSEINPUT struct set (multiple
// attributed structs). `-Command -` reads stdin through PowerShell's
// interactive/REPL "is this input complete yet" heuristic, and that
// heuristic apparently mis-detects completeness for some multi-line
// Add-Type payloads — it silently never runs the pasted script (no error,
// no output, no exit; confirmed by direct experiment). `-File`/
// `-EncodedCommand`, by contrast, hand PowerShell the ENTIRE script as one
// already-known-complete unit, parsed exactly like a .ps1 file — no
// heuristic involved, and this was confirmed reliable with the exact same
// C# source. So: the bootstrap (Add-Type + DPI awareness setup) is passed
// ONCE via `-EncodedCommand` (base64 UTF-16LE, PowerShell's convention),
// and that same encoded script ends with an explicit
// `while ($true) { $line = [Console]::In.ReadLine(); ...; Invoke-Expression $line }`
// loop that reads every SUBSEQUENT command from stdin itself, sidestepping
// PowerShell's own top-level input-completeness detection entirely for the
// life of the process. Closing stdin (shutdown()) makes ReadLine() return
// null, which breaks the loop and lets the process exit on its own.
//
// COMMAND PROTOCOL: each command is written as a single line of the form
//   try { <expr> | Out-Null; Write-Output 'OK:<id>' } catch { Write-Output ('ERR:<id>:' + $_.Exception.Message) }
// which the helper's own ReadLine loop picks up and Invoke-Expression's.
// The helper's stdout is parsed line-by-line for 'OK:<id>' / 'ERR:<id>:<msg>'
// markers, each resolving/rejecting the Promise returned by the call that
// produced it. Because the loop executes each stdin line strictly in the
// order received, ids are for correlation/robustness/debuggability, not for
// ordering correctness (FIFO would also work).
//
// COORDINATE SPACE: moveCursor(x, y) takes PHYSICAL/DEVICE screen pixels —
// the exact space SetCursorPos/GetCursorPos/SendInput operate in for a
// per-monitor-DPI-aware process (see DPI AWARENESS below). Callers holding
// Electron DIP screen coordinates must convert first. This module does NOT
// attempt to replicate Windows' multi-monitor/mixed-DPI virtual-screen
// geometry itself — Electron's own `screen.dipToScreenPoint(point)` (Windows-
// only) already does this correctly via the real Win32 APIs, so callers
// (capture.js) should use that rather than any ad-hoc scaleFactor math. See
// capture.js's 'overlay:auto-scroll-tick' handler for the concrete usage.
//
// DPI AWARENESS: the injected C# helper (MMWheelHelper) calls
// SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
// once at bootstrap (falling back to the older SetProcessDPIAware() on
// Windows builds that lack the PMv2 API) so SetCursorPos/GetCursorPos/
// SendInput operate in true per-monitor PHYSICAL pixels instead of having
// their coordinates silently virtualized/rescaled by the OS relative to the
// primary monitor's DPI (which is what happens to a DPI-unaware process and
// would misplace the cursor on any secondary monitor with a different scale
// factor than the primary).
//
// WHEEL SIGN CONVENTION: wheelTick(notches) sends notches * WHEEL_DELTA
// (120) as the SendInput MOUSEEVENTF_WHEEL mouseData — this is the same
// sign convention real hardware uses: POSITIVE scrolls up/back, NEGATIVE
// scrolls down/forward. To reveal more content below the fold (the common
// long-screenshot direction), callers should pass NEGATIVE notches.
//
// WHY punchHole()/clearHole() EXIST: E2E diagnosis of the auto-scroll
// long-screenshot mode found that a SendInput-injected wheel tick had ZERO
// effect whenever MechMark's own always-on-top, click-through
// (setIgnoreMouseEvents) capture overlay covered the anchor point — even
// though SetCursorPos/SendInput both reported success on every tick. Root
// cause: WM_MOUSEWHEEL does not pass through a WS_EX_TRANSPARENT
// click-through window the way WM_LBUTTONDOWN/etc. do, so Windows' "scroll
// inactive window under the pointer" hover-routing kept delivering (and the
// overlay kept silently absorbing) the wheel message instead of forwarding
// it to the app underneath. punchHole()/clearHole() work around this by
// literally cutting a small rectangular hole out of the overlay's own window
// region for the duration of one tick (see capture.js's
// 'overlay:auto-scroll-tick' handler), so the window is genuinely absent —
// not just click-through — at that point, letting the OS's own routing find
// the real target underneath. These two are still used by the LEGACY route
// below (kept as an automatic fallback — see next section).
//
// POSTMESSAGE ROUTE (the current default — see resolveWindowAt()/postWheel()
// below): real users reported that the SendInput+moveCursor route above,
// while functionally correct, is unusable in practice — it visibly yanks the
// REAL OS cursor back to the fixed anchor point on every tick (fighting any
// attempt to use the mouse for anything else during a capture), and because
// a real cursor now sits on top of the page being captured, it triggers
// hover-driven UI (tooltips, hover menus, sticky headers) that pollutes the
// stitched screenshot. PostMessage(WM_MOUSEWHEEL) sidesteps both problems: it
// posts the wheel message directly to a resolved target HWND's message queue
// with synthetic screen coordinates baked into lParam — Chromium/most native
// controls read those coordinates to decide what's "under" the wheel event
// for scrolling purposes, WITHOUT ever moving (or even reading) the actual OS
// cursor. resolveWindowAt() (WindowFromPoint) finds the right target window
// once per scroll session (capture.js caches the resulting hwnd on
// session.postWheelHwnd); postWheel() is then called every tick with NO
// cursor movement and NO hole-punch needed (WindowFromPoint's own hit test is
// expected to already skip this module's WS_EX_TRANSPARENT click-through
// overlay — see resolveWindowAt()'s own doc comment for the belt-and-braces
// hole-punch capture.js applies if that resolves back to the overlay
// itself). KNOWN LIMITATION: PostMessage delivers a message to a window's
// queue exactly as if it arrived from the OS, but a minority of
// applications — some non-standard/legacy Win32 apps, or controls that
// resolve "what's under the cursor" via GetCursorPos()/hit-testing instead of
// trusting the message's own lParam — may silently ignore a message that
// didn't come with a matching real cursor position, since Windows itself
// does not distinguish PostMessage'd input from real hardware input at the
// receiving window's level (this is different from, and much more broadly
// supported than, the deprecated SendMessage-to-arbitrary-hwnd anti-pattern
// some hardening software flags — WM_MOUSEWHEEL specifically has no
// verification step). capture.js's auto-scroll loop (via overlay.js) treats
// a run of ticks that report success but produce zero stitched-height growth
// as ambiguous between "reached the bottom" and "this target ignores
// PostMessage'd wheel events", and automatically falls back to the legacy
// SendInput+moveCursor route for a few more steps before giving up — see
// overlay.js's autoStep() and capture.js's runLegacyAutoScrollTick().
//
// LIFECYCLE: lazy-started on the first moveCursor()/wheelTick() call. Call
// shutdown() when a capture session ends (capture.js's endSession(), and
// app quit via capture.js's shutdownAutoScroll()) to kill the child
// immediately — it is cheap to restart lazily on the next scroll session.
// If the child process exits unexpectedly (crash/external kill) while idle
// or with commands in flight, every pending command is rejected and the
// module auto-restarts ONCE on the next call; if the freshly-restarted
// process also exits unexpectedly before completing its own bootstrap
// handshake, the module gives up (further calls reject immediately) until
// an explicit shutdown() resets that state.
import { spawn } from 'node:child_process';
// [scroll-debug] Optional diagnostics only — see main.js's module-level
// banner comment for the full env var contract. Safe to import statically
// here: by the time capture.js (which statically imports this module) is
// ever dynamically imported by main.js, main.js has already fully evaluated
// (including this export), so this is a cache hit, not a real circular load
// — same reasoning capture.js's own doc comment already documents for its
// identical static import of main.js.
import { SCROLL_DEBUG, scrollDebugLog } from './main.js';

/** [scroll-debug] No-op (single boolean check) unless MECHMARK_SCROLL_DEBUG
 * is set. Kept as a local wrapper so every call site below stays terse. */
function dbg(line) {
  if (SCROLL_DEBUG) scrollDebugLog(`[wheel-inject] ${line}`);
}

// ---- Module state (current helper-process instance) ----
let proc = null; // current child_process.ChildProcess, or null if not running
let bootPromise = null; // resolves once MECHMARK_WHEEL_READY is seen for `proc`
let nextId = 1;
const pending = new Map(); // key(string) -> { resolve(), reject(err) }
let autoRestartUsed = false; // whether we've already auto-restarted once since the last clean boot
let permanentlyFailed = false; // set after a SECOND unexpected exit in a row

// ---- The injected native helper ----
// A single static class, Add-Type'd once per helper-process instance at
// bootstrap. SendInput (not the deprecated mouse_event) is used for the
// wheel event, matching Microsoft's current guidance for synthetic input.
const CSHARP_SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class MMWheelHelper {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern int SetWindowRgn(IntPtr hWnd, IntPtr hRgn, bool bRedraw);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateRectRgn(int x1, int y1, int x2, int y2);
  [DllImport("gdi32.dll")] public static extern int CombineRgn(IntPtr hrgnDest, IntPtr hrgnSrc1, IntPtr hrgnSrc2, int fnCombineMode);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr hObject);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT Point);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public int mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion U;
  }

  public const uint INPUT_MOUSE = 0;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const int WHEEL_DELTA = 120;

  // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 == (IntPtr)(-4). Falls back to
  // the older, coarser SetProcessDPIAware() (system-DPI-aware; available
  // since Vista) when the PMv2 context is unavailable/rejected (pre-Win10
  // Creators Update, or an unexpected process-state restriction) rather than
  // leaving the process fully DPI-unaware.
  public static void EnableDpiAwareness() {
    bool ok = false;
    try { ok = SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { ok = false; }
    if (!ok) {
      try { SetProcessDPIAware(); } catch { }
    }
  }

  public static void SendWheel(int notches) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = INPUT_MOUSE;
    inputs[0].U.mi.dx = 0;
    inputs[0].U.mi.dy = 0;
    inputs[0].U.mi.mouseData = notches * WHEEL_DELTA;
    inputs[0].U.mi.dwFlags = MOUSEEVENTF_WHEEL;
    inputs[0].U.mi.time = 0;
    inputs[0].U.mi.dwExtraInfo = IntPtr.Zero;
    uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
    if (sent != 1) { throw new Exception("SendInput reported " + sent + " event(s) sent, expected 1"); }
  }

  // Experimentally-motivated compromise primitive (see wheelTickPreservingCursor()'s
  // JS-side doc comment for the full rationale): a same-process, single-call
  // "move -> wheel -> restore" sequence. Doing all three Win32 calls inside ONE
  // Add-Type'd method (rather than three separate JS sendCommand() round-trips
  // to this already-running PowerShell helper) keeps the real cursor's visible
  // excursion to whatever these three synchronous Win32 calls cost natively —
  // no PowerShell/IPC latency in between them — typically sub-frame at 60Hz.
  public static void WheelTickPreservingCursor(int notches, int x, int y) {
    POINT saved;
    if (!GetCursorPos(out saved)) {
      throw new Exception("WheelTickPreservingCursor: GetCursorPos failed, Win32 error=" + Marshal.GetLastWin32Error());
    }
    try {
      if (!SetCursorPos(x, y)) {
        throw new Exception("WheelTickPreservingCursor: SetCursorPos(anchor) failed, Win32 error=" + Marshal.GetLastWin32Error());
      }
      SendWheel(notches);
    } finally {
      // Always attempt to restore, even if SetCursorPos(anchor) or SendWheel
      // above threw -- leaving the real cursor stranded at the anchor point
      // on a failed tick would be worse than the exception itself.
      SetCursorPos(saved.X, saved.Y);
    }
  }

  public const int RGN_DIFF = 4;

  // E2E-diagnosed root cause of the auto-scroll "wheel tick has zero effect"
  // bug: WM_MOUSEWHEEL does NOT pass through a WS_EX_TRANSPARENT click-through
  // window the way WM_LBUTTONDOWN/etc. do (a well-known Win32 limitation —
  // "scroll inactive window under pointer" hover-routing still resolves the
  // topmost window at the cursor point via a hit test that does not skip
  // click-through/layered windows the way normal mouse-click dispatch does).
  // MechMark's own always-on-top capture overlay sits exactly at the anchor
  // point SendWheel() targets, so the injected wheel event was being
  // delivered to (and absorbed by) our OWN window instead of the app being
  // scrolled underneath it — confirmed empirically: SetCursorPos/SendInput
  // both reported success on every tick, yet the target page's content never
  // changed. PunchHole cuts a small rectangular hole out of the given
  // window's region so it is genuinely NOT PRESENT (from the window
  // manager's/hit-testing's point of view, not just visually transparent) at
  // that point for the duration of one tick; ClearHole restores the window's
  // normal full-rect region afterward. Called once per auto-scroll tick from
  // capture.js's 'overlay:auto-scroll-tick' handler, wrapped in try/finally
  // there so a hole is never left behind if SendWheel throws.
  public static void PunchHole(IntPtr hwnd, int holeLeft, int holeTop, int holeRight, int holeBottom) {
    RECT wr;
    if (!GetWindowRect(hwnd, out wr)) { throw new Exception("GetWindowRect failed for hole punch"); }
    int w = wr.Right - wr.Left;
    int h = wr.Bottom - wr.Top;
    IntPtr full = CreateRectRgn(0, 0, w, h);
    IntPtr hole = CreateRectRgn(holeLeft - wr.Left, holeTop - wr.Top, holeRight - wr.Left, holeBottom - wr.Top);
    IntPtr result = CreateRectRgn(0, 0, 0, 0);
    CombineRgn(result, full, hole, RGN_DIFF);
    SetWindowRgn(hwnd, result, true);
    // full/hole were only ever intermediate CombineRgn inputs -- free them.
    // result must NOT be deleted: after a successful SetWindowRgn call, the
    // window (and GDI) owns that region handle; deleting it here would free a
    // region the window manager still references.
    DeleteObject(full);
    DeleteObject(hole);
  }

  // Restores the window's normal full-rectangle region (NULL region means
  // "no custom region" — back to the window's own actual rect).
  public static void ClearHole(IntPtr hwnd) {
    SetWindowRgn(hwnd, IntPtr.Zero, true);
  }

  public const uint WM_MOUSEWHEEL = 0x020A;

  // WindowFromPoint hit-tests the desktop's own top-to-bottom z-order at a
  // PHYSICAL screen point exactly the way real mouse input dispatch does —
  // in particular it is expected to skip a WS_EX_TRANSPARENT click-through
  // window (which is what MechMark's own capture overlay becomes once
  // 'overlay:scroll-start' calls setIgnoreMouseEvents(true, {forward: true})),
  // landing on the real window underneath instead. Returned as a 64-bit
  // integer (not IntPtr) purely so it marshals back through the
  // PowerShell-stdout VAL:<id>:<value> text protocol as a plain decimal
  // number capture.js can Number()-parse directly.
  public static long ResolveWindowAt(int x, int y) {
    POINT p; p.X = x; p.Y = y;
    return WindowFromPoint(p).ToInt64();
  }

  public static bool IsWindowValid(long hwnd) {
    if (hwnd == 0) { return false; }
    return IsWindow(new IntPtr(hwnd));
  }

  // Diagnostics only (see capture.js's [scroll-debug] logging around hwnd
  // resolution) — never affects control flow. Truncated by the caller, not
  // here, so the raw title is available for logging even if a caller wants
  // more of it later.
  public static string GetWindowTitle(long hwnd) {
    if (hwnd == 0) { return ""; }
    StringBuilder sb = new StringBuilder(256);
    GetWindowText(new IntPtr(hwnd), sb, sb.Capacity);
    return sb.ToString();
  }

  // Posts a native WM_MOUSEWHEEL directly to hwnd's message queue — no
  // cursor movement, no hole-punch. wParam packs HIWORD = signed wheel delta
  // (notches * WHEEL_DELTA, same sign convention as SendWheel — negative
  // scrolls down/forward) and LOWORD = 0 (no Ctrl/Shift/button modifier
  // flags); lParam packs MAKELPARAM(x, y) — PHYSICAL screen coordinates,
  // each truncated to its low 16 bits via an explicit (ushort) cast so
  // negative coordinates (secondary monitors above/left of the primary) are
  // preserved as the correct two's-complement 16-bit bit pattern, exactly
  // what the GET_X_LPARAM/GET_Y_LPARAM/GET_WHEEL_DELTA_WPARAM macros expect
  // to sign-extend back out on the receiving side. See postWheel()'s JS-side
  // doc comment for the caller contract and postWheel()'s module-banner
  // section above for the known-limitations discussion.
  public static void PostWheel(long hwnd, int notches, int x, int y) {
    if (hwnd == 0) { throw new Exception("PostWheel: hwnd is 0"); }
    int delta = notches * WHEEL_DELTA;
    uint wp = ((uint)(ushort)delta) << 16;
    uint lp = ((uint)(ushort)y << 16) | (uint)(ushort)x;
    bool ok = PostMessage(new IntPtr(hwnd), WM_MOUSEWHEEL, (IntPtr)(int)wp, (IntPtr)(int)lp);
    if (!ok) {
      int err = Marshal.GetLastWin32Error();
      throw new Exception("PostMessage(WM_MOUSEWHEEL) failed for hwnd=" + hwnd + ", Win32 error=" + err);
    }
  }

}
`;

// ---- Hover-window auto-pick support (screenshot overlay) ----
// A SECOND, entirely self-contained class (its own POINT/RECT/GetWindowRect —
// deliberately NOT sharing MMWheelHelper's) that is Add-Type'd lazily, over
// stdin, the FIRST time enumTopWindows() is actually called — see
// ensureHoverHelperLoaded() below — rather than baked into CSHARP_SOURCE and
// paid for on every helper boot via -EncodedCommand.
//
// WHY IT'S SEPARATE (not just appended to MMWheelHelper, as it originally
// was): -EncodedCommand base64/UTF-16LE-encodes the ENTIRE bootstrap script
// as a single Windows process command-line argument, which has a hard
// CreateProcess limit around 32767 characters. Appending this class's P/Invoke
// surface (EnumWindows/DWM/GetWindowLongPtr/etc.) to CSHARP_SOURCE pushed the
// encoded bootstrap from ~27.7k to ~47.7k chars — past the limit — and
// spawn() started failing with ENAMETOOLONG on EVERY helper boot, silently
// breaking not just hover auto-pick but the wheel-injection auto-scroll
// feature too (same shared helper process). Loading this class lazily via a
// normal stdin command (no OS argv-length limit — Add-Type's own C# source is
// only ever a value going through a Node pipe write, not a process argument)
// keeps the -EncodedCommand bootstrap payload at its original, safe size
// regardless of how much hover-only P/Invoke surface this class grows to.
const HOVER_CSHARP_SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class MMHoverHelper {
  public delegate bool EnumWindowsProcDelegate(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProcDelegate lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
  // Two overloads of the same native entry point, distinguished by the "out"
  // parameter's marshalled type — DWMWA_EXTENDED_FRAME_BOUNDS (9) writes a
  // RECT, DWMWA_CLOAKED (14) writes a plain 4-byte int; C# allows overloading
  // DllImport'd externs like any other method as long as the declared
  // signatures differ.
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
  // GetWindowLongPtr is a macro (not a real export) on Win32 headers; the
  // well-known pinvoke.net pattern below picks the correct real export
  // (GetWindowLongPtr on 64-bit processes, GetWindowLong on 32-bit) at
  // runtime via IntPtr.Size, since this helper may in principle run as
  // either depending on the host PowerShell's bitness.
  [DllImport("user32.dll", EntryPoint = "GetWindowLong")] private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")] private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
  private static long GetWindowLongPtr(IntPtr hWnd, int nIndex) {
    if (IntPtr.Size == 8) { return GetWindowLongPtr64(hWnd, nIndex).ToInt64(); }
    return GetWindowLong32(hWnd, nIndex);
  }

  // GetDpiForWindow/GetSystemMetricsForDpi (both Windows 10 1607+) support
  // the GetWindowRect-fallback border correction below -- see its own
  // comment for why this exists. GetSystemMetrics (no DPI param, available
  // on every Windows version) is the last-resort fallback if the
  // per-DPI APIs are themselves unavailable (pre-1607) or throw.
  [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern int GetSystemMetricsForDpi(int nIndex, uint dpi);
  [DllImport("user32.dll")] private static extern int GetSystemMetrics(int nIndex);

  private static int SafeDpiForWindow(IntPtr hWnd) {
    try {
      uint dpi = GetDpiForWindow(hWnd);
      if (dpi > 0) { return (int)dpi; }
    } catch { }
    return 96; // 100% scale -- reasonable default if the per-window DPI query itself fails
  }

  private static int SafeSystemMetric(int nIndex, int dpi) {
    try { return GetSystemMetricsForDpi(nIndex, (uint)dpi); } catch { }
    try { return GetSystemMetrics(nIndex); } catch { }
    return 0;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  public const int GWL_EXSTYLE = -20;
  public const long WS_EX_TOOLWINDOW = 0x00000080;
  public const long WS_EX_NOACTIVATE = 0x08000000;
  public const long WS_EX_TRANSPARENT = 0x00000020;
  public const long WS_EX_LAYERED = 0x00080000;
  public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  public const int DWMWA_CLOAKED = 14;
  public const int SM_CXSIZEFRAME = 32;
  public const int SM_CYSIZEFRAME = 33;
  public const int SM_CXPADDEDBORDER = 92;

  // One-shot top-level window enumeration for the screenshot overlay's
  // "hover to highlight the window under the cursor" feature. EnumWindows
  // visits top-level windows in top-to-bottom z-order (per MSDN, though this
  // is technically an implementation detail Microsoft does not formally
  // guarantee — it is the best available signal short of manually walking
  // GetWindow(hwnd, GW_HWNDNEXT), and is the same assumption already relied
  // on elsewhere for z-order-sensitive hit testing in this codebase), so the
  // output line preserves visitation order verbatim -- the JS caller treats
  // array order as z-order top-to-bottom. "ignoreHwndsCsv" is a comma-
  // separated list of decimal HWNDs to skip outright (typically MechMark's
  // own overlay window(s)), passed as a single PowerShell string argument
  // since the stdin command protocol is one line of text.
  //
  // Filters applied (see this module's JS-side enumTopWindows() doc comment
  // for the caller-facing contract these implement):
  //   - ignoreHwndsCsv membership
  //   - !IsWindowVisible
  //   - IsIconic (minimized)
  //   - DWM-cloaked (DWMWA_CLOAKED != 0) -- catches UWP/suspended-app ghost
  //     windows that are technically "visible" but never actually painted
  //   - WS_EX_TOOLWINDOW + WS_EX_NOACTIVATE together -- utility/overlay
  //     windows not meant to be a normal user-facing target
  //   - WS_EX_LAYERED + WS_EX_TRANSPARENT together -- click-through overlay
  //     layers the user cannot interact with (common on Electron/Chromium
  //     apps, where they can be larger than the real window they shadow)
  //   - class-name blacklist (CEF-OSC-WIDGET / IME / MSCTFIME UI) -- known
  //     always-present system/overlay helper windows with no useful bounds
  //   - degenerate rect (width or height <= 0)
  //
  // Output is a SINGLE line (the stdin/stdout command protocol is strictly
  // one line per response -- see this module's COMMAND PROTOCOL doc banner)
  // of semicolon-separated records, each comma-separated:
  //   "<hwnd>,<x>,<y>,<w>,<h>,<cx>,<cy>,<cw>,<ch>"   -- client rect resolved
  //   "<hwnd>,<x>,<y>,<w>,<h>,-"                      -- client rect unavailable
  // All coordinates are PHYSICAL pixels in global virtual-desktop space (this
  // process is DPI-aware -- MMWheelHelper.EnableDpiAwareness() runs once at
  // bootstrap and applies process-wide, not per-class). An empty result (no
  // qualifying windows) is the empty string, not a lone ";" or similar.
  public static string EnumTopWindows(string ignoreHwndsCsv) {
    // HWNDs whose high bit is set (> 0x7FFFFFFF) sign-extend through
    // long.TryParse/ToInt64() (e.g. 0xFFFF0000 -> -65536), but capture.js's
    // ignore list comes from Buffer.readUInt32LE() -- an unsigned 32-bit
    // value (e.g. 4294901760). Normalizing both sides to unsigned 32-bit via
    // "& 0xFFFFFFFFL" here makes the ignore-list comparison (and the hwnd
    // value emitted to the output string) match regardless of which numeric
    // form the caller/OS happened to produce.
    HashSet<long> ignore = new HashSet<long>();
    if (!string.IsNullOrEmpty(ignoreHwndsCsv)) {
      foreach (string part in ignoreHwndsCsv.Split(',')) {
        long v;
        if (long.TryParse(part.Trim(), out v)) { ignore.Add(v & 0xFFFFFFFFL); }
      }
    }

    StringBuilder sb = new StringBuilder();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      long h = hWnd.ToInt64() & 0xFFFFFFFFL;
      if (ignore.Contains(h)) { return true; }
      if (!IsWindowVisible(hWnd)) { return true; }
      if (IsIconic(hWnd)) { return true; }

      int cloaked = 0;
      int cloakedHr = DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int));
      if (cloakedHr == 0 && cloaked != 0) { return true; }

      long exStyle = GetWindowLongPtr(hWnd, GWL_EXSTYLE);
      if ((exStyle & WS_EX_TOOLWINDOW) != 0 && (exStyle & WS_EX_NOACTIVATE) != 0) { return true; }
      // LAYERED + TRANSPARENT together == a click-through overlay layer
      // (Electron/Chromium apps often park an oversized invisible one above
      // their real window). The user can never click it, so it must never be
      // a hover-pick target -- picking it is exactly the "selection frame
      // larger than the visible window" bug. LAYERED alone is NOT enough to
      // skip (plenty of normal windows are layered).
      if ((exStyle & WS_EX_LAYERED) != 0 && (exStyle & WS_EX_TRANSPARENT) != 0) { return true; }

      StringBuilder clsBuf = new StringBuilder(256);
      GetClassName(hWnd, clsBuf, clsBuf.Capacity);
      string className = clsBuf.ToString();
      if (className == "CEF-OSC-WIDGET" || className == "IME" || className == "MSCTFIME UI") { return true; }

      RECT frame;
      int frameHr = DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out frame, Marshal.SizeOf(typeof(RECT)));
      if (frameHr != 0) {
        if (!GetWindowRect(hWnd, out frame)) { return true; }
        // DWM failed (e.g. desktop composition genuinely unavailable, such as
        // some Remote Desktop sessions without hardware acceleration, or a
        // handful of legacy/non-composited window classes) -- GetWindowRect's
        // rect additionally includes Win10/11's invisible resize-border/
        // click-target padding around ordinary top-level windows, which is
        // exactly what DWMWA_EXTENDED_FRAME_BOUNDS exists to strip out. Left
        // unmitigated, this produces a hover/auto-pick rect ~8-10px too wide
        // on each affected edge at 125% DPI scaling (this module's own
        // empirically-verified real-hardware comparison of GetWindowRect vs.
        // DWMWA_EXTENDED_FRAME_BOUNDS for a normal top-level window found the
        // padding is applied to the LEFT/RIGHT/BOTTOM edges only -- the TOP
        // edge consistently matches between the two APIs with zero
        // adjustment, since the visible title bar/client area starts exactly
        // there). Approximate what DWM would have reported by shrinking
        // those three edges by (SM_CXSIZEFRAME + SM_CXPADDEDBORDER) scaled to
        // this window's own per-monitor DPI via GetSystemMetricsForDpi,
        // rather than leaving the wider raw GetWindowRect bounds in place.
        int dpi = SafeDpiForWindow(hWnd);
        int borderX = SafeSystemMetric(SM_CXSIZEFRAME, dpi) + SafeSystemMetric(SM_CXPADDEDBORDER, dpi);
        int borderY = SafeSystemMetric(SM_CYSIZEFRAME, dpi) + SafeSystemMetric(SM_CXPADDEDBORDER, dpi);
        int adjLeft = frame.Left + borderX;
        int adjRight = frame.Right - borderX;
        int adjBottom = frame.Bottom - borderY;
        // Only apply the correction if it leaves a sane, non-degenerate rect
        // -- an unexpectedly small/borderless window (or a metrics query
        // that returned something implausibly large) must never collapse or
        // invert the rect; falling back to the uncorrected GetWindowRect
        // bounds in that case is strictly safer than emitting garbage.
        if (adjRight > adjLeft && adjBottom > frame.Top) {
          frame.Left = adjLeft;
          frame.Right = adjRight;
          frame.Bottom = adjBottom;
        }
      }
      int w = frame.Right - frame.Left;
      int hgt = frame.Bottom - frame.Top;
      if (w <= 0 || hgt <= 0) { return true; }

      string clientPart = "-";
      RECT clientRect;
      if (GetClientRect(hWnd, out clientRect)) {
        POINT topLeft;
        topLeft.X = clientRect.Left;
        topLeft.Y = clientRect.Top;
        if (ClientToScreen(hWnd, ref topLeft)) {
          int cw = clientRect.Right - clientRect.Left;
          int ch = clientRect.Bottom - clientRect.Top;
          clientPart = topLeft.X + "," + topLeft.Y + "," + cw + "," + ch;
        }
      }

      if (sb.Length > 0) { sb.Append(';'); }
      sb.Append(h).Append(',').Append(frame.Left).Append(',').Append(frame.Top).Append(',').Append(w).Append(',').Append(hgt).Append(',').Append(clientPart);
      return true;
    }, IntPtr.Zero);

    return sb.ToString();
  }
}
`;

// The FULL script handed to PowerShell via -EncodedCommand: Add-Type the
// helper class, enable DPI awareness, signal readiness, then hand off to an
// explicit read-eval loop over Console.In for every command that follows on
// stdin (see the ARCHITECTURE note in the module doc banner for why this
// loop — not PowerShell's own `-Command -` stdin reader — owns command
// dispatch for the rest of the process's life). $ProgressPreference is
// silenced first so Add-Type's one-time "preparing module for first use"
// progress record doesn't add noise to the child's stderr stream.
function bootstrapScript() {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "Add-Type @'",
    CSHARP_SOURCE,
    "'@",
    'try { [MMWheelHelper]::EnableDpiAwareness() } catch { }',
    "Write-Output 'MECHMARK_WHEEL_READY'",
    'while ($true) {',
    '  $line = [Console]::In.ReadLine()',
    '  if ($line -eq $null) { break }',
    '  Invoke-Expression $line',
    '}',
  ].join('\n');
}

/** Base64/UTF-16LE-encode a script for powershell.exe's -EncodedCommand. */
function encodeCommand(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Route one parsed stdout line from the helper to its pending Promise. */
function handleLine(line) {
  if (!line) return;
  if (line === 'MECHMARK_WHEEL_READY') {
    const entry = pending.get('__boot__');
    pending.delete('__boot__');
    if (entry) entry.resolve();
    return;
  }
  const ok = /^OK:(\d+)$/.exec(line);
  if (ok) {
    const entry = pending.get(ok[1]);
    pending.delete(ok[1]);
    if (entry) entry.resolve();
    return;
  }
  const err = /^ERR:(\d+):([\s\S]*)$/.exec(line);
  if (err) {
    const entry = pending.get(err[1]);
    pending.delete(err[1]);
    if (entry) entry.reject(new Error(err[2]));
    return;
  }
  // VAL:<id>:<value> — the counterpart protocol line sendQuery() expects,
  // used by the value-returning PostMessage-route primitives (resolveWindowAt/
  // isWindowValid/getWindowTitle) where a plain OK/ERR marker isn't enough:
  // the caller needs the actual PowerShell expression result back, not just
  // success/failure. See sendQuery()'s own doc comment.
  const val = /^VAL:(\d+):([\s\S]*)$/.exec(line);
  if (val) {
    const entry = pending.get(val[1]);
    pending.delete(val[1]);
    if (entry) entry.resolve(val[2]);
    return;
  }
  // Anything else (stray PowerShell warnings/progress writes to stdout,
  // etc.) is not part of our protocol — ignore rather than mis-route it.
}

/** Spawn a fresh helper process and kick off its bootstrap handshake. */
function start() {
  dbg('spawning helper process');
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NoLogo', '-NonInteractive', '-EncodedCommand', encodeCommand(bootstrapScript())],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  proc = child;
  dbg(`spawned pid=${child.pid}`);

  // Writes racing an already-dead/dying pipe (helper killed externally,
  // crashed, etc.) surface as an async 'error' event on the stream, not a
  // synchronous throw from .write() — an unhandled 'error' event on a
  // Node stream crashes the whole host process. The corresponding
  // sendCommand() call is already covered: its pending entry gets rejected
  // by the 'exit' handler below (or times out) regardless of whether this
  // write silently no-ops.
  child.stdin.on('error', () => { /* surfaced via 'exit' below or a timeout */ });

  let outBuf = '';
  child.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx).replace(/\r$/, '');
      outBuf = outBuf.slice(idx + 1);
      handleLine(line);
    }
  });

  let errBuf = '';
  child.stderr.on('data', (chunk) => {
    errBuf += chunk.toString('utf8');
    if (errBuf.length > 4000) errBuf = errBuf.slice(-4000); // bounded, diagnostics-only
  });

  child.on('error', (spawnErr) => {
    dbg(`spawn error: ${spawnErr && spawnErr.message}`);
    const entry = pending.get('__boot__');
    if (entry) { pending.delete('__boot__'); entry.reject(spawnErr); }
  });

  child.on('exit', (code, signal) => {
    const intentional = !!child.__mechmarkIntentionalExit;
    if (proc === child) { proc = null; bootPromise = null; }
    const failure = new Error(
      `wheel-inject: helper process exited (code=${code} signal=${signal})` +
        (errBuf ? ` stderr: ${errBuf.slice(-500)}` : ''),
    );
    for (const [, entry] of pending) entry.reject(failure);
    pending.clear();
    if (!intentional) {
      if (autoRestartUsed) {
        // Second unexpected exit in a row: stop auto-restarting to avoid a
        // crash loop. shutdown() clears this so a caller can force a clean
        // retry (e.g. at the start of a brand-new scroll session).
        permanentlyFailed = true;
      } else {
        autoRestartUsed = true; // the NEXT ensureStarted() call gets one fresh restart
      }
    }
    dbg(`helper exited code=${code} signal=${signal} intentional=${intentional} autoRestartUsed=${autoRestartUsed} permanentlyFailed=${permanentlyFailed}`);
  });

  // No stdin write here: the bootstrap (Add-Type + DPI awareness + the
  // 'MECHMARK_WHEEL_READY' marker + the command ReadLine loop) is already
  // running as the process's -EncodedCommand payload (see start()'s spawn
  // call) — we just wait for its readiness marker to arrive on stdout.
  const boot = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete('__boot__');
      reject(new Error('wheel-inject: helper process did not become ready within 5s'));
    }, 5000);
    pending.set('__boot__', {
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
  });
  boot.then(
    () => { autoRestartUsed = false; dbg('helper ready (boot handshake ok)'); },
    (err) => { dbg(`helper boot failed: ${err && err.message}`); },
  );

  bootPromise = boot;
  return boot;
}

/** Ensure a booted helper process exists; returns its boot Promise. */
function ensureStarted() {
  if (permanentlyFailed) {
    dbg('ensureStarted rejected: permanentlyFailed (call shutdown() to reset)');
    return Promise.reject(
      new Error('wheel-inject: helper process failed twice in a row; call shutdown() to reset before retrying'),
    );
  }
  if (proc && bootPromise) return bootPromise;
  return start();
}

/**
 * Run one PowerShell expression on the helper process and await its
 * OK/ERR marker. `expr` must be a single PowerShell expression/statement
 * (no embedded newlines) — it is wrapped in try/catch with a correlated
 * marker internally.
 */
async function sendCommand(expr, timeoutMs = 3000) {
  await ensureStarted();
  const child = proc;
  if (!child) throw new Error('wheel-inject: helper process unavailable after boot');
  const id = String(nextId++);
  dbg(`send id=${id} expr=${expr}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      dbg(`timeout id=${id} expr=${expr}`);
      reject(new Error(`wheel-inject: command timed out (id=${id}): ${expr}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: () => { clearTimeout(timer); dbg(`ok id=${id}`); resolve(); },
      reject: (e) => { clearTimeout(timer); dbg(`err id=${id} message=${e && e.message}`); reject(e); },
    });
    const line = `try { ${expr} | Out-Null; Write-Output 'OK:${id}' } catch { Write-Output ('ERR:${id}:' + $_.Exception.Message) }`;
    try {
      child.stdin.write(line + '\n');
    } catch (writeErr) {
      clearTimeout(timer);
      pending.delete(id);
      dbg(`write failed id=${id} error=${writeErr && writeErr.message}`);
      reject(writeErr);
    }
  });
}

/**
 * Run one PowerShell EXPRESSION (not statement — must produce a value) on the
 * helper process and resolve with that value's raw string form (whatever
 * PowerShell's automatic ToString()/string-concatenation gives it — the
 * caller is responsible for parsing it back into a number/bool as needed).
 * Counterpart to sendCommand() above, which only ever resolves/rejects with
 * no payload; this exists purely because resolveWindowAt()/isWindowValid()/
 * getWindowTitle() need an actual return value out of the helper process, not
 * just an OK/ERR marker. Uses a distinct 'VAL:<id>:<value>' stdout marker
 * (see handleLine()) so it cannot collide with sendCommand()'s 'OK:<id>'
 * protocol on the same shared stdout stream / pending map.
 */
async function sendQuery(expr, timeoutMs = 3000) {
  await ensureStarted();
  const child = proc;
  if (!child) throw new Error('wheel-inject: helper process unavailable after boot');
  const id = String(nextId++);
  dbg(`query id=${id} expr=${expr}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      dbg(`query timeout id=${id} expr=${expr}`);
      reject(new Error(`wheel-inject: query timed out (id=${id}): ${expr}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); dbg(`val id=${id} value=${v}`); resolve(v); },
      reject: (e) => { clearTimeout(timer); dbg(`err id=${id} message=${e && e.message}`); reject(e); },
    });
    const line = `try { $__r = ${expr}; Write-Output ('VAL:${id}:' + $__r) } catch { Write-Output ('ERR:${id}:' + $_.Exception.Message) }`;
    try {
      child.stdin.write(line + '\n');
    } catch (writeErr) {
      clearTimeout(timer);
      pending.delete(id);
      dbg(`write failed id=${id} error=${writeErr && writeErr.message}`);
      reject(writeErr);
    }
  });
}

/**
 * Resolve the HWND at a PHYSICAL/DEVICE screen point via WindowFromPoint —
 * the standard OS-level "what window is here" hit test, expected to skip
 * this module's own WS_EX_TRANSPARENT click-through capture overlay (see the
 * POSTMESSAGE ROUTE section of the module doc banner). Returns 0 if no
 * window is found at that point (should not normally happen on a populated
 * desktop, but callers must treat 0 as "unresolved", not a valid handle).
 */
export async function resolveWindowAt(x, y) {
  const xi = Math.round(Number(x));
  const yi = Math.round(Number(y));
  if (!Number.isFinite(xi) || !Number.isFinite(yi)) {
    throw new Error(`wheel-inject: resolveWindowAt requires finite coordinates, got (${x}, ${y})`);
  }
  const raw = await sendQuery(`[MMWheelHelper]::ResolveWindowAt(${xi}, ${yi})`);
  const hwnd = Number(raw);
  if (!Number.isFinite(hwnd)) {
    throw new Error(`wheel-inject: resolveWindowAt got a non-numeric result: ${JSON.stringify(raw)}`);
  }
  return hwnd;
}

/** True if `hwnd` still refers to a live window (IsWindow). */
export async function isWindowValid(hwnd) {
  const h = Math.trunc(Number(hwnd));
  if (!Number.isFinite(h) || h === 0) return false;
  const raw = await sendQuery(`[MMWheelHelper]::IsWindowValid(${h})`);
  return raw === 'True';
}

/** Diagnostics only: hwnd's window title (GetWindowText), or '' if unavailable. */
export async function getWindowTitle(hwnd) {
  const h = Math.trunc(Number(hwnd));
  if (!Number.isFinite(h) || h === 0) return '';
  const raw = await sendQuery(`[MMWheelHelper]::GetWindowTitle(${h})`);
  return raw == null ? '' : String(raw);
}

// Base64/UTF-16LE-decoded on the PowerShell side via
// [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(...)) — see
// ensureHoverHelperLoaded() below. UTF-8 (not UTF-16LE like -EncodedCommand)
// because this goes through Add-Type's -TypeDefinition, which just wants a
// plain .NET string; UTF-8 keeps the base64 payload ~33% smaller for the same
// source, and there's no OS argv-length constraint here to have motivated
// UTF-16LE in the first place (that was specifically -EncodedCommand's own
// convention for powershell.exe's command-line parsing).
let hoverHelperB64 = null;
function getHoverHelperB64() {
  if (hoverHelperB64 == null) {
    hoverHelperB64 = Buffer.from(HOVER_CSHARP_SOURCE, 'utf8').toString('base64');
  }
  return hoverHelperB64;
}

// Tracks whether MMHoverHelper has been Add-Type'd onto the CURRENTLY
// RUNNING helper process (`proc`) — a fresh helper process (first boot, or a
// restart after a crash) has a brand-new AppDomain with no types beyond
// MMWheelHelper (the one baked into the -EncodedCommand bootstrap), so this
// must be tracked per-process, not as a one-time module-level flag. Stashed
// directly on the child_process object so it can never point at a stale/
// already-replaced `proc`.
async function ensureHoverHelperLoaded() {
  await ensureStarted();
  const child = proc;
  if (!child) throw new Error('wheel-inject: helper process unavailable after boot');
  if (child.__mmHoverLoaded) return;
  if (!child.__mmHoverLoadPromise) {
    // Single-line by construction (base64 has no embedded newlines/quotes),
    // satisfying sendCommand()'s "expr must be one line" contract the same
    // way every other command here does — see the module doc banner's
    // COMMAND PROTOCOL section and PROCESS ARCHITECTURE note for why a
    // multi-line here-string Add-Type payload sent over stdin is NOT safe to
    // use instead (empirically hangs the older `-Command -` reader; this
    // helper's own ReadLine loop sidesteps that, but there is no reason to
    // reintroduce a multi-line stdin payload when a single base64 token works
    // just as well and is trivially provably "one line").
    const expr = `Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${getHoverHelperB64()}')))`;
    child.__mmHoverLoadPromise = sendCommand(expr, 5000).then(
      () => { child.__mmHoverLoaded = true; },
      (err) => { child.__mmHoverLoadPromise = null; throw err; }, // allow a retry on the next call
    );
  }
  await child.__mmHoverLoadPromise;
}

/**
 * One-shot enumeration of all qualifying top-level windows, for the
 * screenshot overlay's "hover to auto-highlight the window under the
 * cursor" feature. Returns an array (top-to-bottom z-order, matching
 * EnumWindows' own visitation order) of
 *   { hwnd: number, rect: {x,y,w,h}, client: {x,y,w,h} | null }
 * where `rect`/`client` are PHYSICAL pixels in global virtual-desktop
 * coordinates. `client` is null when the helper could not resolve the
 * window's client-area screen bounds (GetClientRect/ClientToScreen
 * failure) — the caller should fall back to `rect` in that case.
 *
 * Filtering (invisible/minimized/cloaked/tool-window/blacklisted-class/
 * degenerate-rect windows, and any hwnd in `ignoreHwnds`) happens entirely
 * on the C# side — see EnumTopWindows' own doc comment in HOVER_CSHARP_SOURCE
 * above for the exact rules. No occlusion/z-order culling is done here or
 * on the C# side; callers that need "topmost window at a point" semantics
 * should derive that themselves from the returned z-order.
 *
 * Like resolveWindowAt()/isWindowValid()/getWindowTitle() (the other
 * value-returning primitives in this module), this follows the existing
 * convention of NOT swallowing errors: if the helper process is unavailable,
 * crashes, or the command times out, the returned Promise REJECTS (same as
 * sendQuery()'s own failure modes) rather than silently resolving to `[]`.
 * Callers that want "best-effort, never throws" behavior should wrap this
 * call in their own try/catch.
 */
export async function enumTopWindows(ignoreHwnds = []) {
  await ensureHoverHelperLoaded();
  const ignoreCsv = (Array.isArray(ignoreHwnds) ? ignoreHwnds : [])
    .map((h) => Math.trunc(Number(h)))
    .filter((h) => Number.isFinite(h) && h !== 0)
    .join(',');
  const raw = await sendQuery(`[MMHoverHelper]::EnumTopWindows('${ignoreCsv}')`);
  const text = raw == null ? '' : String(raw);
  if (!text) return [];
  const out = [];
  for (const rec of text.split(';')) {
    if (!rec) continue;
    const fields = rec.split(',');
    if (fields.length < 6) continue; // malformed record — skip rather than throw
    const hwnd = Number(fields[0]);
    const x = Number(fields[1]);
    const y = Number(fields[2]);
    const w = Number(fields[3]);
    const h = Number(fields[4]);
    if (![hwnd, x, y, w, h].every(Number.isFinite)) continue;
    let client = null;
    if (fields.length >= 9 && fields[5] !== '-') {
      const cx = Number(fields[5]);
      const cy = Number(fields[6]);
      const cw = Number(fields[7]);
      const ch = Number(fields[8]);
      if ([cx, cy, cw, ch].every(Number.isFinite)) client = { x: cx, y: cy, w: cw, h: ch };
    }
    out.push({ hwnd, rect: { x, y, w, h }, client });
  }
  return out;
}

/**
 * Post a native WM_MOUSEWHEEL directly to `hwnd`'s message queue via
 * PostMessage — NO cursor movement (unlike wheelTick(), which requires a
 * prior moveCursor() and drives the REAL OS cursor). `x`/`y` are
 * PHYSICAL/DEVICE screen coordinates baked into the message's lParam (the
 * coordinates the target reads to decide what's "under" the wheel event);
 * `notches` follows the SAME sign convention as wheelTick() (negative scrolls
 * down/forward — see the WHEEL SIGN CONVENTION note above). This is the
 * default auto-scroll primitive as of the cursor-hijacking fix — see the
 * POSTMESSAGE ROUTE section of the module doc banner for the full
 * rationale/known-limitations discussion.
 */
export async function postWheel(hwnd, notches, x, y) {
  const h = Math.trunc(Number(hwnd));
  const n = Math.trunc(Number(notches));
  const xi = Math.round(Number(x));
  const yi = Math.round(Number(y));
  if (!Number.isFinite(h) || h === 0) {
    throw new Error(`wheel-inject: postWheel requires a valid hwnd, got ${hwnd}`);
  }
  if (!Number.isFinite(n) || n === 0) {
    throw new Error(`wheel-inject: postWheel requires a nonzero finite notch count, got ${notches}`);
  }
  if (!Number.isFinite(xi) || !Number.isFinite(yi)) {
    throw new Error(`wheel-inject: postWheel requires finite coordinates, got (${x}, ${y})`);
  }
  await sendCommand(`[MMWheelHelper]::PostWheel(${h}, ${n}, ${xi}, ${yi})`);
}

/**
 * Move the OS cursor to a PHYSICAL/DEVICE screen pixel. See the module doc
 * banner above for the coordinate-space contract (use Electron's
 * `screen.dipToScreenPoint()` on the caller side to get here from DIP).
 */
export async function moveCursor(x, y) {
  const xi = Math.round(Number(x));
  const yi = Math.round(Number(y));
  if (!Number.isFinite(xi) || !Number.isFinite(yi)) {
    throw new Error(`wheel-inject: moveCursor requires finite coordinates, got (${x}, ${y})`);
  }
  await sendCommand(`[MMWheelHelper]::SetCursorPos(${xi}, ${yi})`);
}

/**
 * Inject a native mouse-wheel event at the CURRENT OS cursor position
 * (call moveCursor() first). `notches` may be positive or negative — see
 * the WHEEL SIGN CONVENTION note in the module doc banner (negative scrolls
 * down/forward, the usual long-screenshot direction).
 */
export async function wheelTick(notches) {
  const n = Math.trunc(Number(notches));
  if (!Number.isFinite(n)) {
    throw new Error(`wheel-inject: wheelTick requires a finite notch count, got ${notches}`);
  }
  if (n === 0) return;
  await sendCommand(`[MMWheelHelper]::SendWheel(${n})`);
}

/**
 * FALLBACK COMPROMISE PRIMITIVE — added after an experiment (isolated Edge
 * instance, CDP-verified window.scrollY) found NO "don't move the cursor"
 * injection route Chromium/Edge actually acts on: PostMessage/SendMessage/
 * SendMessageTimeout(WM_MOUSEWHEEL) to the top-level hwnd, to the
 * Chrome_RenderWidgetHostHWND child (found via EnumChildWindows — note this
 * child is created LAZILY by Chromium and is absent until some other event
 * triggers it), and to the deepest child resolved via repeated
 * RealChildWindowFromPoint drill-down, all reported success but produced
 * ZERO scrollY change over 3 ticks each. PostMessage'd WM_KEYDOWN/WM_KEYUP
 * VK_NEXT (PageDown) to those same targets, with and without a preceding
 * SetForegroundWindow (which itself was rejected by Windows' foreground-lock
 * restrictions for a background-launched process), also produced zero
 * effect — Chromium's key-input path evidently requires real OS focus, not
 * just message delivery. A quick UI Automation IScrollProvider probe found
 * no ScrollPattern-capable element reachable from the top window within a
 * bounded tree walk (Chromium's DOM-derived accessibility tree is populated
 * lazily per-element and the web-content pane never expanded in the probe),
 * confirming that route is high-cost/uncertain rather than a quick win.
 *
 * So: this is the documented compromise instead — move the REAL cursor to
 * the anchor, inject one native SendInput wheel tick, then immediately move
 * the cursor back to wherever it was before, all inside a SINGLE Win32/C#
 * call (see WheelTickPreservingCursor in the helper class above) so the
 * visible excursion is only as long as three synchronous Win32 calls take
 * natively — no round-trip latency to this JS module or back in between
 * them. The cursor still visibly flickers to the anchor and back on every
 * tick (this is NOT equivalent to the zero-cursor-movement PostMessage route
 * this module's docs elsewhere describe as the ideal), but it no longer
 * leaves the OS cursor stranded at the anchor for the rest of the capture
 * session the way the plain moveCursor()+wheelTick() legacy sequence did.
 * `x`/`y` are PHYSICAL/DEVICE screen coordinates (same space as
 * moveCursor()/wheelTick() — see the module doc banner's COORDINATE SPACE
 * section). `notches` follows the same sign convention as wheelTick().
 */
export async function wheelTickPreservingCursor(notches, x, y) {
  const n = Math.trunc(Number(notches));
  const xi = Math.round(Number(x));
  const yi = Math.round(Number(y));
  if (!Number.isFinite(n) || n === 0) {
    throw new Error(`wheel-inject: wheelTickPreservingCursor requires a nonzero finite notch count, got ${notches}`);
  }
  if (!Number.isFinite(xi) || !Number.isFinite(yi)) {
    throw new Error(`wheel-inject: wheelTickPreservingCursor requires finite coordinates, got (${x}, ${y})`);
  }
  await sendCommand(`[MMWheelHelper]::WheelTickPreservingCursor(${n}, ${xi}, ${yi})`);
}

/**
 * Cut a small rectangular hole out of `hwnd`'s window region so that window
 * is genuinely absent (not just click-through) at that PHYSICAL/DEVICE-pixel
 * rect — see PunchHole's own C# comment above for the full root-cause
 * rationale (WM_MOUSEWHEEL does not respect WS_EX_TRANSPARENT click-through
 * the way mouse clicks do). `hwnd` is a plain number (see capture.js's usage
 * — BrowserWindow.getNativeWindowHandle() read as a little-endian uint32).
 * Callers MUST pair this with a later clearHole(hwnd) (ideally in a
 * try/finally) — otherwise the hole becomes a permanent dead zone in a
 * pooled, reused overlay window.
 */
export async function punchHole(hwnd, rect) {
  const h = Math.trunc(Number(hwnd));
  const l = Math.round(Number(rect.left));
  const t = Math.round(Number(rect.top));
  const r = Math.round(Number(rect.right));
  const b = Math.round(Number(rect.bottom));
  if (!Number.isFinite(h) || h === 0) {
    throw new Error(`wheel-inject: punchHole requires a valid hwnd, got ${hwnd}`);
  }
  await sendCommand(`[MMWheelHelper]::PunchHole([IntPtr]${h}, ${l}, ${t}, ${r}, ${b})`);
}

/** Restore `hwnd`'s normal full-rectangle region after punchHole(). */
export async function clearHole(hwnd) {
  const h = Math.trunc(Number(hwnd));
  if (!Number.isFinite(h) || h === 0) {
    throw new Error(`wheel-inject: clearHole requires a valid hwnd, got ${hwnd}`);
  }
  await sendCommand(`[MMWheelHelper]::ClearHole([IntPtr]${h})`);
}

/**
 * Pure helper: DIP -> device pixel conversion using a single scale factor.
 * NOT used internally (moveCursor/wheelTick always take device px already),
 * and NOT recommended for multi-monitor layouts (see the module doc banner
 * — prefer Electron's own `screen.dipToScreenPoint()` there). Exposed only
 * for simple single-display callers/tests that don't have access to
 * Electron's `screen` module.
 */
export function dipToDevice(xDip, yDip, scaleFactor) {
  const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  return { x: Math.round(xDip * sf), y: Math.round(yDip * sf) };
}

/**
 * Tear down the current helper process, if any. Safe to call when nothing
 * is running (no-op). Rejects any in-flight commands. Resets the
 * crash-tracking state (autoRestartUsed/permanentlyFailed) so the NEXT
 * moveCursor()/wheelTick() call starts a fully fresh process regardless of
 * prior crash history.
 */
export function shutdown() {
  dbg(`shutdown() called (had process: ${!!proc})`);
  const child = proc;
  proc = null;
  bootPromise = null;
  permanentlyFailed = false;
  autoRestartUsed = false;

  for (const [, entry] of pending) entry.reject(new Error('wheel-inject: shutdown() called'));
  pending.clear();

  if (child && !child.killed) {
    child.__mechmarkIntentionalExit = true;
    try { child.stdin.end(); } catch { /* best-effort */ }
    try { child.kill(); } catch { /* best-effort */ }
  }
}

/** Diagnostics only: true if a helper process is currently alive. */
export function isRunning() {
  return !!(proc && !proc.killed);
}
