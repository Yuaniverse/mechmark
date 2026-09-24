$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class CaptureDpiProbe {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
'@
[void][CaptureDpiProbe]::SetProcessDpiAwarenessContext([IntPtr](-4))
foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
  $r = $screen.Bounds
  $b = New-Object System.Drawing.Bitmap($r.Width, $r.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($b)
  try {
    for ($i=0; $i -lt 4; $i++) {
      $timer = [Diagnostics.Stopwatch]::StartNew()
      $g.CopyFromScreen($r.X, $r.Y, 0, 0, $r.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
      $timer.Stop()
      Write-Output ("GDI screen={0} bounds={1} run={2} ms={3}" -f $screen.DeviceName, $r, $i, $timer.ElapsedMilliseconds)
    }
  } finally { $g.Dispose(); $b.Dispose() }
}
