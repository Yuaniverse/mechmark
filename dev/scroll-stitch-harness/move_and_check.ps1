Add-Type -AssemblyName System.Windows.Forms
$before = [System.Windows.Forms.Cursor]::Position
Write-Output ("BEFORE: " + $before.X + "," + $before.Y)
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(300,300)
Start-Sleep -Milliseconds 300
$after = [System.Windows.Forms.Cursor]::Position
Write-Output ("AFTER: " + $after.X + "," + $after.Y)
Start-Sleep -Milliseconds 500
$after2 = [System.Windows.Forms.Cursor]::Position
Write-Output ("AFTER+500ms: " + $after2.X + "," + $after2.Y)
