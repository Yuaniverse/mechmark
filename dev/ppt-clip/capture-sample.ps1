# Copies a few shapes inside PowerPoint (via COM) and dumps the clipboard
# formats PowerPoint writes, so we can mirror the real Art::GVML package.
# Run with Windows PowerShell 5.1 (STA by default).
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$out = Join-Path $PSScriptRoot 'sample'
New-Item -ItemType Directory -Force -Path $out | Out-Null

$ppt = New-Object -ComObject PowerPoint.Application
$pres = $ppt.Presentations.Add(0)   # no window
$slide = $pres.Slides.Add(1, 12)     # ppLayoutBlank
$s = $slide.Shapes
$line = $s.AddLine(50, 50, 250, 120)
$line.Line.EndArrowheadStyle = 2     # msoArrowheadTriangle
$line.Line.ForeColor.RGB = 255       # red (BGR)
$line.Line.Weight = 2
$rect = $s.AddShape(1, 300, 50, 120, 80)
$rect.Fill.Visible = 0
$rect.Line.ForeColor.RGB = 255
$tb = $s.AddTextbox(1, 50, 200, 200, 40)
$tb.TextFrame.TextRange.Text = 'Hello 測試'
$ff = $s.BuildFreeform(0, 300, 200)
$ff.AddNodes(0, 0, 350, 260)
$ff.AddNodes(0, 0, 400, 210)
$free = $ff.ConvertToShape()
$names = @($line.Name, $rect.Name, $tb.Name, $free.Name)
$s.Range($names).Copy()
Start-Sleep -Milliseconds 800

$data = [System.Windows.Forms.Clipboard]::GetDataObject()
$fmts = $data.GetFormats()
"formats: " + ($fmts -join ' | ')
foreach ($f in $fmts) {
  if ($f -like '*GVML*') {
    $ms = $data.GetData($f)
    $bytes = $ms.ToArray()
    [IO.File]::WriteAllBytes((Join-Path $out 'gvml.zip'), $bytes)
    "saved $f : $($bytes.Length) bytes"
  }
}
$pres.Close()
$ppt.Quit()
