param(
  [ValidateSet('scopes','ingest','search','recall')]
  [string]$Action = 'scopes',
  [string]$Content = '',
  [string]$Query = '正式 API 验收',
  [ValidateSet('L0','L1')]
  [string]$Layer = 'L1',
  [string]$Idem = ''
)

$ErrorActionPreference = 'Stop'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch { }
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$Base = 'https://api.zhongjx.xyz/memory-acceptance/v1'

$secure = Read-Host -AsSecureString 'Core User Key'
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}

$headers = @{ Authorization = "Bearer $key" }

try {
  switch ($Action) {
    'scopes' {
      $r = Invoke-RestMethod -Method Get -Uri "$Base/scopes" -Headers $headers
    }
    'ingest' {
      if (-not $Content) { throw 'Ingest requires -Content.' }
      if (-not $Idem) { $Idem = 's4-accept-' + [guid]::NewGuid().ToString('N') }
      $body = @{
        messages = @(@{ content = $Content })
        idempotency_key = $Idem
      } | ConvertTo-Json -Depth 6
      $r = Invoke-RestMethod -Method Post -Uri "$Base/ingest" -Headers $headers `
        -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
    }
    'search' {
      $body = @{
        layer = $Layer
        query = $Query
        limit = 20
      } | ConvertTo-Json -Depth 6
      $r = Invoke-RestMethod -Method Post -Uri "$Base/search" -Headers $headers `
        -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
    }
    'recall' {
      $body = @{ query = $Query } | ConvertTo-Json -Depth 6
      $r = Invoke-RestMethod -Method Post -Uri "$Base/recall" -Headers $headers `
        -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
    }
  }
  $r | ConvertTo-Json -Depth 12
} catch {
  $detail = $_.ErrorDetails.Message
  if (-not $detail) { $detail = $_.Exception.Message }
  Write-Output "ERROR: $detail"
  exit 1
} finally {
  $key = $null
  Remove-Variable key -ErrorAction SilentlyContinue
}
