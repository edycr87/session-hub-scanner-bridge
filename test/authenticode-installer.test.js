const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
const build = read("build-session-hub-scanner-installer-exe.ps1");
const launcher = read("installer-launcher.js");
const installer = read("install-session-hub-scanner.ps1");
const fn = (text, name) => {
  const start = text.indexOf("function " + name);
  assert.ok(start >= 0, "missing function " + name);
  const next = text.indexOf("\nfunction ", start + 10);
  return text.slice(start, next < 0 ? undefined : next);
};

test("the signed executable embeds a hashed payload manifest with an explicit HTTPS deployment origin", () => {
  assert.match(build, /\[string\]\$DeploymentOrigin = ''/);
  assert.match(build, /ConvertTo-HttpsOrigin -Value \$DeploymentOrigin -Name 'DeploymentOrigin'/);
  assert.match(fn(build, "Get-PayloadManifest"), /session-hub-scanner-installer-payload\/v1/);
  assert.match(fn(build, "Get-PayloadManifest"), /Get-FileHash -LiteralPath \$_.FullName -Algorithm SHA256/);
  assert.match(build, /\$marker = '\/\*__SESSION_HUB_PAYLOAD_MANIFEST__\*\/ null'/);
  assert.match(build, /\$launcherTemplate\.IndexOf\(\$marker, \[StringComparison\]::Ordinal\)/);
  assert.match(build, /\$launcherTemplate\.LastIndexOf\(\$marker, \[StringComparison\]::Ordinal\)/);
  assert.doesNotMatch(build, /\$launcherTemplate\.Split\(\$marker\)/);
  assert.match(build, /\$launcherTemplate\.Replace\(\$marker, \$manifestJson\)/);
  assert.match(build, /pkg \$embeddedLauncher/);
  assert.doesNotMatch(build, /pkg \(Join-Path \$source 'installer-launcher\.js'\)/);
  assert.doesNotMatch(build, /Copy-Item -Path \$launcher -Destination \$payload/);
});

test("Authenticode release mode requires a chosen certificate, timestamp URL with path, UAC manifest and post-sign verification", () => {
  assert.match(build, /\[ValidateSet\('UnsignedQA', 'Authenticode'\)\]/);
  assert.match(build, /SigningThumbprint es obligatorio/);
  const sign = fn(build, "Sign-AndVerifyInstaller");
  assert.match(fn(build, "ConvertTo-HttpsTimestampUrl"), /\$uri\.AbsolutePath -eq '\/'/);
  assert.match(sign, /Set-AuthenticodeSignature/);
  assert.match(sign, /-TimestampServer \$timestamp/);
  assert.match(sign, /Get-AuthenticodeSignature/);
  assert.match(sign, /TimeStamperCertificate/);
  assert.match(sign, /Thumbprint/);
  assert.match(build, /UNSIGNED_QA: ejecutable generado sin Authenticode/);
  assert.match(fn(build, "Resolve-MtExe"), /MtExePath debe ser la ruta absoluta/);
  assert.match(fn(build, "Embed-RequireAdministratorManifest"), /requireAdministrator/);
  assert.match(build, /Embed-RequireAdministratorManifest -Path \$installerExe -MtExe \$mtExe/);
  assert.ok(build.indexOf("Embed-RequireAdministratorManifest") < build.indexOf("Sign-AndVerifyInstaller -Path $installerExe"));
  assert.doesNotMatch(build, /Import-PfxCertificate|Export-PfxCertificate|ConvertTo-SecureString/);
});

test("the embedded launcher verifies and snapshots payload bytes before invoking PowerShell", () => {
  assert.match(launcher, /const EMBEDDED_PAYLOAD_MANIFEST = \/\*__SESSION_HUB_PAYLOAD_MANIFEST__\*\/ null/);
  const verify = fn(launcher, "verifyAndStageEmbeddedPayload");
  assert.match(verify, /PAYLOAD_MANIFEST_INVALID/);
  assert.match(verify, /isHttpsOrigin\(manifest\.deployment_origin\)/);
  assert.match(verify, /fs\.copyFileSync\(source, target, fs\.constants\.COPYFILE_EXCL\)/);
  assert.match(verify, /sha256File\(target\) !== entry\.sha256\.toLowerCase\(\)/);
  assert.match(verify, /install-session-hub-scanner\.ps1/);
  assert.match(launcher, /process\.once\("exit", cleanupStagedPayload\)/);
  assert.match(verify, /hardenWindowsStage\(stagedRoot\)/);
  assert.match(fn(launcher, "hardenWindowsStage"), /S-1-5-18/);
  assert.match(fn(launcher, "hardenWindowsStage"), /S-1-5-32-544/);
  assert.match(fn(launcher, "resolveSystemPowerShell"), /WindowsPowerShell/);
  const resolve = fn(launcher, "resolveInstallerScript");
  assert.match(resolve, /if \(EMBEDDED_PAYLOAD_MANIFEST\) return verifyAndStageEmbeddedPayload\(\)/);
  assert.match(resolve, /UNSIGNED_QA_SOURCE_ONLY/);
});

function makeEmbeddedLauncher(dir, origin = "https://deploy.example") {
  const payload = path.join(dir, "payload");
  fs.mkdirSync(payload);
  const installer = path.join(payload, "install-session-hub-scanner.ps1");
  fs.writeFileSync(installer, "Write-Output 'verified'\n");
  const bytes = fs.readFileSync(installer);
  const manifest = {
    schema: "session-hub-scanner-installer-payload/v1",
    deployment_origin: origin,
    files: [{ path: "install-session-hub-scanner.ps1", sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length }],
  };
  const executableSource = path.join(dir, "installer-launcher.embedded.js");
  fs.writeFileSync(executableSource, launcher.replace("/*__SESSION_HUB_PAYLOAD_MANIFEST__*/ null", JSON.stringify(manifest)));
  return { installer, executableSource };
}

test("packaged zero-argument plan is pinned to its embedded origin and enrolls without PowerShell", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner-authenticode-plan-"));
  try {
    const { executableSource } = makeEmbeddedLauncher(dir);
    const result = spawnSync(process.execPath, [executableSource, "--print-packaged-plan"], {
      cwd: os.tmpdir(),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      schema: "session-hub-scanner-packaged-plan/v1",
      deployment_origin: "https://deploy.example",
      enroll: true,
      install_root: "\\SessionHubScannerBridge",
      auto_reader_usb_ids: null,
    });
    const override = spawnSync(process.execPath, [executableSource, "--base-url", "https://other.example", "--print-packaged-plan"], {
      cwd: os.tmpdir(),
      encoding: "utf8",
    });
    assert.notEqual(override.status, 0);
    assert.match(override.stderr, /origin distinto/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the first packaged enrollment delegates credential preservation to the installer", () => {
  assert.match(launcher, /installArgs\.push\("-Enroll"\)/);
  assert.match(launcher, /addPowerShellArg\(installArgs, "BaseUrl", embeddedOrigin\)/);
  assert.match(installer, /'enrollment_credential'/);
  assert.match(installer, /if \(\$Enroll -and -not \$script:PreservedOptionalConfig\.enrollment_credential\)/);
});

test("a signed-launcher payload hash failure is rejected before PowerShell can run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner-authenticode-"));
  try {
    const { installer, executableSource } = makeEmbeddedLauncher(dir);
    fs.writeFileSync(installer, "Write-Output 'tampered'\n");
    const result = spawnSync(process.execPath, [executableSource, "--plan-only"], {
      cwd: os.tmpdir(),
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /PAYLOAD_HASH_INVALID/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
