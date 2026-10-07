# Prompts for the SAP ECC password (hidden input) and stores it in this worktree's .env only.
param([string]$User)
$envFile = Join-Path $PSScriptRoot '..\.env'
if (-not (Test-Path $envFile)) { Write-Error ".env not found at $envFile"; exit 1 }

$lines = [System.IO.File]::ReadAllLines($envFile)
$currentUser = ($lines | Where-Object { $_ -match '^SAP_ECC_USER=' } | Select-Object -First 1) -replace '^SAP_ECC_USER=', ''
if (-not $User) { $User = $currentUser }
Write-Host "SAP ECC user: $User"
$secure = Read-Host -AsSecureString "New SAP ECC password for $User"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if (-not $plain) { Write-Error 'No password entered; nothing changed.'; exit 1 }

$set = @{ 'SAP_ECC_USER' = $User; 'SAP_ECC_PASSWORD' = $plain }
$seen = @{}
$out = foreach ($l in $lines) {
  $k = ($l -split '=', 2)[0].Trim()
  if ($set.ContainsKey($k)) { $seen[$k] = $true; "$k=$($set[$k])" } else { $l }
}
foreach ($k in $set.Keys) { if (-not $seen[$k]) { $out += "$k=$($set[$k])" } }
[System.IO.File]::WriteAllLines($envFile, [string[]]$out, (New-Object System.Text.UTF8Encoding($false)))
$plain = $null
Write-Host "Saved SAP_ECC_USER and SAP_ECC_PASSWORD to $((Resolve-Path $envFile).Path). Restart the 3001 server to use them."
