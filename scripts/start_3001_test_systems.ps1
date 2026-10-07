# Starts the feature build on port 3001 with two extra TEST systems pointing at the same S8H backend:
#   S8HGW  - routed through the SAP gateway as a BTP-style destination (local "destinations" variable)
#   S8HCDS - direct, with production HANA settings (CDS-first + guardrails)
# Values are read from .env in-process; nothing is printed or written to disk.
Set-Location (Split-Path $PSScriptRoot -Parent)
$c = Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue
if ($c) { Stop-Process -Id $c.OwningProcess -Force }
$kv = @{}
Get-Content .env | ForEach-Object { if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { $kv[$matches[1]] = $matches[2].Trim('"').Trim("'") } }
$origin = ([uri]$kv['SAP_S8H_BASE_URL']).GetLeftPart('Authority')
$d = @{ name = 'S8H_LOCAL_DEST'; url = $origin; username = $kv['SAP_S8H_USER']; password = $kv['SAP_S8H_PWD'] } | ConvertTo-Json -Compress
$env:destinations = "[$d]"
$env:SAP_S8HGW_DESTINATION = 'S8H_LOCAL_DEST'; $env:SAP_S8HGW_CLIENT = '100'; $env:SAP_S8HGW_DESCRIPTION = 'S8H via destination gateway (test)'
$env:SAP_S8HCDS_URL = $origin; $env:SAP_S8HCDS_CLIENT = '100'; $env:SAP_S8HCDS_USER = $kv['SAP_S8H_USER']; $env:SAP_S8HCDS_PWD = $kv['SAP_S8H_PWD']
$env:SAP_S8HCDS_HANA_CDS_FIRST = 'true'; $env:SAP_S8HCDS_HANA_GUARDRAILS = 'true'; $env:SAP_S8HCDS_DESCRIPTION = 'S8H with production HANA settings (test)'
npm run dev
