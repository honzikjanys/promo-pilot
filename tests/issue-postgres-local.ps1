param(
  [Parameter(Mandatory = $true)]
  [string] $BackupPath,
  [Parameter(Mandatory = $true)]
  [string] $NodeImage
)

# Only the explicitly designated synthetic container and a unique temporary DB.
# No DATABASE_URL, application port, role changes, or persistent migration.
$container = 'promo-pilot-verification-postgres-1'
$suffix = [guid]::NewGuid().ToString('N')
$dbName = "promopilot_issue_test_$suffix"
$dumpPath = "/tmp/$dbName.dump"
$relayPath = "/tmp/$dbName.node"
$hostRelay = Join-Path $env:TEMP "$dbName.node"
$marker = [guid]::NewGuid().ToString()
$created = $false
$relayContainer = $null
$result = 1
try {
  if (-not (Test-Path -LiteralPath $BackupPath -PathType Leaf)) { throw 'Synthetic backup missing' }
  $project = docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' $container
  if ($LASTEXITCODE -ne 0 -or $project -ne 'promo-pilot-verification') { throw 'Wrong verification container' }
  $dbUser = docker exec $container sh -c 'printf %s "$POSTGRES_USER"'
  if ($LASTEXITCODE -ne 0 -or -not $dbUser) { throw 'Database user unavailable' }
  # This is an already-installed local image, not a pulled dependency.
  docker image inspect $NodeImage | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Local Node relay image unavailable' }
  $relayContainer = docker create --entrypoint node $NodeImage
  if ($LASTEXITCODE -ne 0) { throw 'Local relay container creation failed' }
  docker cp "${relayContainer}:/usr/local/bin/node" $hostRelay
  if ($LASTEXITCODE -ne 0) { throw 'Local relay copy failed' }
  docker cp $hostRelay "${container}:$relayPath"
  if ($LASTEXITCODE -ne 0) { throw 'Relay installation failed' }
  docker exec $container chmod 700 $relayPath
  if ($LASTEXITCODE -ne 0) { throw 'Relay permissions failed' }
  docker cp $BackupPath "${container}:$dumpPath"
  if ($LASTEXITCODE -ne 0) { throw 'Backup copy failed' }
  docker exec $container sh -c 'createdb -U "$POSTGRES_USER" "$1"' sh $dbName
  if ($LASTEXITCODE -ne 0) { throw 'Temporary database creation failed' }
  $created = $true
  docker exec $container sh -c 'pg_restore --exit-on-error --no-owner --no-acl -U "$POSTGRES_USER" -d "$1" "$2"' sh $dbName $dumpPath
  if ($LASTEXITCODE -ne 0) { throw 'Temporary database restore failed' }
  $sql = "CREATE TABLE issue_test_safety_marker (marker text NOT NULL); INSERT INTO issue_test_safety_marker VALUES ('$marker');"
  $sql | docker exec -i $container sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1"' sh $dbName
  if ($LASTEXITCODE -ne 0) { throw 'Safety marker creation failed' }
  $encodedUser = [uri]::EscapeDataString($dbUser)
  # The host/port are checked by the test but the actual transport is the local socket.
  $env:PROMOPILOT_ISSUE_TEST_URL = "postgresql://${encodedUser}@127.0.0.1:55555/$dbName"
  $env:PROMOPILOT_ISSUE_TEST_MARKER = $marker
  $env:PROMOPILOT_ISSUE_TEST_RELAY = $relayPath
  npx vitest run --maxWorkers=1 tests/issue-postgres-concurrency.test.ts
  $result = $LASTEXITCODE
} catch {
  Write-Output $_.Exception.Message
  $result = 1
} finally {
  Remove-Item Env:PROMOPILOT_ISSUE_TEST_URL,Env:PROMOPILOT_ISSUE_TEST_MARKER,Env:PROMOPILOT_ISSUE_TEST_RELAY -ErrorAction SilentlyContinue
  if ($created -and $dbName -match '^promopilot_issue_test_[a-f0-9]{32}$') {
    docker exec $container sh -c 'dropdb --if-exists --force -U "$POSTGRES_USER" "$1"' sh $dbName
    if ($LASTEXITCODE -ne 0) { Write-Output "Temporary database cleanup failed: $dbName"; $result = 1 }
    else { Write-Output 'Temporary database removed' }
  }
  docker exec $container sh -c 'rm -f -- "$1" "$2"' sh $dumpPath $relayPath
  if ($LASTEXITCODE -ne 0) { Write-Output 'Temporary container files cleanup failed'; $result = 1 }
  else { Write-Output 'Temporary container files removed' }
  if ($relayContainer) {
    docker rm $relayContainer | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Output 'Relay container cleanup failed'; $result = 1 }
  }
  if (Test-Path -LiteralPath $hostRelay) {
    Remove-Item -LiteralPath $hostRelay -Force -ErrorAction Stop
    Write-Output 'Temporary host relay removed'
  }
}
exit $result
