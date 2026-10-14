$ErrorActionPreference = "Stop"
$scriptPath = Join-Path (Get-Location) "scripts/db-local.ps1"
$global:contextEndpoint = "tcp://user:password@example.invalid:2376"
$global:composeCalls = 0
$global:mockRunningContainer = $false
$global:pgDumpCalls = 0
$global:dockerCpCalls = 0
$global:containerCleanupPaths = @()
$global:mockDockerCpFailure = $true
$global:pgRestoreListExitCode = 0
$global:pgRestoreListCalls = 0
$global:pgRestoreListPaths = @()
$global:dockerCpValidationTargetPaths = @()
$global:finalDumpPresentAtValidation = $false
$global:composeExecCommands = @()
$global:mockArchiveBytes = [System.Text.Encoding]::ASCII.GetBytes("MOCK-ARCHIVE-OK")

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
    if (($args -join " ") -match "(^|\s)pg_restore\s+--list(\s|$)") {
      $global:pgRestoreListCalls++
      $global:pgRestoreListPaths += [string]$args[-1]
      $backupDirectory = Join-Path (Get-Location) "backups"
      if (@(Get-ChildItem -LiteralPath $backupDirectory -File -Filter "*.dump" -ErrorAction SilentlyContinue).Count -gt 0) {
        $global:finalDumpPresentAtValidation = $true
      }
      $global:LASTEXITCODE = $global:pgRestoreListExitCode
      return
    }
    if (($args -join " ") -match "(^|\s)sh\s+-c\s") {
      $global:composeExecCommands += [string]$args[-1]
      return
    }
    throw "Unexpected mocked Docker Compose exec invocation."
  }
  if ($args[0] -eq "cp") {
    $global:dockerCpCalls++
    $source = [string]$args[1]
    $destination = [string]$args[2]
    if ($source -like "mock-postgres-container:/tmp/*") {
      [System.IO.File]::WriteAllBytes($destination, $global:mockArchiveBytes)
      if ($global:mockDockerCpFailure) {
        $global:LASTEXITCODE = 17
      }
      return
    }
    if ($destination -like "mock-postgres-container:/tmp/*") {
      if ($global:dockerCpCalls -eq 2) {
        $global:dockerCpValidationTargetPaths += $destination.Substring("mock-postgres-container:".Length)
      }
      return
    }
    throw "Unexpected mocked docker cp invocation."
  }
  throw "Unexpected mocked docker invocation."
}

function Reset-MockCalls {
  $global:composeCalls = 0
  $global:pgDumpCalls = 0
  $global:dockerCpCalls = 0
  $global:containerCleanupPaths = @()
  $global:pgRestoreListExitCode = 0
  $global:pgRestoreListCalls = 0
  $global:pgRestoreListPaths = @()
  $global:dockerCpValidationTargetPaths = @()
  $global:finalDumpPresentAtValidation = $false
  $global:composeExecCommands = @()
}

function Assert-BackupValidationTarget {
  if ($global:dockerCpValidationTargetPaths.Count -ne 1 -or
    $global:pgRestoreListPaths.Count -ne 1 -or
    $global:pgRestoreListPaths[0] -cne $global:dockerCpValidationTargetPaths[0] -or
    $global:dockerCpValidationTargetPaths[0] -notmatch "^/tmp/promopilot-backup-check-[0-9a-f]{32}\.dump$") {
    throw "pg_restore --list did not validate the exact copied backup-check path."
  }
}

