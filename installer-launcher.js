const { spawnSync } = require("child_process");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const process = global.process;
const fs = require("fs");

// In a Node SEA, __dirname is the directory of process.execPath; in source
// QA it remains this file's directory. Neither mode consults cwd.
const launcherDir = __dirname;
// build-session-hub-scanner-installer-exe.ps1 replaces this exact marker in
// the CommonJS source passed to the Node SEA builder. A signed executable therefore carries the hashes
// it enforces; it never trusts an external manifest next to mutable scripts.
const EMBEDDED_PAYLOAD_MANIFEST = /*__SESSION_HUB_PAYLOAD_MANIFEST__*/ null;
let stagedPayloadDir = null;

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function payloadPath(root, relative) {
  if (
    typeof relative !== "string" ||
    !relative ||
    relative.includes("\\") ||
    relative.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("PAYLOAD_PATH_INVALID");
  const target = path.resolve(root, ...relative.split("/"));
  if (!target.startsWith(root + path.sep)) throw new Error("PAYLOAD_PATH_INVALID");
  return target;
}

function isHttpsOrigin(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    );
  } catch (_) {
    return false;
  }
}

function canonicalHttpsOrigin(value) {
  if (!isHttpsOrigin(value)) return null;
  return new URL(value).origin;
}

function systemExecutable(name) {
  if (process.platform !== "win32") throw new Error("WINDOWS_REQUIRED");
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot))
    throw new Error("SYSTEM_ROOT_INVALID");
  const file = path.win32.join(systemRoot, "System32", ...name);
  if (!fs.existsSync(file)) throw new Error("SYSTEM_EXECUTABLE_MISSING");
  return file;
}

function hardenWindowsStage(stageRoot) {
  if (process.platform !== "win32") return;
  const icacls = systemExecutable(["icacls.exe"]);
  const result = spawnSync(
    icacls,
    [
      stageRoot,
      "/inheritance:r",
      "/grant:r",
      "*S-1-5-18:(OI)(CI)(F)",
      "*S-1-5-32-544:(OI)(CI)(F)",
    ],
    { windowsHide: true },
  );
  if (result.error || result.status !== 0) throw new Error("PAYLOAD_STAGE_ACL_FAILED");
}

function resolveSystemPowerShell() {
  return systemExecutable(["WindowsPowerShell", "v1.0", "powershell.exe"]);
}

function verifyAndStageEmbeddedPayload() {
  const manifest = EMBEDDED_PAYLOAD_MANIFEST;
  if (
    !manifest ||
    manifest.schema !== "session-hub-scanner-installer-payload/v1" ||
    !isHttpsOrigin(manifest.deployment_origin) ||
    !Array.isArray(manifest.files) ||
    !manifest.files.length
  )
    throw new Error("PAYLOAD_MANIFEST_INVALID");
  const payloadRoot = path.resolve(launcherDir, "payload");
  if (!fs.statSync(payloadRoot).isDirectory()) throw new Error("PAYLOAD_MISSING");
  const stagedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-hub-installer-"));
  try {
    fs.chmodSync(stagedRoot, 0o700);
    hardenWindowsStage(stagedRoot);
    const names = new Set();
    for (const entry of manifest.files) {
      if (
        !entry ||
        typeof entry.path !== "string" ||
        !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        names.has(entry.path)
      )
        throw new Error("PAYLOAD_MANIFEST_INVALID");
      names.add(entry.path);
      const source = payloadPath(payloadRoot, entry.path);
      const sourceStat = fs.lstatSync(source);
      if (!sourceStat.isFile() || sourceStat.size !== entry.size)
        throw new Error("PAYLOAD_FILE_INVALID");
      const target = payloadPath(stagedRoot, entry.path);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      if (sha256File(target) !== entry.sha256.toLowerCase())
        throw new Error("PAYLOAD_HASH_INVALID");
    }
    const installer = payloadPath(stagedRoot, "install-session-hub-scanner.ps1");
    if (!names.has("install-session-hub-scanner.ps1") || !fs.existsSync(installer))
      throw new Error("PAYLOAD_INSTALLER_MISSING");
    stagedPayloadDir = stagedRoot;
    return installer;
  } catch (error) {
    fs.rmSync(stagedRoot, { recursive: true, force: true });
    throw error;
  }
}

