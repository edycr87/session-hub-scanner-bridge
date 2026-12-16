$ErrorActionPreference = 'Stop'
$file = Join-Path $PSScriptRoot '..\install-session-hub-scanner-auto.ps1'
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors -join [Environment]::NewLine) }
$names = 'Get-ServerUrl','Select-Readers','Wait-Readers','Start-ExistingTask'
$ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) |
    Where-Object { $_.Name -in $names } | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }

function New-Port($com, $usb, $device, $description = '') {
    [pscustomobject]@{ path = $com; usb_id = $usb; device_id = $device; description = $description }
}
function Assert-Throws($case, $pattern, [scriptblock]$operation) {
    try { & $operation; throw 'Unexpected success' }
    catch { if ($_.Exception.Message -notmatch $pattern) { throw "$case failed: $($_.Exception.Message)" } }
    "$case PASS"
}
$left = New-Port COM6 '1A86:5523' 'left-serial'
$right = New-Port COM7 '8888:0007' 'right-serial'
$other = New-Port COM8 '1111:2222' 'another-serial'
$bluetooth = New-Port COM9 '8888:0007' 'other' 'Bluetooth'
$ordered = @(Select-Readers -Ports @($right, $bluetooth, $left) -NonInteractive)
if ($ordered.Count -ne 2 -or $ordered[0].scanner_device_id -ne 'left-serial' -or $ordered[1].reader_id -ne 'reader-2') {
    throw 'USB selection is incorrect'
}
'Two USB readers, numeric COM order and Bluetooth exclusion: PASS'
Assert-Throws 'One reader' 'encontraron 1' { Select-Readers -Ports @($left) -NonInteractive }
Assert-Throws 'More than two' 'mas de dos' { Select-Readers -Ports @($left,$right,$other) -NonInteractive }
$duplicate = New-Port COM8 '1111:2222' 'left-serial'
Assert-Throws 'Ambiguous identity' 'no es unica' { Select-Readers -Ports @($left,$duplicate) -NonInteractive }
Assert-Throws 'Invalid server' 'HTTPS' { Get-ServerUrl 'http://sessionhub-test.invalid' }

$script:reads = 0
function Get-BridgeState {
    $script:reads++
    [pscustomobject]@{
        host_id = 'fixture-pc'
        host_state = 'ok'
        ws_ready = $script:reads -ge 3
        readers = @(
            [pscustomobject]@{ reader_id = 'reader-1'; serial_port = 'COM6'; state = 'open' },
            [pscustomobject]@{
                reader_id = 'reader-2'; serial_port = 'COM7'
                state = if ($script:reads -eq 3) { 'waiting' } else { 'open' }
            }
        )
    }
}
function Test-FreshState($State) { return $State -and $script:reads -ge 2 }
function Start-Sleep { param($Seconds) }
Wait-Readers @('reader-1','reader-2')
if ($script:reads -ne 4) { throw "Readiness was reported after $script:reads observations" }
'Readiness requires fresh state, registration and both open readers: PASS'

$script:starts = 0
function Get-CimInstance { param($Filter) return $null }
function Start-ScheduledTask { param($TaskName,$TaskPath) $script:starts++ }
$taskName = 'FixtureTask'
$root = $PSScriptRoot
$alreadyRunning = [pscustomobject]@{ State = 'Running'; TaskPath = '\' }
$ready = [pscustomobject]@{ State = 'Ready'; TaskPath = '\' }
$script:reads = 0
Start-ExistingTask $alreadyRunning
if ($script:starts -ne 0) { throw 'The installer tried to start an already running task' }
$script:reads = 0
Start-ExistingTask $ready
if ($script:starts -ne 1) { throw 'The installer failed to start the stopped task' }
'Existing task is started only when needed: PASS'
