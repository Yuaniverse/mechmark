# Pastes clipboard content into a hidden PowerPoint slide and reports what came
# in (shape types, text, arrowheads). Optional -GvmlZip puts that file on the
# clipboard first as "Art::GVML ClipFormat" (only that format).
# Optional -SavePptx keeps the slide so a person can open and look at it.
param([string]$GvmlZip, [string]$SavePptx)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
if ($GvmlZip) {
  $bytes = [IO.File]::ReadAllBytes((Resolve-Path $GvmlZip))
  $dobj = New-Object System.Windows.Forms.DataObject
  $dobj.SetData('Art::GVML ClipFormat', (New-Object IO.MemoryStream(,$bytes)))
  [System.Windows.Forms.Clipboard]::SetDataObject($dobj, $true)
}
'clipboard formats: ' + ([System.Windows.Forms.Clipboard]::GetDataObject().GetFormats() -join ' | ')

$ppt = New-Object -ComObject PowerPoint.Application
$pres = $ppt.Presentations.Add(0)
$slide = $pres.Slides.Add(1, 12)
try {
  $range = $slide.Shapes.Paste()
} catch {
  "PASTE FAILED: $($_.Exception.Message)"
  $pres.Close(); $ppt.Quit(); exit 2
}
function Walk($shp, $depth) {
  $pad = '  ' * $depth
  $t = $shp.Type  # 1 autoshape, 6 group, 9 line, 13 picture, 17 textbox, 5 freeform
  $info = "$pad- type=$t name='$($shp.Name)' L=$([math]::Round($shp.Left,1)) T=$([math]::Round($shp.Top,1)) W=$([math]::Round($shp.Width,1)) H=$([math]::Round($shp.Height,1)) rot=$([math]::Round($shp.Rotation,1))"
  try { if ($shp.HasTextFrame -and $shp.TextFrame.HasText) { $info += " text='" + $shp.TextFrame.TextRange.Text.Replace("`r", '/') + "' size=" + $shp.TextFrame.TextRange.Font.Size } } catch {}
  try { if ($t -ne 6 -and $t -ne 13 -and $shp.Line.Visible) { $info += " lineW=$($shp.Line.Weight) endArrow=$($shp.Line.EndArrowheadStyle) beginArrow=$($shp.Line.BeginArrowheadStyle)" } } catch {}
  $info
  if ($t -eq 6) { foreach ($c in $shp.GroupItems) { } ; for ($i = 1; $i -le $shp.GroupItems.Count; $i++) { "$pad  * item $i type=$($shp.GroupItems.Item($i).Type) name='$($shp.GroupItems.Item($i).Name)'" } }
}
"pasted top-level shapes: $($slide.Shapes.Count)"
foreach ($s in $slide.Shapes) { Walk $s 0 }
if ($SavePptx) { $pres.SaveAs($SavePptx); "saved $SavePptx" }
$pres.Close()
$ppt.Quit()
