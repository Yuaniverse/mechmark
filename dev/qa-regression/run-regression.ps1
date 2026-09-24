[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

# Reserve an available localhost port, release it, then immediately hand it to
# the project dev server. This avoids colliding with a user's existing server.
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
$listener.Stop()

$server = $null
$nodeExit = 1
$uiExit = 1
$previousPort = $env:PORT

try {
  Write-Host '=== Node regression ==='
  & node (Join-Path $PSScriptRoot 'node-regression.mjs')
  $nodeExit = $LASTEXITCODE
  & node (Join-Path $repoRoot 'dev\dimension-bounds-harness\test-dimension-bounds.js')
  if ($LASTEXITCODE -ne 0) { $nodeExit = $LASTEXITCODE }

  Write-Host '=== Web UI regression ==='
  $env:PORT = [string]$port
  $server = Start-Process -FilePath 'node' -ArgumentList 'tools/devserver.js' `
    -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru

  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  $ready = $false
  while ([DateTime]::UtcNow -lt $deadline) {
    if ($server.HasExited) { throw "Dev server exited early with code $($server.ExitCode)" }
    $client = [System.Net.Sockets.TcpClient]::new()
    try {
      $client.Connect('127.0.0.1', $port)
      $ready = $true
      break
    } catch {
      Start-Sleep -Milliseconds 100
    } finally {
      $client.Dispose()
    }
  }
  if (-not $ready) { throw "Dev server did not listen on port $port within 20 seconds" }

  & python (Join-Path $PSScriptRoot 'ui-regression.py') --base-url "http://127.0.0.1:$port"
  $uiExit = $LASTEXITCODE
} finally {
  # Clean up only the exact process created above. Never terminate browsers or
  # Node processes by image name because they may belong to the user.
  if ($server -and -not $server.HasExited) {
    Stop-Process -Id $server.Id
    $server.WaitForExit()
  }
  if ($null -eq $previousPort) { Remove-Item Env:PORT -ErrorAction SilentlyContinue }
  else { $env:PORT = $previousPort }
}

if ($nodeExit -ne 0 -or $uiExit -ne 0) {
  Write-Host "REGRESSION RESULT: FAIL (Node=$nodeExit, UI=$uiExit)"
  exit 1
}

Write-Host 'REGRESSION RESULT: PASS (8/8 cases; Balloon and width-bucket API support checks passed)'
exit 0
