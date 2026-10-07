param([Parameter(Mandatory = $true)][string]$Label, [int]$Port = 3000)
# Runs every live regression suite against the running app (localhost:$Port) and saves each output for before/after diffs.
$ErrorActionPreference = 'Continue'
$env:APP_PORT = "$Port"
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root
$out = Join-Path $root "test-results\regression\$Label"
New-Item -ItemType Directory -Force $out | Out-Null
$suites = @(
  'sd50_compare_live.ts', 'basis50_compare_live.ts', 'mm50_diagnostic.mjs', 'ewm50_diagnostic.mjs',
  'pp50_diagnostic.mjs', 'pp_diagnostic.mjs', 'qm50_diagnostic.mjs', 'qm_diagnostic.mjs',
  'security50_diagnostic.mjs', 'fico50_diagnostic.mjs', 'abap_agent_diagnostic.mjs', 'abap50_diagnostic.mjs',
  'hr_diagnostic.mjs', 'ehs_diagnostic.mjs', 'procurement_diagnostic.mjs', 'bw50_diagnostic.mjs'
)
foreach ($s in $suites) {
  $start = Get-Date
  $file = Join-Path $out ($s -replace '\.(ts|mjs)$', '.txt')
  if ($s.EndsWith('.ts')) { npx tsx "scripts/$s" *> $file } else { node "scripts/$s" *> $file }
  "{0,-30} exit={1} {2:N0}s" -f $s, $LASTEXITCODE, ((Get-Date) - $start).TotalSeconds | Tee-Object -FilePath (Join-Path $out '_summary.txt') -Append
}
"DONE $Label" | Tee-Object -FilePath (Join-Path $out '_summary.txt') -Append
