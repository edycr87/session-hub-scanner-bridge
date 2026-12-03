const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (name) =>
  fs.readFileSync(path.join(root, name), "utf8").replace(/^\uFEFF/, "");
const runner = read("run-session-hub-bridge.ps1");
const tray = read("tray-session-hub-bridge.ps1");
const fn = (text, name) => {
  const start = text.indexOf("function " + name);
  assert.ok(start >= 0, "missing function " + name);
  const next = text.indexOf("\nfunction ", start + 10);
  return text.slice(start, next < 0 ? undefined : next);
};

test("the SYSTEM task owns the foreground bridge lifetime and rejects concurrent starts without replacing it", () => {
  const start = fn(runner, "Start-Bridge");
  assert.match(start, /ConvertTo-WindowsProcessArgumentList -Values @\(\$bridgeCommand\.ArgumentList\)/);
  assert.match(start, /Rotate-BridgeLogs/);
  assert.match(start, /Start-Process[\s\S]*-RedirectStandardOutput \$out[\s\S]*-RedirectStandardError \$err[\s\S]*-Wait[\s\S]*-PassThru/);
  assert.doesNotMatch(start, /& \$bridgeCommand\.FilePath @bridgeCommand\.ArgumentList/);
  assert.match(start, /Bridge foreground exit/);
  assert.match(start, /Enter-BridgeLifetimeMutex/);
  assert.match(start, /another bridge launcher owns this installed root/);
  assert.match(start, /bridge process already active for this installed root/);
  assert.doesNotMatch(start, /Stop-RunningBridge/);
  assert.match(start, /fresh OTA drain request remains active/);
  assert.match(start, /Removed expired update-drain\.request/);

  const task = fn(runner, "Ensure-TaskAction");
  assert.match(task, /-UserId 'NT AUTHORITY\\SYSTEM' -LogonType ServiceAccount/);
  assert.match(task, /-MultipleInstances IgnoreNew/);
  assert.match(task, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(task, /-RootArg \$root/);
  assert.doesNotMatch(task, /SharedSecret|shared_secret|SESSION_HUB_SCANNER_SHARED_SECRET/);

  const stop = fn(runner, "Stop-Task");
  assert.match(stop, /Stop-ScheduledTask -TaskName \$TaskName -ErrorAction Stop/);
  assert.match(stop, /Wait-TaskStopped -TimeoutSeconds 15/);
  assert.match(stop, /Stop-RunningBridge -TimeoutSeconds 15/);
  assert.match(stop, /Get-RunningBridgeProcesses/);
});

test("the bridge lock and stop ownership are global and bounded by installed Root", () => {
  const mutex = fn(runner, "Get-BridgeLifetimeMutexName");
  assert.match(mutex, /Global\\SessionHubScannerBridge-/);
  assert.match(mutex, /\$root\.ToLowerInvariant\(\)/);
  assert.match(fn(runner, "Enter-BridgeLifetimeMutex"), /\[Threading\.Mutex\]::new\(\$true, \$name, \[ref\]\$created\)/);
  const find = fn(runner, "Find-RunningBridgeProcesses");
  assert.match(find, /\$inThisRoot = \$normalized\.Contains\(\$root\.ToLowerInvariant\(\)\)/);
  assert.match(find, /skipped by root mismatch/);
  assert.match(find, /Test-CommandLineHasExactPath -CommandLine \$proc\.CommandLine -Path \$bridgeScript/);
  assert.match(find, /skipped by exact path mismatch/);
  assert.doesNotMatch(find, /host-id mismatch/);
  const stop = fn(runner, "Stop-RunningBridge");
  assert.match(stop, /\$processId = \[int\]\$proc\.ProcessId/);
  assert.match(stop, /Stop-Process -Id \$processId -Force -ErrorAction Stop/);
  const catchBlock = /catch \{([\s\S]*?)\n    \}/.exec(stop);
  assert.ok(catchBlock, "missing stop catch block");
  assert.doesNotMatch(catchBlock[1], /\$_\.ProcessId/);
  assert.match(stop, /Wait-BridgeStopped -TimeoutSeconds \$TimeoutSeconds/);
});

test("PS5.1 launch quoting, native UTF-8 redirection and prior-log retention are explicit", () => {
  const quote = fn(runner, "ConvertTo-WindowsProcessArgument");
  assert.match(quote, /CommandLineToArgvW-compatible quoting/);
  assert.match(quote, /\[regex\]::Replace\(\$Value,/);
  assert.match(quote, /\$1\$1\\"/);
  assert.match(fn(runner, "ConvertTo-WindowsProcessArgumentList"), /-join ' '/);
  const rotate = fn(runner, "Rotate-BridgeLog");
  assert.match(rotate, /\$previous = \$Path \+ '\.previous'/);
  assert.match(rotate, /Move-Item -LiteralPath \$Path -Destination \$previous/);
  assert.match(fn(runner, "Rotate-BridgeLogs"), /Rotate-BridgeLog -Path \$out/);
  assert.match(fn(runner, "Rotate-BridgeLogs"), /Rotate-BridgeLog -Path \$err/);
  const env = fn(runner, "Set-BridgeEnv");
  assert.doesNotMatch(env, /Exception\.Message/);
  assert.doesNotMatch(env, /BaseUrl=\$BaseUrl/);
});

test("the tray mutex permits one icon per installed root and interactive session", () => {
  assert.match(tray, /\$sessionId = \[Diagnostics\.Process\]::GetCurrentProcess\(\)\.SessionId/);
  assert.match(tray, /Local\\SessionHubScannerBridgeTray-\$sessionId-/);
  assert.match(tray, /\[Threading\.Mutex\]::new\(\$true, \$trayMutexName, \[ref\]\$createdTrayMutex\)/);
  assert.match(tray, /if \(-not \$createdTrayMutex\)[\s\S]*?exit 0/);
  assert.match(tray, /\$script:TrayMutex\.ReleaseMutex\(\)/);
  assert.match(tray, /\$script:TrayMutex\.Dispose\(\)/);

  const startTray = fn(runner, "Start-TrayTask");
  assert.match(startTray, /Get-RunningTrayProcesses/);
  assert.match(startTray, /tray is already active for \$root/);
  assert.doesNotMatch(startTray, /Stop-RunningTrayProcesses/);
  const trayProcesses = fn(runner, "Get-RunningTrayProcesses");
  assert.match(trayProcesses, /CommandLine\.ToLowerInvariant\(\)\.Contains\(\$root\.ToLowerInvariant\(\)\)/);
});

test("task and tray task preserve the installed Root in their actions", () => {
  assert.match(fn(runner, "New-TaskActionArgumentString"), /'-Root',\s*\('\"' \+ \$RootArg \+ '\"'\)/);
  assert.match(fn(runner, "New-TrayTaskActionArgumentString"), /'-Root',\s*\('\"' \+ \$RootArg \+ '\"'\)/);
  assert.match(fn(runner, "Ensure-TrayTaskAction"), /-RootArg \$root/);
  assert.match(fn(runner, "Ensure-TrayTaskAction"), /-MultipleInstances IgnoreNew/);
  assert.match(fn(runner, "Ensure-TrayTaskAction"), /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
});
