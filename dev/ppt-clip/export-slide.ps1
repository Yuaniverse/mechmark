# Renders slide 1 of a .pptx to PNG with PowerPoint itself (what a person would see).
param([Parameter(Mandatory)][string]$Pptx, [Parameter(Mandatory)][string]$Png, [int]$Width = 1600)
$ErrorActionPreference = 'Stop'
$ppt = New-Object -ComObject PowerPoint.Application
$pres = $ppt.Presentations.Open((Resolve-Path $Pptx).Path, -1, 0, 0)
$h = [int]($Width * $pres.PageSetup.SlideHeight / $pres.PageSetup.SlideWidth)
$pres.Slides.Item(1).Export($Png, 'PNG', $Width, $h)
$pres.Close()
$ppt.Quit()
"exported $Png"
