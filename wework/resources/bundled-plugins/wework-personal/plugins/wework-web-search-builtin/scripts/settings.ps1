$ErrorActionPreference = 'Stop'

& node (Join-Path $PSScriptRoot 'settings.mjs') @args
exit $LASTEXITCODE
