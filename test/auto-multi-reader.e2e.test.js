const test = require("node:test");
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const path = require("node:path");
const { WebSocketServer } = require("ws");

const root = path.resolve(__dirname, "..");
const bridge = path.join(root, "bridge.js");
const fake = path.join(__dirname, "fixtures", "fake-serialport.js");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const left = {
  path: "COM3",
  vendorId: "0c2e",
  productId: "0b61",
  serialNumber: "LEFT-001",
};
const right = {
  path: "COM7",
  vendorId: "05e0",
  productId: "1200",
  serialNumber: "RIGHT-002",
};
const allowlist = "0C2E:0B61,05e0:1200";

async function eventually(predicate, message, ticks = 160) {
  for (let i = 0; i < ticks; i += 1) {
    if (predicate()) return;
    await sleep(25);
  }
  assert.fail(message);
}
function ack(entry) {
  entry.socket.send(
    JSON.stringify({
      type: "scanner.ack",
      payload: { scan_id: entry.message.payload.scan_id, ok: true },
    }),
  );
}
async function start(options = {}) {
  const messages = [];
  const server = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket) =>
    socket.on("message", (raw) => {
      const message = JSON.parse(raw);
      const entry = { socket, message };
      messages.push(entry);
      if (message.type === "scanner.register")
        socket.send(JSON.stringify({ type: "scanner.registered", payload: { ok: true } }));
      if (options.onMessage) options.onMessage(entry, messages);
    }),
  );
  const child = fork(
    bridge,
    [
      "--base-url",
      "http://127.0.0.1:" + server.address().port,
      "--host-id",
      "auto-multi-test",
      "--input-mode",
      "serial",
      "--auto-poll-ms",
      "50",
      "--heartbeat-ms",
      "100",
      "--ack-timeout-ms",
      "300",
      ...(options.args || []),
    ],
    {
      cwd: root,
      silent: true,
      env: {
        ...process.env,
        SESSION_HUB_SERIALPORT_MODULE: fake,
        SESSION_HUB_SCANNER_AUTO_READER_USB_IDS:
          options.allowlist === undefined ? allowlist : options.allowlist,
        FAKE_SERIAL_PORTS: JSON.stringify(options.ports || []),
      },
    },
  );
  const logs = [];
  child.stdout.on("data", (chunk) =>
    chunk
      .toString()
      .split("\n")
      .filter(Boolean)
      .forEach((line) => {
        try {
          logs.push(JSON.parse(line));
        } catch (_) {}
      }),
  );
  await eventually(
    () => messages.some((entry) => entry.message.type === "scanner.register"),
    "bridge did not register",
  );
  return {
    child,
    messages,
    logs,
    emit: (port, data) => child.send({ op: "data", port, data }),
    setPorts: (ports) => child.send({ op: "ports", ports }),
    scans: () => messages.filter((entry) => entry.message.type === "scanner.scan"),
    opened: () =>
      logs.filter((line) => line.status === "serial.reader.open"),
    async stop() {
      child.kill("SIGINT");
      await sleep(40);
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("allowlisted USB readers retain hardware IDs through ACK, reconnect, hotplug and COM reorder", async () => {
  let dropped = false;
  const unknown = {
    path: "COM9",
    vendorId: "1234",
    productId: "abcd",
    serialNumber: "NOT-A-READER",
  };
  const run = await start({
    ports: [unknown, right, left],
    onMessage(entry) {
      if (entry.message.type !== "scanner.scan") return;
      if (!dropped) {
        dropped = true;
        entry.socket.close();
      } else ack(entry);
    },
  });
  try {
    await eventually(() => run.opened().length === 2, "both allowlisted readers were not opened");
    assert.deepEqual(
      run.opened().map((line) => line.port).sort(),
      ["COM3", "COM7"],
    );
    assert.equal(run.opened().some((line) => line.port === "COM9"), false);

    run.emit("COM3", "LEFT\n");
    run.emit("COM7", "RIGHT\n");
    await eventually(() => run.scans().length >= 3, "scan was not retried after reconnect and ACKed");
    const [first, retry, second] = run.scans();
    assert.equal(first.message.payload.value, "LEFT");
    assert.equal(retry.message.payload.value, "LEFT");
    assert.equal(first.message.payload.scan_id, retry.message.payload.scan_id);
    assert.equal(first.message.payload.reader_id, retry.message.payload.reader_id);
    assert.equal(second.message.payload.value, "RIGHT");
    assert.notEqual(first.message.payload.reader_id, second.message.payload.reader_id);
    assert.match(first.message.payload.reader_id, /^usb-0c2e-0b61-/);
    assert.match(second.message.payload.reader_id, /^usb-05e0-1200-/);

    const movedLeft = { ...left, path: "COM11" };
    run.setPorts([right, movedLeft, unknown]);
    await eventually(
      () => run.opened().some((line) => line.port === "COM11"),
      "hotplugged reader was not reopened on its new COM port",
    );
    run.emit("COM11", "AFTER\n");
    await eventually(() => run.scans().some((entry) => entry.message.payload.value === "AFTER"), "scan from reordered reader missing");
    const after = run.scans().find((entry) => entry.message.payload.value === "AFTER");
    assert.equal(after.message.payload.reader_id, first.message.payload.reader_id);
  } finally {
    await run.stop();
  }
});

test("duplicate or absent serial identities and unknown VID:PID are never opened", async () => {
  const duplicateA = { ...left, path: "COM3", serialNumber: "DUPLICATE" };
  const duplicateB = { ...left, path: "COM4", serialNumber: "DUPLICATE" };
  const missingSerial = { ...right, path: "COM7", serialNumber: "" };
  const unknown = { ...left, path: "COM9", vendorId: "1111", productId: "2222", serialNumber: "UNKNOWN" };
  const run = await start({ ports: [duplicateA, duplicateB, missingSerial, unknown] });
  try {
    await sleep(350);
    assert.equal(run.opened().length, 0, "ambiguous or unallowlisted device was opened");
    assert.equal(run.scans().length, 0);
  } finally {
    await run.stop();
  }
});

test("manual readers_json remains authoritative over the auto allowlist", async () => {
  const manual = { path: "COM20", serialNumber: "MANUAL" };
  const run = await start({
    ports: [left, right, manual],
    args: [
      "--readers",
      JSON.stringify([
        { reader_id: "manual-reader", serial_port: "COM20", scanner_device_id: "MANUAL" },
      ]),
    ],
  });
  try {
    await eventually(() => run.opened().length === 1, "manual reader was not opened");
    assert.equal(run.opened()[0].port, "COM20");
    run.emit("COM20", "MANUAL\n");
    await eventually(() => run.scans().length === 1, "manual scan missing");
    assert.equal(run.scans()[0].message.payload.reader_id, "manual-reader");
    ack(run.scans()[0]);
  } finally {
    await run.stop();
  }
});