function cleanupStagedPayload() {
  if (!stagedPayloadDir) return;
  fs.rmSync(stagedPayloadDir, { recursive: true, force: true });
  stagedPayloadDir = null;
}
process.once("exit", cleanupStagedPayload);

function resolveInstallerScript() {
  if (EMBEDDED_PAYLOAD_MANIFEST) return verifyAndStageEmbeddedPayload();
  // UNSIGNED_QA_SOURCE_ONLY: this source file is not a deployable signed artifact. Its
  // external lookup exists only for explicitly unsigned developer/QA runs;
  // the SEA builder always receives a generated source with an embedded manifest.
  const candidatePaths = [
    launcherDir,
    path.join(launcherDir, "payload"),
    process.cwd(),
    path.join(process.cwd(), "payload"),
  ];

  for (let i = 0; i < candidatePaths.length; i += 1) {
    const candidate = path.join(
      candidatePaths[i],
      "install-session-hub-scanner.ps1",
    );
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function toBoolean(value, fallback = null) {
  if (value === undefined || value === null) {
    return fallback;
  }
  const normalized = `${value}`.trim().toLowerCase();
  if (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  ) {
    return true;
  }
  if (
    normalized === "0" ||
    normalized === "false" ||
    normalized === "no" ||
    normalized === "off"
  ) {
    return false;
  }
  return fallback;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = "true";
    }
  }
  return out;
}

function addPowerShellArg(output, key, value) {
  if (value === undefined || value === null || `${value}`.trim() === "") {
    return;
  }
  output.push(`-${key}`);
  output.push(String(value));
}

function addPowerShellBoolArg(output, key, value) {
  if (value === undefined) {
    return;
  }
  output.push(`-${key}`);
  output.push(value ? "1" : "0");
}

// Reads only the saved server address of a previous installation. Nothing else
// from the (private) configuration is read, kept or passed along.
function storedBaseUrl(installRoot) {
  try {
    const text = fs
      .readFileSync(path.join(installRoot, "scanner-bridge-config.json"), "utf8")
      .replace(/^\uFEFF/, "");
    const value = JSON.parse(text).base_url;
    return typeof value === "string" && /^https?:\/\/\S+/.test(value.trim())
      ? value.trim()
      : "";
  } catch (_) {
    return "";
  }
}

