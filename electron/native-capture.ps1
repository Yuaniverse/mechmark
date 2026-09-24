# On-demand screenshot helper. Reads rectangles from stdin; writes BGRA frames
# to stdout. Never writes screenshots to disk or captures while idle.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
public static class MechMarkScreenCapture {
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
  [DllImport("gdi32.dll", SetLastError=true)] static extern bool BitBlt(IntPtr target, int x, int y, int w, int h, IntPtr source, int sx, int sy, uint flags);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
  public static void Init() {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    SetThreadDpiAwarenessContext(new IntPtr(-4));
  }
  public static byte[] Grab(int x, int y, int w, int h) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    if (w < 1 || h < 1 || w > 16384 || h > 16384 || (long)w*h > 64000000)
      throw new ArgumentException("Invalid capture size");
    using (var bitmap = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
      using (var graphics = Graphics.FromImage(bitmap)) {
        IntPtr source = GetDC(IntPtr.Zero);
        if (source == IntPtr.Zero) throw new InvalidOperationException("Desktop DC unavailable");
        IntPtr target = IntPtr.Zero;
        try {
          target = graphics.GetHdc();
          if (!BitBlt(target, 0, 0, w, h, source, x, y, 0x40CC0020))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        } finally {
          if (target != IntPtr.Zero) graphics.ReleaseHdc(target);
          ReleaseDC(IntPtr.Zero, source);
        }
      }
      var data = bitmap.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
      try {
        var bytes = new byte[checked(w*h*4)];
        for (int row = 0; row < h; row++)
          Marshal.Copy(IntPtr.Add(data.Scan0, row * data.Stride), bytes, row*w*4, w*4);
        // GDI screen pixels do not define alpha. nativeImage needs opaque BGRA.
        for (int i = 3; i < bytes.Length; i += 4) bytes[i] = 255;
        return bytes;
      } finally { bitmap.UnlockBits(data); }
    }
  }
}
'@
[MechMarkScreenCapture]::Init()
$output = [Console]::OpenStandardOutput()
$writer = New-Object System.IO.BinaryWriter($output)
try {
  while ($null -ne ($line = [Console]::ReadLine())) {
    try {
      $request = ConvertFrom-Json -InputObject $line
      $rects = @($request.rects)
      if ($rects.Count -lt 1 -or $rects.Count -gt 16) { throw 'Invalid display count' }
      $frames = New-Object 'System.Collections.Generic.List[byte[]]'
      $meta = @()
      [long]$total = 0
      foreach ($rect in $rects) {
        $total += [long]$rect.width * [long]$rect.height * 4
        if ($total -gt 268435456) { throw 'Capture too large' }
        $bytes = [MechMarkScreenCapture]::Grab([int]$rect.x, [int]$rect.y, [int]$rect.width, [int]$rect.height)
        $frames.Add($bytes)
        $meta += @{ width = [int]$rect.width; height = [int]$rect.height; length = $bytes.Length }
      }
      $json = ConvertTo-Json -Compress -Depth 4 -InputObject @{ ok = $true; frames = @($meta) }
      $header = [Text.Encoding]::UTF8.GetBytes($json)
      $writer.Write([int]$header.Length)
      $writer.Write($header)
      foreach ($bytes in $frames) { $writer.Write($bytes) }
      $writer.Flush()
      $frames.Clear(); $bytes = $null
    } catch {
      $json = ConvertTo-Json -Compress -InputObject @{ ok = $false; error = $_.Exception.Message }
      $header = [Text.Encoding]::UTF8.GetBytes($json)
      $writer.Write([int]$header.Length); $writer.Write($header); $writer.Flush()
    }
  }
} finally { $writer.Dispose(); $output.Dispose() }
