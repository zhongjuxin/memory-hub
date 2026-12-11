param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('43','51')]
  [string]$Label
)

$ErrorActionPreference = 'Stop'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch { }
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$Base = 'https://api.zhongjx.xyz/memory-acceptance/v1'

$secure = Read-Host -AsSecureString "Core User Key ($Label)"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}

$headers = @{ Authorization = "Bearer $key" }

function Show-Step([string]$Title, $Value) {
  Write-Host ''
  Write-Host "=== $Title ==="
  $Value | ConvertTo-Json -Depth 12
}

try {
  Show-Step 'scopes' (Invoke-RestMethod -Method Get -Uri "$Base/scopes" -Headers $headers)

  $ingestBody = @{
    messages = @(@{ content = "S4 formal API acceptance from $Label" })
    idempotency_key = "s4-accept-$Label-1"
  } | ConvertTo-Json -Depth 6
  Show-Step 'ingest' (Invoke-RestMethod -Method Post -Uri "$Base/ingest" `
    -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($ingestBody)))

  $searchBody = @{
    layer = 'L1'
    query = 'formal API acceptance'
    limit = 20
  } | ConvertTo-Json -Depth 6
  Show-Step 'search' (Invoke-RestMethod -Method Post -Uri "$Base/search" `
    -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($searchBody)))

  $recallBody = @{ query = 'formal API acceptance' } | ConvertTo-Json -Depth 6
  Show-Step 'recall' (Invoke-RestMethod -Method Post -Uri "$Base/recall" `
    -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($recallBody)))
} catch {
  $detail = $_.ErrorDetails.Message
  if (-not $detail) { $detail = $_.Exception.Message }
  Write-Output "ERROR: $detail"
  exit 1
} finally {
  $key = $null
  Remove-Variable key -ErrorAction SilentlyContinue
}
