param(
  [Parameter(Mandatory=$true)][string]$Needle,
  [switch]$Move,
  [int]$X = 0, [int]$Y = 0, [int]$W = 1600, [int]$H = 950
)
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public class WinEnum2 {
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int W, int H, bool repaint);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  delegate bool EnumWindowsProc(IntPtr h, IntPtr lp);
  public static List<string> Found = new List<string>();
  public static List<IntPtr> Handles = new List<IntPtr>();
  public static void Run(string needle) {
    Found.Clear(); Handles.Clear();
    EnumWindows((h, lp) => {
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      var t = sb.ToString();
      if (t.Length > 0 && t.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) {
        Found.Add(h.ToString() + " | visible=" + IsWindowVisible(h) + " | " + t);
        Handles.Add(h);
      }
      return true;
    }, IntPtr.Zero);
  }
}
'@
[WinEnum2]::Run($Needle)
[WinEnum2]::Found
if ($Move -and [WinEnum2]::Handles.Count -gt 0) {
  $h = [WinEnum2]::Handles[0]
  [WinEnum2]::ShowWindow($h, 9) | Out-Null
  [WinEnum2]::MoveWindow($h, $X, $Y, $W, $H, $true) | Out-Null
  [WinEnum2]::SetForegroundWindow($h) | Out-Null
  Write-Output "RESTORED_AND_MOVED handle=$h"
}
