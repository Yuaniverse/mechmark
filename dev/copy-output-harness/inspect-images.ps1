Add-Type -AssemblyName System.Drawing
$paths = @(
  'D:\OneDrive - WNC Corporation\桌面\未命名.png',
  'C:\Users\24003352\.orion\sessions\session_1790157624489_yibpzt6cj\uploads\orion-screenshot-clipboard-1790212490456-p3ho97.png'
)
$rows = @()
foreach ($p in $paths) {
  $f = Get-Item -LiteralPath $p
  $img = [System.Drawing.Image]::FromFile($p)
  $rows += [pscustomobject]@{
    Path = $p
    Bytes = $f.Length
    MB10 = [math]::Round($f.Length / 1000000, 3)
    MiB = [math]::Round($f.Length / 1MB, 3)
    Width = $img.Width
    Height = $img.Height
    RawFormat = $img.RawFormat.ToString()
    PixelFormat = $img.PixelFormat.ToString()
  }
  $img.Dispose()
}
$rows | ConvertTo-Json -Depth 3
