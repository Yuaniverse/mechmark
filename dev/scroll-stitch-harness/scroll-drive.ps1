param(
  [int]$CursorX = 760,       # device px — where the (real) cursor sits while wheel-scrolling
  [int]$CursorY = 500,
  [int]$Ticks = 24,          # total wheel notches
  [int]$NotchesPerStep = 2,  # notches per burst
  [int]$DelayMs = 400        # pause between bursts (a human-ish scroll pace)
)
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Wheel {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, IntPtr dwExtraInfo);
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
}
'@
[Wheel]::SetCursorPos($CursorX, $CursorY) | Out-Null
Start-Sleep -Milliseconds 600
$sent = 0
while ($sent -lt $Ticks) {
  for ($i = 0; $i -lt $NotchesPerStep; $i++) {
    [Wheel]::mouse_event([Wheel]::MOUSEEVENTF_WHEEL, 0, 0, -120, [IntPtr]::Zero)
  }
  $sent += $NotchesPerStep
  Start-Sleep -Milliseconds $DelayMs
}
Write-Output "SCROLLED $sent notches at ($CursorX,$CursorY)"
