param([string]$Action = 'health')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
& node (Join-Path $PSScriptRoot 'settings.mjs') $Action
exit $LASTEXITCODE
