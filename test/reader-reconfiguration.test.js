const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { prepareReaderAssignments, withReaderAssignments } = require("../scanner-reader-identity");

const ports = [
  { path: "COM4", vendorId: "1234", productId: "5678", serialNumber: "reader&A" },
  { path: "COM3", vendorId: "1234", productId: "5678", serialNumber: "reader&B" },
];
const readers = [
  { reader_id: "reader-1", serial_port: "com4", scanner_device_id: "reader&A" },
  { reader_id: "reader-2", scanner_device_id: "1234:5678/reader&B", serial_baud_rate: 19200 },
];

test("the plan uniquely resolves both readers and only replaces their saved assignments", () => {
  const original = {
    readers_json: "[]",
    base_url: "https://scanner.example.test",
    shared_secret: "secret-value-in-test-only",
    settings: { keep: true },
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  const selection = prepareReaderAssignments(readers, ports);
  assert.deepEqual(selection, [
    { reader_id: "reader-1", serial_port: "COM4", scanner_device_id: "1234:5678/reader&A" },
    { reader_id: "reader-2", serial_port: "COM3", scanner_device_id: "1234:5678/reader&B", serial_baud_rate: 19200 },
  ]);
  const planned = withReaderAssignments(original, selection);
  assert.deepEqual({ ...planned, readers_json: original.readers_json }, original);
  assert.deepEqual(JSON.parse(planned.readers_json), selection);
});

test("missing, ambiguous and duplicate assignments fail without substituting another reader", () => {
  assert.throws(() => prepareReaderAssignments(readers, ports.slice(0, 1)), /READER_ID_NO_UNIQUE_MATCH:reader-2/);
  assert.throws(() => prepareReaderAssignments([{ reader_id: "reader-1", scanner_device_id: "1234:5678" }], ports), /READER_ID_NO_UNIQUE_MATCH/);
  assert.throws(() => prepareReaderAssignments([readers[0], { reader_id: "other", serial_port: "COM4" }], ports), /READER_ID_NO_UNIQUE_MATCH:other/);
  assert.throws(() => prepareReaderAssignments([readers[0], { reader_id: "READER-1", serial_port: "COM3" }], ports), /READER_ID_INVALID_OR_DUPLICATE/);
});

test("the installer routes explicit reader changes through the OTA lock and recoverable config swap", () => {
  const load = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  const installer = load("install-session-hub-scanner.ps1");
  const updater = load("update-session-hub-scanner.ps1");
  assert.match(installer, /if \(\$ReconfigureReaders\)[\s\S]*?& \$updater -Mode 'reconfigure-readers' -InstallRoot \$InstallRoot -ReaderAssignments \$ReadersJson[\s\S]*?exit 0/);
  assert.match(updater, /'reconfigure-readers'\s*\{\s*Invoke-WithUpdateLock \{ Invoke-ReaderReconfiguration \} -RequireAvailable/);
  const action = updater.slice(updater.indexOf("function Invoke-ReaderReconfiguration"), updater.indexOf("function Invoke-WithUpdateLock"));
  assert.match(action, /'--stage'[\s\S]+Write-JsonDurable -Path \$readerJournalPath[\s\S]+Wait-BridgeDrainWithBackoff[\s\S]+\[IO\.File\]::Replace[\s\S]+Wait-ReaderReconfiguration[\s\S]+Remove-Item -LiteralPath \$readerJournalPath/);
  assert.match(action, /catch\s*\{[\s\S]+Resume-PendingReaderReconfiguration/);
});

test("Windows swaps only reader settings, defers on pending scans, and restores the original bytes on failure", { skip: process.platform !== "win32" }, () => {
  const root = path.resolve(__dirname, "..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner reader transaction "));
  try {
    const portableNode = path.join(dir, "node.exe");
    try { fs.linkSync(process.execPath, portableNode); }
    catch (error) {
      if (!["EXDEV", "EPERM", "EACCES"].includes(error.code)) throw error;
      fs.copyFileSync(process.execPath, portableNode);
    }
    fs.copyFileSync(path.join(root, "scanner-reader-identity.js"), path.join(dir, "scanner-reader-identity.js"));
    const serialFixture = path.join(dir, "node_modules", "serialport");
    fs.mkdirSync(serialFixture, { recursive: true });
    fs.writeFileSync(path.join(serialFixture, "index.js"), `exports.SerialPort = { list: async () => ${JSON.stringify(ports)} };`);
    fs.writeFileSync(path.join(dir, "assignments.json"), JSON.stringify(readers));
    const config = path.join(dir, "scanner-bridge-config.json");
    const previous = '{ "readers_json":"[]", "base_url":"https://scanner.example.test", "shared_secret":"fake-test-value", "preserve":{"x":4} }\n';
    const script = path.join(dir, "transaction.ps1");
    fs.writeFileSync(script, String.raw`
$ErrorActionPreference = 'Stop'
$resolvedInstallRoot = $PSScriptRoot
$resolvedConfigPath = Join-Path $PSScriptRoot 'scanner-bridge-config.json'
$readerJournalPath = Join-Path $PSScriptRoot 'journal.json'
$readerBackupPath = Join-Path $PSScriptRoot 'before.json'
$readerStagePath = Join-Path $PSScriptRoot 'stage.json'
$ReaderAssignments = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'assignments.json'))
$body = [IO.File]::ReadAllText($env:SCANNER_TEST_OTA_SOURCE)
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($body, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
foreach ($name in @('Invoke-ReaderReconfiguration', 'Resume-PendingReaderReconfiguration', 'Write-DurableText', 'Write-JsonDurable', 'Read-JsonFile', 'Get-FileSha256')) {
  $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  . ([scriptblock]::Create($definition.Extent.Text))
}
$script:running = $true
$script:enabled = $true
$script:operation = $env:SCANNER_TEST_OPERATION
function Get-BridgeTaskName { return 'fixture' }
function Get-ScheduledTask { param($TaskName) return @{ State = 'Running'; Actions = @{ Arguments = '-Mode run' } } }
function Get-RunningBridgeProcessIds { if ($script:running) { return 1234 } }
function Get-BridgeState { return $null }
function Test-StateFresh { param($State) return $false }
function Get-InstalledVersion { return '1.3.1' }
function Set-BridgeTaskEnabled { param($Enabled) $script:enabled = $Enabled }
function Wait-BridgeDrainWithBackoff {
  param($Attempts, $Why)
  if ($script:operation -in @('busy','recovery-deferred')) { return $false }
  $script:running = $false
  return $true
}
function Start-BridgeIfStopped { if ($script:enabled) { $script:running = $true } }
function Wait-ReaderReconfiguration {
  param($StartedAfter, $Readers)
  if ($script:operation -eq 'rollback') { throw 'SCANNER_AUTH_INVALID' }
  return $true
}
function Wait-BridgeHealthy { param($ExpectedVersion, $StartedAfterUtc, $BaselineOpenReaders, $TimeoutSeconds) return @{ ok = $true } }
$observedError = ''
if ($script:operation -eq 'recovery') {
  [IO.File]::WriteAllBytes($readerBackupPath, [IO.File]::ReadAllBytes($resolvedConfigPath))
  Write-DurableText -Path $resolvedConfigPath -Text '{"readers_json":"[{\"reader_id\":\"changed\"}]"}'
  Write-JsonDurable -Path $readerJournalPath -Value @{
    before_sha256 = (Get-FileSha256 -Path $readerBackupPath)
    candidate_sha256 = (Get-FileSha256 -Path $resolvedConfigPath)
    baseline_open_readers = @()
  }
  $script:operation = 'recovery-deferred'
  if (-not (Resume-PendingReaderReconfiguration) -or -not $script:running -or -not $script:enabled -or -not (Test-Path $readerJournalPath)) {
    throw 'Recovery stopped a bridge with pending scans or removed its journal.'
  }
  $script:operation = 'recovery'
  if (Resume-PendingReaderReconfiguration) { throw 'Recoverable journal was deferred despite a clean drain.' }
} else {
  try { Invoke-ReaderReconfiguration } catch { $observedError = $_.Exception.Message }
}
$expectedError = switch ($script:operation) { 'busy' { 'READER_RECONFIGURATION_WAITING_FOR_ACKS' } 'rollback' { 'SCANNER_AUTH_INVALID' } default { '' } }
if ($observedError -ne $expectedError -or -not $script:running -or -not $script:enabled -or (Test-Path $readerJournalPath)) {
  throw "Incorrect transaction result for $script:operation (error=$observedError)."
}
`);
    for (const operation of ["success", "busy", "rollback", "recovery"]) {
      fs.writeFileSync(config, previous);
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
        env: { ...env, SCANNER_TEST_OTA_SOURCE: path.join(root, "update-session-hub-scanner.ps1"), SCANNER_TEST_OPERATION: operation },
        encoding: "utf8",
        timeout: 30000,
      });
      assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
      const actual = fs.readFileSync(config, "utf8");
      if (operation === "success") {
        const next = JSON.parse(actual);
        assert.deepEqual({ ...next, readers_json: "[]" }, JSON.parse(previous));
        assert.deepEqual(JSON.parse(next.readers_json), prepareReaderAssignments(readers, ports));
      } else {
        assert.equal(actual, previous);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