function startInstaller(pwsh, installArgs) {
  const result = spawnSync(pwsh, installArgs, { stdio: "inherit" });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

function main() {
  const installerScript = resolveInstallerScript();
  if (!installerScript) {
    console.error(
      "No se encuentra el instalador: install-session-hub-scanner.ps1",
    );
    console.error(`Ruta base: ${launcherDir}`);
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const packaged = Boolean(EMBEDDED_PAYLOAD_MANIFEST);
  const embeddedOrigin = packaged
    ? canonicalHttpsOrigin(EMBEDDED_PAYLOAD_MANIFEST.deployment_origin)
    : null;
  if (packaged && !embeddedOrigin) {
    console.error("El ejecutable firmado no contiene un origin HTTPS válido.");
    process.exit(1);
  }
  if (packaged) {
    const allowed = new Set([
      "install-root",
      "auto-reader-usb-ids",
      "base-url",
      "print-packaged-plan",
    ]);
    if (Object.keys(args).some((key) => !allowed.has(key))) {
      console.error("El paquete firmado sólo admite --install-root y --auto-reader-usb-ids.");
      process.exit(1);
    }
    const requestedOrigin = args["base-url"] || args.baseurl;
    if (requestedOrigin && canonicalHttpsOrigin(requestedOrigin) !== embeddedOrigin) {
      console.error("El paquete firmado no acepta un origin distinto al origin embebido.");
      process.exit(1);
    }
  }
  const installArgs = [
    "-NoProfile",
    "-NoLogo",
    "-ExecutionPolicy",
    "Bypass",
    "-WindowStyle",
    "Hidden",
    "-File",
    installerScript,
  ];

  // No shared defaults. The server address is the one given with --base-url or,
  // in a reinstall, the one explicitly saved by the previous installation (the
  // same rule as the .ps1 installer). With neither, it stops with a clear error.
  const installRoot =
    args["install-root"] ||
    args.installroot ||
    `${process.env.ProgramData || ""}\\SessionHubScannerBridge`;
  if (packaged) {
    const plan = {
      schema: "session-hub-scanner-packaged-plan/v1",
      deployment_origin: embeddedOrigin,
      enroll: true,
      install_root: installRoot,
      auto_reader_usb_ids: args["auto-reader-usb-ids"] || null,
    };
    if (toBoolean(args["print-packaged-plan"], false)) {
      process.stdout.write(JSON.stringify(plan) + "\n");
      return;
    }
    const pwsh = resolveSystemPowerShell();
    installArgs.splice(3, 0, "-STA");
    installArgs.push("-Enroll");
    addPowerShellArg(installArgs, "BaseUrl", embeddedOrigin);
    addPowerShellArg(installArgs, "InstallRoot", installRoot);
    addPowerShellArg(installArgs, "AutoReaderUsbIds", args["auto-reader-usb-ids"]);
    return startInstaller(pwsh, installArgs);
  }
  const pwsh = process.platform === "win32" ? "powershell.exe" : "powershell";
  if (toBoolean(args["reconfigure-readers"], false)) {
    const allowed = new Set(["reconfigure-readers", "readers-json", "install-root"]);
    if (!args["readers-json"] || Object.keys(args).some((key) => !allowed.has(key))) {
      console.error("--reconfigure-readers sólo acepta --readers-json y --install-root.");
      process.exit(1);
    }
    installArgs.push("-ReconfigureReaders");
    addPowerShellArg(installArgs, "ReadersJson", args["readers-json"]);
    addPowerShellArg(installArgs, "InstallRoot", installRoot);
    return startInstaller(pwsh, installArgs);
  }
  const baseUrl =
    args["base-url"] || args.baseurl || storedBaseUrl(installRoot) || "";
  if (toBoolean(args.enroll, false)) {
    const allowed = new Set(["enroll", "base-url", "install-root", "auto-reader-usb-ids"]);
    if (!baseUrl || Object.keys(args).some((key) => !allowed.has(key))) {
      console.error("--enroll requiere --base-url o una dirección guardada. También permite --install-root y --auto-reader-usb-ids.");
      process.exit(1);
    }
    installArgs.splice(3, 0, "-STA");
    installArgs.push("-Enroll");
    addPowerShellArg(installArgs, "BaseUrl", baseUrl);
    addPowerShellArg(installArgs, "InstallRoot", installRoot);
    addPowerShellArg(installArgs, "AutoReaderUsbIds", args["auto-reader-usb-ids"]);
    return startInstaller(pwsh, installArgs);
  }
  // With --archive-legacy the migrator can take the address from the old
  // installation (it is not secret); the installer still fails clearly if it
  // cannot.
  const archiveLegacy = toBoolean(args["archive-legacy"] || args.archivelegacy, false);
  const planOnly = toBoolean(args["plan-only"] || args.planonly, false);
  if (!`${baseUrl}`.trim() && !archiveLegacy && !planOnly) {
    console.error(
      "Falta --base-url (direccion del servidor) y no hay una direccion guardada en una instalacion anterior. No hay direccion por defecto: no se instala.",
    );
    process.exit(1);
  }
  addPowerShellArg(
    installArgs,
    "KeepHostId",
    args["keep-host-id"] || args.keephostid || "",
  );
  addPowerShellArg(
    installArgs,
    "HostId",
    args["host-id"] || args.hostid || "",
  );
  addPowerShellArg(
    installArgs,
    "DisplayName",
    args["display-name"] || args.displayname || "",
  );
  addPowerShellArg(installArgs, "BaseUrl", baseUrl);
  addPowerShellArg(
    installArgs,
    "SerialPort",
    args["serial-port"] || args.serialport || "",
  );
  addPowerShellArg(
    installArgs,
    "ReaderUsbId",
    args["reader-usb-id"] || args.readerusbid || "",
  );
  addPowerShellArg(
    installArgs,
    "ReaderDeviceId",
    args["reader-device-id"] || args.readerdeviceid || "",
  );
  addPowerShellArg(
    installArgs,
    "ReadersJson",
    args.readers || args["readers-json"] || args.readersjson || "",
  );
  addPowerShellArg(
    installArgs,
    "SharedSecret",
    args["shared-secret"] || args.sharedsecret || "",
  );
  addPowerShellArg(installArgs, "Symbology", args.symbology || "");
  addPowerShellArg(
    installArgs,
    "SerialFallback",
    args["serial-fallback"] || args.serialfallback || "false",
  );
  addPowerShellArg(
    installArgs,
    "SerialInteractive",
    args["serial-interactive"] || args.serialinteractive || "false",
  );
  addPowerShellArg(
    installArgs,
    "TaskName",
    args["task-name"] || args.taskname || "SessionHubScannerBridge",
  );
  addPowerShellArg(
    installArgs,
    "TrayTaskName",
    args["tray-task-name"] ||
      args.traytaskname ||
      "SessionHubScannerBridgeTray",
  );
  addPowerShellArg(
    installArgs,
    "UpdaterTaskName",
    args["updater-task-name"] ||
      args.updatertaskname ||
      "SessionHubScannerBridgeUpdater",
  );
  addPowerShellArg(
    installArgs,
    "InstallRoot",
    args["install-root"] ||
      args.installroot ||
      `${process.env.ProgramData}\\SessionHubScannerBridge`,
  );
  addPowerShellArg(
    installArgs,
    "UpdateManifestUrl",
    args["manifest-url"] ||
      args.manifesturl ||
      args["update-manifest-url"] ||
      args.updatemanifesturl ||
      "",
  );
  addPowerShellArg(
    installArgs,
    "UpdateChannel",
    args["update-channel"] || args.updatechannel || "stable",
  );
  addPowerShellArg(
    installArgs,
    "UpdateIntervalMinutes",
    args["update-interval-minutes"] || args.updateintervalminutes || "240",
  );

  const startTask = toBoolean(args["start-task"], true);
  if (startTask !== null) {
    addPowerShellBoolArg(installArgs, "StartTask", startTask);
  }

  const installTray = toBoolean(args["install-tray"], true);
  if (installTray !== null) {
    addPowerShellBoolArg(installArgs, "InstallTray", installTray);
  }

  const startTrayTask = toBoolean(args["start-tray-task"], true);
  if (startTrayTask !== null) {
    addPowerShellBoolArg(installArgs, "StartTrayTask", startTrayTask);
  }

  const installUpdater = toBoolean(args["install-updater"], true);
  if (installUpdater !== null) {
    addPowerShellBoolArg(installArgs, "InstallUpdater", installUpdater);
  }

  const startUpdaterTask = toBoolean(args["start-updater-task"], true);
  if (startUpdaterTask !== null) {
    addPowerShellBoolArg(installArgs, "StartUpdaterTask", startUpdaterTask);
  }

  // Switches: explicit consent to set aside an unverifiable earlier installation
  // (nothing is deleted), or a plan-only run that changes nothing.
  if (archiveLegacy) installArgs.push("-ArchiveLegacy");
  if (planOnly) installArgs.push("-PlanOnly");

  startInstaller(pwsh, installArgs);
}

main();
