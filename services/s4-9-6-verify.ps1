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

$Base = 'https://api.zhongjx.xyz/memory/v1'

$secure = Read-Host -AsSecureString "Core User Key ($Label)"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}

try {
  Invoke-RestMethod -Method Get -Uri "$Base/scopes" `
    -Headers @{ Authorization = "Bearer $key" } |
    ConvertTo-Json -Depth 12
} catch {
  $detail = $_.ErrorDetails.Message
  if (-not $detail) { $detail = $_.Exception.Message }
  Write-Output "ERROR: $detail"
  exit 1
} finally {
  $key = $null
  Remove-Variable key -ErrorAction SilentlyContinue
}
