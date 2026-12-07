# Same as capture-sample.ps1, but with a picture + a line grouped together,
# to see how PowerPoint stores a:pic and a group inside Art::GVML.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$out = Join-Path $PSScriptRoot 'sample'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$png = Join-Path $out 'tiny.png'
$bmp = New-Object System.Drawing.Bitmap 40, 30
$g = [System.Drawing.Graphics]::FromImage($bmp); $g.Clear([System.Drawing.Color]::LightSkyBlue); $g.Dispose()
$bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()

$ppt = New-Object -ComObject PowerPoint.Application
$pres = $ppt.Presentations.Add(0)
$slide = $pres.Slides.Add(1, 12)
$s = $slide.Shapes
$pic = $s.AddPicture($png, 0, -1, 50, 50, 300, 225)
$line = $s.AddLine(60, 60, 200, 150)
$line.Line.EndArrowheadStyle = 2
$grp = $s.Range(@($pic.Name, $line.Name)).Group()
$grp.Copy()
Start-Sleep -Milliseconds 800
$data = [System.Windows.Forms.Clipboard]::GetDataObject()
$ms = $data.GetData('Art::GVML ClipFormat')
[IO.File]::WriteAllBytes((Join-Path $out 'gvml-pic.zip'), $ms.ToArray())
"saved $($ms.Length) bytes"
$pres.Close()
$ppt.Quit()
