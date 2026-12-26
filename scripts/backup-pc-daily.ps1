# Daily verified MongoDB backup runner for Windows PC (Task Scheduler).
# Uses local .env (MONGODB_URI / MONGODB_DB) — stores NO SSH passwords.
$ErrorActionPreference = "Stop"

$projectDir = Split-Path -Parent $PSScriptRoot
$backupDir = Join-Path $projectDir "backups"
$logFile = Join-Path $backupDir "backup-pc.log"

if (-not (Test-Path $backupDir)) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
}

# Rotate log if > 512 KB
if ((Test-Path $logFile) -and ((Get-Item $logFile).Length -gt 524288)) {
    $prevLog = "$logFile.old"
    Move-Item -Path $logFile -Destination $prevLog -Force
}

$stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss zzz"
Add-Content -Path $logFile -Value "=== [$stamp] Starting PC MongoDB backup ===" -Encoding UTF8

$nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodeExe -and (Test-Path "C:\Program Files\nodejs\node.exe")) {
    $nodeExe = "C:\Program Files\nodejs\node.exe"
}
if (-not $nodeExe) {
    Add-Content -Path $logFile -Value "[ERROR] node.exe not found in PATH" -Encoding UTF8
    exit 1
}

Push-Location $projectDir
try {
    $output = & $nodeExe "scripts/backup-mongo.mjs" --out $backupDir --keep 14 --verify --tag "pc-daily" 2>&1
    $exitCode = $LASTEXITCODE
    if ($output) {
        ($output | Out-String).TrimEnd() | Add-Content -Path $logFile -Encoding UTF8
    }
    $doneStamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss zzz"
    Add-Content -Path $logFile -Value "=== [$doneStamp] Finished (exit=$exitCode) ===`r`n" -Encoding UTF8
    exit $exitCode
} catch {
    Add-Content -Path $logFile -Value "[ERROR] $($_.Exception.Message)" -Encoding UTF8
    exit 1
} finally {
    Pop-Location
}
