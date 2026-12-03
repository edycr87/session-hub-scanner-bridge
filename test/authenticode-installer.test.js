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
  assert.match(fn(build, "Get-PayloadManifest"), /Get-Sha256Hex -LiteralPath \$_.FullName/);
  assert.match(fn(build, "Get-Sha256Hex"), /\[Security\.Cryptography\.SHA256\]::Create\(\)/);
  assert.match(fn(build, "Get-Sha256Hex"), /ComputeHash\(\$stream\)/);
  assert.doesNotMatch(build, /Get-FileHash/);
  assert.match(build, /\$marker = '\/\*__SESSION_HUB_PAYLOAD_MANIFEST__\*\/ null'/);
  assert.match(build, /\$launcherTemplate\.IndexOf\(\$marker, \[StringComparison\]::Ordinal\)/);
  assert.match(build, /\$launcherTemplate\.LastIndexOf\(\$marker, \[StringComparison\]::Ordinal\)/);
  assert.doesNotMatch(build, /\$launcherTemplate\.Split\(\$marker\)/);
  assert.match(build, /\$utf8 = \[System\.Text\.UTF8Encoding\]::new\(\$false, \$true\)/);
  assert.match(build, /\$launcherTemplate = \[IO\.File\]::ReadAllText\(\$launcher, \$utf8\)/);
  assert.match(build, /\$launcherTemplate\.Replace\(\$marker, \$manifestJson\)/);
  assert.ok(build.includes("$nodeVersion -notmatch '^v22\\.'"));
  assert.match(build, /--experimental-sea-config \$seaConfigPath/);
  assert.match(build, /npx --yes postject@1\.0\.0-alpha\.6 \$installerExe NODE_SEA_BLOB \$seaBlob/);
  assert.match(build, /--sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2/);
  assert.doesNotMatch(build, /\bpkg@|\bpkg \$embeddedLauncher/);
  assert.doesNotMatch(build, /Copy-Item -Path \$launcher -Destination \$payload/);
});

test("Node 22 locally prepares the launcher CJS SEA blob", { skip: !process.versions.node.startsWith("22.") }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner-sea-preparation-"));
  try {
    const main = path.join(dir, "installer-launcher.embedded.js");
    const blob = path.join(dir, "installer.sea.blob");
    const config = path.join(dir, "installer.sea-config.json");
    fs.writeFileSync(main, launcher.replace("/*__SESSION_HUB_PAYLOAD_MANIFEST__*/ null", JSON.stringify({ schema: "session-hub-scanner-installer-payload/v1", deployment_origin: "https://deploy.example", files: [] })));
    fs.writeFileSync(config, JSON.stringify({
      main,
      output: blob,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      execArgvExtension: "none",
    }));
    const prepared = spawnSync(process.execPath, ["--experimental-sea-config", config], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(prepared.status, 0, `${prepared.stdout}\n${prepared.stderr}`);
    assert.ok(fs.statSync(blob).size > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("documentation and build output do not advertise rejected signed-EXE overrides", () => {
  const readme = read("README.md");
  assert.match(readme, /el EXE firmado no acepta `--base-url`, `--enroll`, `--manifest-url`/);
  assert.match(readme, /las únicas opciones del EXE firmado son `--install-root <ruta>` y `--auto-reader-usb-ids <vid:pid,\.\.\.>`/);
  assert.match(build, /Uso del EXE firmado: ejecútelo sin argumentos; el origin y -Enroll están embebidos\./);
  assert.match(build, /El EXE firmado rechaza --base-url, --manifest-url y cualquier otro override operativo\./);
});

function windowsPowerShell() {
  return path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function windowsSdkMt() {
  const binRoot = path.join(process.env["ProgramFiles(x86)"], "Windows Kits", "10", "bin");
  const versions = fs.readdirSync(binRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
  for (const version of versions) {
    const mt = path.join(binRoot, version, "x64", "mt.exe");
    if (fs.existsSync(mt)) return mt;
  }
  throw new Error("WINDOWS_SDK_MT_NOT_FOUND");
}

function elevatedWindowsToken() {
  const result = spawnSync(windowsPowerShell(), [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "[bool]([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  ], { encoding: "utf8" });
  return result.status === 0 && result.stdout.trim().toLowerCase() === "true";
}

test("Windows only: Node SEA executable keeps its boot and PE manifest after injection", { skip: process.platform !== "win32" }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner-authenticode-real-build-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, "output");
  const mt = windowsSdkMt();
  const buildResult = spawnSync(windowsPowerShell(), [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join(root, "build-session-hub-scanner-installer-exe.ps1"),
    "-SourceRoot",
    root,
    "-OutputDir",
    output,
    "-DeploymentOrigin",
    "https://deploy.example",
    "-MtExePath",
    mt,
    "-SigningMode",
    "UnsignedQA",
    "-Overwrite",
  ], { cwd: root, encoding: "utf8", timeout: 10 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(buildResult.status, 0, `${buildResult.stdout}\n${buildResult.stderr}`);
  const exe = path.join(output, "SessionHubScannerBridgeInstaller.exe");
  assert.equal(fs.existsSync(exe), true);
  assert.ok(fs.readFileSync(exe).includes(Buffer.from("NODE_SEA_BLOB")));

  const extractedManifest = path.join(dir, "installer.manifest.xml");
  // spawnSync invokes mt.exe directly: the resource selector is one argv item,
  // so the semicolon cannot be interpreted by a shell.
  const inputResource = `-inputresource:${exe};#1`;
  const extract = spawnSync(mt, [
    inputResource,
    `-out:${extractedManifest}`,
  ], { encoding: "utf8", timeout: 30_000 });
  assert.equal(extract.status, 0, `${extract.stdout}\n${extract.stderr}`);
  assert.match(fs.readFileSync(extractedManifest, "utf8"), /requestedExecutionLevel level="requireAdministrator"/);

  assert.equal(elevatedWindowsToken(), true, "WINDOWS_RUNNER_NOT_ELEVATED_FOR_PACKAGED_BOOT");
  const rejected = spawnSync(exe, ["--not-permitted"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const bootOutput = `${rejected.stdout}\n${rejected.stderr}`;
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /^El paquete firmado sólo admite --install-root y --auto-reader-usb-ids\.$/m);
  assert.doesNotMatch(bootOutput, /NOT_ADMIN|Puesto:|SCANNER_ENROLLMENT/);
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
  const embed = fn(build, "Embed-RequireAdministratorManifest");
  assert.match(embed, /requireAdministrator/);
  assert.match(embed, /\$outputResource = "-outputresource:\$Path;#1"/);
  assert.match(embed, /& \$MtExe -nologo -manifest \$manifestPath \$outputResource/);
  assert.doesNotMatch(embed, /"-manifest:\$manifestPath"/);
  assert.match(fn(build, "Resolve-SigntoolExe"), /signtool\.exe/);
  assert.match(fn(build, "Remove-ExistingAuthenticodeSignature"), /signtool\.exe no pudo quitar/);
  assert.match(build, /Remove-ExistingAuthenticodeSignature -Path \$installerExe -SigntoolExe \$signtoolExe/);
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
      install_root: `${process.env.ProgramData || ""}\\SessionHubScannerBridge`,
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
  assert.match(installer, /if \(\$Enroll -and -not \$script:PreservedOptionalConfig\.enrollment_credential -and -not \$config\.SharedSecret\)/);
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
