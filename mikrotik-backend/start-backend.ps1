# ============================================================
# START MIKROTIK BACKEND
# Memuat (atau membuat sekali) APP_MASTER_KEY + APP_API_TOKEN dari
# secrets.env, lalu menjalankan server.
#
# - secrets.env dibuat OTOMATIS saat pertama kali (acak, lokal, tidak
#   pernah masuk source code). JANGAN di-commit.
# - Jika secrets.env hilang, password lama di mikrotik.db TIDAK BISA
#   didekripsi lagi → backup secrets.env ke tempat aman.
# ============================================================

$ErrorActionPreference = 'Stop'
$secretsPath = Join-Path $PSScriptRoot 'secrets.env'

if (-not (Test-Path $secretsPath)) {
    Write-Host 'secrets.env belum ada — membuat kunci baru...'
    $masterKey = node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))"
    $apiToken  = node -e "process.stdout.write(require('crypto').randomBytes(48).toString('hex'))"
    Set-Content -Path $secretsPath -Value "APP_MASTER_KEY=$masterKey`nAPP_API_TOKEN=$apiToken" -NoNewline -Encoding ascii
    Write-Host "secrets.env dibuat di: $secretsPath (backup ke tempat aman!)"
}

Get-Content $secretsPath | ForEach-Object {
    if ($_ -match '^\s*(APP_[A-Z_]+)\s*=\s*(.+?)\s*$') {
        [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process')
    }
}

node (Join-Path $PSScriptRoot 'server.js')
