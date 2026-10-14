$ErrorActionPreference = "Stop"
$scriptPath = Join-Path (Get-Location) "scripts/db-local.ps1"
$global:contextEndpoint = "tcp://user:password@example.invalid:2376"
$global:composeCalls = 0
$global:mockRunningContainer = $false
$global:pgDumpCalls = 0
$global:dockerCpCalls = 0
$global:containerCleanupPaths = @()

function global:docker {
  $global:LASTEXITCODE = 0
  if ($args[0] -eq "context" -and $args[1] -eq "show") {
    return "test-context"
  }
  if ($args[0] -eq "context" -and $args[1] -eq "inspect") {
    return $global:contextEndpoint
  }
  if ($args[0] -eq "compose" -and $args[1] -eq "ps") {
    $global:composeCalls++
    if ($global:mockRunningContainer) {
      return "mock-postgres-container"
    }
    return ""
  }
  if ($args[0] -eq "compose" -and $args[1] -eq "exec") {
    if ($args -contains "rm") {
      $global:containerCleanupPaths += [string]$args[-1]
      return
    }
    if (($args -join " ") -match "(^|\s)pg_dump(\s|$)") {
      $global:pgDumpCalls++
      return
    }
    throw "Unexpected mocked Docker Compose exec invocation."
  }
  if ($args[0] -eq "cp") {
    $global:dockerCpCalls++
    [System.IO.File]::WriteAllText([string]$args[-1], "partial dump")
    $global:LASTEXITCODE = 17
    return
  }
  throw "Unexpected mocked docker invocation."
}

function Assert-ThrowsBeforeCompose {
  param([string]$ExpectedMessage)

  try {
    & $scriptPath -Action backup
    throw "Expected the helper to reject the Docker target."
  } catch {
    if ($_.Exception.Message -ne $ExpectedMessage) {
      throw
    }
  }
  if ($global:composeCalls -ne 0) {
    throw "Compose was invoked before the Docker target was rejected."
  }
}

$originalDockerHost = [Environment]::GetEnvironmentVariable("DOCKER_HOST", "Process")
try {
  Remove-Item Env:DOCKER_HOST -ErrorAction SilentlyContinue

  Assert-ThrowsBeforeCompose -ExpectedMessage "Pouze ověřené lokální Docker endpointy jsou podporovány."

  $global:contextEndpoint = "npipe:////./pipe/docker_engine"
  try {
    & $scriptPath -Action backup
    throw "Expected the helper to stop because the mocked Compose service is not running."
  } catch {
    if ($_.Exception.Message -notlike "Compose služba postgres neběží*") {
      throw
    }
  }
  if ($global:composeCalls -ne 1) {
    throw "The valid local Docker endpoint did not reach the Compose status check."
  }

  $env:DOCKER_HOST = "tcp://user:password@example.invalid:2376"
  $global:composeCalls = 0
  Assert-ThrowsBeforeCompose -ExpectedMessage "Pouze ověřené lokální Docker endpointy jsou podporovány."

  Remove-Item Env:DOCKER_HOST -ErrorAction SilentlyContinue
  $global:mockRunningContainer = $true
  $global:composeCalls = 0
  $global:pgDumpCalls = 0
  $global:dockerCpCalls = 0
  $global:containerCleanupPaths = @()
  $temporaryDirectory = Join-Path ([System.IO.Path]::GetTempPath()) "db-local-test-$([guid]::NewGuid().ToString('N'))"
  [void][System.IO.Directory]::CreateDirectory($temporaryDirectory)
  [System.IO.File]::WriteAllText((Join-Path $temporaryDirectory "docker-compose.yml"), "services: {}")

  try {
    Push-Location $temporaryDirectory
    $backupFailed = $false
    try {
      & $scriptPath -Action backup
    } catch {
      if ($_.Exception.Message -ne "Kopírování dumpu z kontejneru selhalo.") {
        throw
      }
      $backupFailed = $true
    }

    if (-not $backupFailed) {
      throw "Expected the backup to fail when mocked docker cp returns a non-zero exit code."
    }
    if ($global:composeCalls -ne 1 -or $global:pgDumpCalls -ne 1 -or $global:dockerCpCalls -ne 1) {
      throw "The backup did not reach the expected mocked Compose, pg_dump, and docker cp calls."
    }

    $backupDirectory = Join-Path $temporaryDirectory "backups"
    $leftoverFiles = @(Get-ChildItem -LiteralPath $backupDirectory -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in @(".dump", ".partial") })
    if ($leftoverFiles.Count -ne 0) {
      throw "A dump or partial file remained after the mocked docker cp failure."
    }
    if ($global:containerCleanupPaths.Count -ne 2 -or @($global:containerCleanupPaths | Where-Object { $_ -notmatch "^/tmp/promopilot-backup(?:-check)?-[0-9a-f]{32}\.dump$" }).Count -ne 0) {
      throw "Container temporary-file cleanup did not run for both backup paths."
    }
  } finally {
    if ((Get-Location).Path -eq $temporaryDirectory) {
      Pop-Location
    }
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
  }

  if (Test-Path -LiteralPath $temporaryDirectory) {
    throw "The temporary test directory was not removed."
  }

  Write-Output "PASS: rejects remote context and DOCKER_HOST; accepts local named pipe; removes partial and container temp files after docker cp failure."
} finally {
  if ($null -eq $originalDockerHost) {
    Remove-Item Env:DOCKER_HOST -ErrorAction SilentlyContinue
  } else {
    $env:DOCKER_HOST = $originalDockerHost
  }
}