function New-TestProjectDirectory {
  $directory = Join-Path ([System.IO.Path]::GetTempPath()) "db-local-test-$([guid]::NewGuid().ToString('N'))"
  [void][System.IO.Directory]::CreateDirectory($directory)
  [System.IO.File]::WriteAllText((Join-Path $directory "docker-compose.yml"), "services: {}")
  return $directory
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
$originalLocation = (Get-Location).Path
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

  $global:mockDockerCpFailure = $false
  Reset-MockCalls
  $global:mockRunningContainer = $true
  $temporaryDirectory = New-TestProjectDirectory
  try {
    Push-Location $temporaryDirectory
    & $scriptPath -Action backup | Out-Null

    $backupDirectory = Join-Path $temporaryDirectory "backups"
    $dumpFiles = @(Get-ChildItem -LiteralPath $backupDirectory -File -Filter "*.dump")
    $partialFiles = @(Get-ChildItem -LiteralPath $backupDirectory -File -Filter "*.partial")
    if ($dumpFiles.Count -ne 1 -or $partialFiles.Count -ne 0) {
      throw "A successful backup did not leave exactly one final dump and no partial file."
    }
    $actualBytes = [System.IO.File]::ReadAllBytes($dumpFiles[0].FullName)
    if ([Convert]::ToHexString($actualBytes) -ne [Convert]::ToHexString($global:mockArchiveBytes)) {
      throw "The final dump does not contain the expected synthetic archive bytes."
    }
    if ($global:pgRestoreListCalls -ne 1 -or $global:finalDumpPresentAtValidation) {
      throw "The final dump was visible before pg_restore --list validated the partial archive."
    }
    Assert-BackupValidationTarget
    if ($global:composeCalls -ne 1 -or $global:pgDumpCalls -ne 1 -or $global:dockerCpCalls -ne 2) {
      throw "The successful backup did not complete the expected mocked Docker operations."
    }
    if ($global:containerCleanupPaths.Count -ne 2 -or
      @($global:containerCleanupPaths | Where-Object { $_ -notmatch "^/tmp/promopilot-backup(?:-check)?-[0-9a-f]{32}\.dump$" }).Count -ne 0 -or
      @($global:containerCleanupPaths | Where-Object { $_ -match "^/tmp/promopilot-backup-[0-9a-f]{32}\.dump$" }).Count -ne 1 -or
      @($global:containerCleanupPaths | Where-Object { $_ -match "^/tmp/promopilot-backup-check-[0-9a-f]{32}\.dump$" }).Count -ne 1) {
      throw "Successful backup did not clean both container temporary paths."
    }
  } finally {
    if ((Get-Location).Path -eq $temporaryDirectory) {
      Pop-Location
    }
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
  }

  if (Test-Path -LiteralPath $temporaryDirectory) {
    throw "The successful-backup temporary directory was not removed."
  }

  Reset-MockCalls
  $global:mockDockerCpFailure = $false
  $global:pgRestoreListExitCode = 23
  $temporaryDirectory = New-TestProjectDirectory
  try {
    Push-Location $temporaryDirectory
    $validationFailed = $false
    try {
      & $scriptPath -Action backup | Out-Null
    } catch {
      if ($_.Exception.Message -ne "Docker Compose příkaz selhal (exit code 23).") {
        throw
      }
      $validationFailed = $true
    }

    if (-not $validationFailed) {
      throw "Expected backup to throw when mocked pg_restore --list fails."
    }
    $backupDirectory = Join-Path $temporaryDirectory "backups"
    $leftoverFiles = @(Get-ChildItem -LiteralPath $backupDirectory -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in @(".dump", ".partial") })
    if ($leftoverFiles.Count -ne 0) {
      throw "A dump or partial file remained after backup validation failed."
    }
    if ($global:pgRestoreListCalls -ne 1 -or $global:dockerCpCalls -ne 2) {
      throw "The validation-failure backup did not reach archive validation after both copies."
    }
    Assert-BackupValidationTarget
    if ($global:containerCleanupPaths.Count -ne 2 -or
      @($global:containerCleanupPaths | Where-Object { $_ -notmatch "^/tmp/promopilot-backup(?:-check)?-[0-9a-f]{32}\.dump$" }).Count -ne 0 -or
      @($global:containerCleanupPaths | Where-Object { $_ -match "^/tmp/promopilot-backup-[0-9a-f]{32}\.dump$" }).Count -ne 1 -or
      @($global:containerCleanupPaths | Where-Object { $_ -match "^/tmp/promopilot-backup-check-[0-9a-f]{32}\.dump$" }).Count -ne 1) {
      throw "Container temporary-file cleanup did not run for both paths after validation failed."
    }
  } finally {
    if ((Get-Location).Path -eq $temporaryDirectory) {
      Pop-Location
    }
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
  }

  if (Test-Path -LiteralPath $temporaryDirectory) {
    throw "The validation-failure temporary directory was not removed."
  }

  Reset-MockCalls
  $global:mockDockerCpFailure = $false
  $temporaryDirectory = New-TestProjectDirectory
  try {
    $dummyArchive = Join-Path $temporaryDirectory "trusted-test-dump.dump"
    [System.IO.File]::WriteAllBytes($dummyArchive, $global:mockArchiveBytes)
    Push-Location $temporaryDirectory
    $restoreWarnings = @()
    & $scriptPath -Action restore-check -DumpPath $dummyArchive -WarningVariable restoreWarnings | Out-Null

    $warningText = $restoreWarnings -join " "
    if (-not $warningText.Contains("Restore-check není sandbox.") -or
      -not $warningText.Contains("obnovuj pouze dumpy, které jsi vytvořil nebo jim plně důvěřuješ.")) {
      throw "Restore-check did not emit the expected sandbox and trusted-dumps warning."
    }
    if ($global:dockerCpCalls -ne 1 -or $global:composeExecCommands.Count -ne 3) {
      throw "Restore-check did not perform one mocked archive copy and three mocked database commands."
    }
    if ($global:composeExecCommands[0] -notmatch "createdb .* -T template0 (promopilot_restore_check_[0-9a-f]{12})$") {
      throw "Restore-check did not create a database with the expected isolated name."
    }
    $restoreCheckDatabase = $Matches[1]
    if (@($global:composeExecCommands | Where-Object { $_ -notmatch [regex]::Escape($restoreCheckDatabase) }).Count -ne 0 -or
      [regex]::Matches(($global:composeExecCommands -join " "), [regex]::Escape($restoreCheckDatabase)).Count -ne 3) {
      throw "Create, restore, and verify commands did not all target only the generated restore-check database."
    }
    if (@($global:composeExecCommands | Where-Object { $_ -match "(?i)\bdropdb\b|(?:^|\s)-d\s+promopilot(?:\s|$)" }).Count -ne 0) {
      throw "Restore-check included a dropdb command or targeted the promopilot database."
    }
    if ($global:containerCleanupPaths.Count -ne 1 -or $global:containerCleanupPaths[0] -notmatch "^/tmp/promopilot-restore-[0-9a-f]{32}\.dump$") {
      throw "Restore-check did not clean its container temporary archive."
    }
  } finally {
    if ((Get-Location).Path -eq $temporaryDirectory) {
      Pop-Location
    }
    Remove-Item -LiteralPath $temporaryDirectory -Recurse -Force -ErrorAction SilentlyContinue
  }

  if (Test-Path -LiteralPath $temporaryDirectory) {
    throw "The restore-check temporary directory was not removed."
  }

  Write-Output "PASS: endpoint validation, failed-copy cleanup, atomic backup validation, validation-failure cleanup, and isolated restore-check targeting."
} finally {
  if ($null -eq $originalDockerHost) {
    Remove-Item Env:DOCKER_HOST -ErrorAction SilentlyContinue
  } else {
    $env:DOCKER_HOST = $originalDockerHost
  }
}

if ((Get-Location).Path -ne $originalLocation) {
  throw "The test did not restore the original working directory."
}
