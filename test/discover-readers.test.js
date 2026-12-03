const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const script = readFileSync(path.join(__dirname, "../discover-session-hub-readers.ps1"), "utf8");
const source = /\$js = @'\r?\n([\s\S]+?)\r?\n'@/.exec(script)[1];

async function discover(ports) {
  let json;
  const console = { log: (value) => { json = value; }, error: (message) => assert.fail(message) };
  const requireFixture = (name) => {
    if (name === "./scanner-reader-identity") return require("../scanner-reader-identity");
    assert.equal(name, "serialport");
    return { SerialPort: { list: async () => ports } };
  };
  await vm.runInNewContext(source, { console, require: requireFixture, process: { exit: (code) => assert.fail(`unexpected exit ${code}`) } });
  return JSON.parse(json).items;
}

test("discovery uses serialport 12 and preserves different reader identities", async () => {
  const ports = [
    { path: "COM4", serialNumber: "reader-1", vendorId: "1234", productId: "5678" },
    { path: "COM7", pnpId: "reader-2" },
    { path: "COM8" },
    { manufacturer: "entry without a port" },
  ];
  assert.deepEqual((await discover(ports)).map(({ path, device_id, usb_id }) => [path, device_id, usb_id]), [
    ["COM4", "1234:5678/reader-1", "1234:5678"],
    ["COM7", "reader-2", ""],
    ["COM8", "COM8", ""],
  ]);
  assert.deepEqual(await discover([]), []);
});

test("discovery defaults to the package and selects its portable Node first", () => {
  assert.match(script, /\[string\]\$Root = \$PSScriptRoot/);
  assert.match(script, /\$node = Join-Path \$bridgeRoot 'node\.exe'[\s\S]*Test-Path -LiteralPath \$node -PathType Leaf[\s\S]*Get-Command node -CommandType Application/);
  assert.match(script, /Push-Location -LiteralPath \$bridgeRoot[\s\S]*\$js \| & \$node '-'[\s\S]*\$LASTEXITCODE -ne 0[\s\S]*finally\s*\{\s*Pop-Location/);
  assert.doesNotMatch(script, /Set-Content|readers-list\.js/);
  assert.match(script, /\$null -eq \$data\.items/);
});

test("Windows executes the packaged discovery without a PATH Node", { skip: process.platform !== "win32" }, () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const { spawnSync } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner discovery "));
  try {
    const portableNode = path.join(dir, "node.exe");
    try { fs.linkSync(process.execPath, portableNode); }
    catch (error) {
      if (error.code !== "EXDEV" && error.code !== "EPERM" && error.code !== "EACCES") throw error;
      fs.copyFileSync(process.execPath, portableNode);
    }
    const scriptFile = path.join(dir, "discover-session-hub-readers.ps1");
    fs.copyFileSync(path.join(__dirname, "../discover-session-hub-readers.ps1"), scriptFile);
    fs.copyFileSync(path.join(__dirname, "../scanner-reader-identity.js"), path.join(dir, "scanner-reader-identity.js"));
    const fixture = path.join(dir, "node_modules", "serialport");
    fs.mkdirSync(fixture, { recursive: true });
    fs.writeFileSync(path.join(fixture, "index.js"), 'exports.SerialPort = { list: async () => [{ path: "COM9", serialNumber: "fixture-reader" }] };');
    const runner = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // Preserve only the OS PATH entries, forcing runtime selection to the package.
    const systemPath = path.join(process.env.SystemRoot, "System32");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
    const result = spawnSync(runner, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile], {
      encoding: "utf8", cwd: os.tmpdir(), env: { ...env, Path: systemPath }, timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /COM9/);
    assert.match(result.stdout, /device_id: fixture-reader/);
    assert.equal(fs.existsSync(path.join(dir, "readers-list.js")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
