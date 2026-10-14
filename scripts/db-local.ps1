param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("backup", "restore-check")]
  [string]$Action,
  [string]$DumpPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath ".\docker-compose.yml" -PathType Leaf)) {
  throw "Spusť tento skript z kořene repozitáře."
}

function Invoke-Compose {
  param([string[]]$Arguments)

  & docker compose @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Docker Compose příkaz selhal (exit code $LASTEXITCODE)."
  }
}

function Assert-LocalDockerEndpoint {
  $errorMessage = "Pouze ověřené lokální Docker endpointy jsou podporovány."

  if (Test-Path Env:DOCKER_HOST) {
    throw $errorMessage
  }

  try {
    $context = & docker context show 2>$null
    if ($LASTEXITCODE -ne 0 -or @($context).Count -ne 1) {
      throw $errorMessage
    }
    $context = ([string]$context).Trim()
    if (-not $context) {
      throw $errorMessage
    }

    $endpoint = & docker context inspect --format '{{.Endpoints.docker.Host}}' $context 2>$null
    if ($LASTEXITCODE -ne 0 -or @($endpoint).Count -ne 1) {
      throw $errorMessage
    }
    $endpoint = ([string]$endpoint).Trim()
    if ($endpoint -notmatch '^(npipe:////\./pipe/[A-Za-z0-9._-]+|unix:///[^?#\s]+)$') {
      throw $errorMessage
    }
  } catch {
    throw $errorMessage
  }
}

function Remove-ContainerTempFile {
  param([string]$Path)

  try {
    Invoke-Compose -Arguments @("exec", "-T", "postgres", "rm", "-f", "--", $Path)
  } catch {
    Write-Warning "Dočasný soubor v kontejneru se nepodařilo uklidit."
  }
}

Assert-LocalDockerEndpoint

$containerId = & docker compose ps -q postgres
if ($LASTEXITCODE -ne 0) {
  throw "Nelze zjistit stav Compose služby postgres."
}
$containerId = ([string]$containerId).Trim()
if (-not $containerId) {
  throw "Compose služba postgres neběží; skript ji sám nespouští."
}

if ($Action -eq "backup") {
  $backupDirectory = Join-Path (Get-Location) "backups"
  [void][System.IO.Directory]::CreateDirectory($backupDirectory)
  $fileName = "promopilot-{0}-{1}.dump" -f (Get-Date -Format "yyyyMMdd-HHmmss"), ([guid]::NewGuid().ToString("N"))
  $destination = Join-Path $backupDirectory $fileName
  $partialDestination = "$destination.partial"
  $containerFile = "/tmp/promopilot-backup-$([guid]::NewGuid().ToString('N')).dump"
  $containerCheckFile = "/tmp/promopilot-backup-check-$([guid]::NewGuid().ToString('N')).dump"
  $dumpCommand = 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h 127.0.0.1 -U promopilot -d promopilot -Fc -f ' + $containerFile

  try {
    Invoke-Compose -Arguments @("exec", "-T", "postgres", "sh", "-c", $dumpCommand)
    & docker cp ("{0}:{1}" -f $containerId, $containerFile) $partialDestination
    if ($LASTEXITCODE -ne 0) {
      throw "Kopírování dumpu z kontejneru selhalo."
    }
    if (-not (Test-Path -LiteralPath $partialDestination -PathType Leaf) -or (Get-Item -LiteralPath $partialDestination).Length -eq 0) {
      throw "Dump chybí nebo je prázdný."
    }
    & docker cp $partialDestination ("{0}:{1}" -f $containerId, $containerCheckFile)
    if ($LASTEXITCODE -ne 0) {
      throw "Kontrolní kopie dumpu do kontejneru selhala."
    }
    Invoke-Compose -Arguments @("exec", "-T", "postgres", "pg_restore", "--list", $containerCheckFile) | Out-Null
    [System.IO.File]::Move($partialDestination, $destination)
    Write-Output "Záloha vytvořena: $destination"
  } catch {
    if (Test-Path -LiteralPath $partialDestination) {
      Remove-Item -LiteralPath $partialDestination -Force -ErrorAction SilentlyContinue
    }
    throw
  } finally {
    Remove-ContainerTempFile -Path $containerFile
    Remove-ContainerTempFile -Path $containerCheckFile
  }
  return
}

if (-not $DumpPath) {
  throw "Pro restore-check zadej -DumpPath."
}
$resolvedDump = (Resolve-Path -LiteralPath $DumpPath).Path
if (-not (Test-Path -LiteralPath $resolvedDump -PathType Leaf)) {
  throw "Dump nebyl nalezen: $DumpPath"
}

Write-Warning "Restore-check není sandbox. pg_restore běží jako nakonfigurovaný PostgreSQL superuser; obnovuj pouze dumpy, které jsi vytvořil nebo jim plně důvěřuješ. Tento helper nečiní škodlivé dumpy bezpečnými."

$databaseName = "promopilot_restore_check_$([guid]::NewGuid().ToString('N').Substring(0, 12))"
$containerFile = "/tmp/promopilot-restore-$([guid]::NewGuid().ToString('N')).dump"

try {
  & docker cp $resolvedDump ("{0}:{1}" -f $containerId, $containerFile)
  if ($LASTEXITCODE -ne 0) {
    throw "Kopírování dumpu do kontejneru selhalo."
  }

  $createCommand = 'PGPASSWORD="$POSTGRES_PASSWORD" createdb -h 127.0.0.1 -U promopilot -O promopilot -T template0 ' + $databaseName
  Invoke-Compose -Arguments @("exec", "-T", "postgres", "sh", "-c", $createCommand)
  Write-Output "Cílová dočasná databáze: $databaseName"

  $restoreCommand = 'PGPASSWORD="$POSTGRES_PASSWORD" pg_restore --exit-on-error --no-owner --no-privileges -h 127.0.0.1 -U promopilot -d ' + $databaseName + ' ' + $containerFile
  Invoke-Compose -Arguments @("exec", "-T", "postgres", "sh", "-c", $restoreCommand)

  $verifyCommand = 'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U promopilot -d ' + $databaseName + ' -Atc "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname=current_schema()"'
  Invoke-Compose -Arguments @("exec", "-T", "postgres", "sh", "-c", $verifyCommand)
  Write-Output "Obnova ověřena v dočasné databázi: $databaseName (ponechána pro kontrolu)."
} finally {
  Remove-ContainerTempFile -Path $containerFile
}