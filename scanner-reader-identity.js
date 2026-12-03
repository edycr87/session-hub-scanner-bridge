"use strict";

function serialPath(port) {
  if (typeof port === "string") return port;
  return port && (port.path || port.comName || port.com_name || port.portName || port.name);
}

function readSerialIdentity(port) {
  const path = String(serialPath(port) || "").trim();
  const serial = String(port?.serialNumber || "").trim();
  const pnp = String(port?.pnpId || "").trim();
  const vendor = String(port?.vendorId || "").trim().toLowerCase();
  const product = String(port?.productId || "").trim().toLowerCase();
  const usb = vendor && product ? `${vendor}:${product}` : "";
  const composite = usb && serial ? `${usb}/${serial}` : "";
  const device = composite || serial || pnp || usb || path;
  return {
    path,
    device,
    serial,
    pnp,
    usb,
    aliases: [...new Set([device, serial, pnp, usb].filter(Boolean))],
  };
}

function samePin(left, right) {
  return String(left || "").trim().toLowerCase() === String(right || "").trim().toLowerCase();
}

function matchSerialIdentity(identities, { serial_port: port, scanner_device_id: device }) {
  const matches = identities.filter((item) =>
    (!port || samePin(item.path, port)) &&
    (!device || item.aliases.some((alias) => samePin(alias, device))),
  );
  return matches.length === 1 ? matches[0] : null;
}

function prepareReaderAssignments(requested, ports) {
  if (!Array.isArray(requested) || !requested.length || requested.length > 32) throw new Error("READER_ASSIGNMENTS_INVALID");
  const identities = ports.map(readSerialIdentity).filter(({ path }) => /^COM\d+$/i.test(path));
  const readerIds = new Set();
  const comPorts = new Set();
  return requested.map((reader) => {
    const readerId = reader?.reader_id;
    const port = reader?.serial_port;
    const device = reader?.scanner_device_id;
    if (typeof readerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(readerId) || readerIds.has(readerId.toLowerCase())) {
      throw new Error("READER_ID_INVALID_OR_DUPLICATE");
    }
    if ((port != null && typeof port !== "string") || (device != null && typeof device !== "string")) throw new Error("READER_ASSIGNMENTS_INVALID");
    if (!port?.trim() && !device?.trim()) throw new Error("READER_ASSIGNMENTS_INVALID");
    const match = matchSerialIdentity(identities, { serial_port: port?.trim(), scanner_device_id: device?.trim() });
    if (!match || comPorts.has(match.path.toLowerCase())) throw new Error(`READER_ID_NO_UNIQUE_MATCH:${readerId}`);
    readerIds.add(readerId.toLowerCase());
    comPorts.add(match.path.toLowerCase());
    const selection = { reader_id: readerId, serial_port: match.path, scanner_device_id: match.device };
    for (const key of ["serial_baud_rate", "serial_wait_ms"]) {
      if (reader[key] == null) continue;
      if (!Number.isSafeInteger(reader[key]) || reader[key] <= 0) throw new Error("READER_ASSIGNMENTS_INVALID");
      selection[key] = reader[key];
    }
    return selection;
  });
}

function withReaderAssignments(config, readers) {
  if (!config || Array.isArray(config) || typeof config !== "object" || !Object.hasOwn(config, "readers_json")) {
    throw new Error("READER_RECONFIGURATION_CONFIG_INVALID");
  }
  return { ...config, readers_json: JSON.stringify(readers) };
}

if (require.main === module && process.argv[2] === "--stage") {
  (async () => {
    const fs = require("node:fs");
    const { SerialPort } = require("serialport");
    let requested;
    try {
      requested = JSON.parse(fs.readFileSync(0, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("READER_ASSIGNMENTS_INVALID");
    }
    const readers = prepareReaderAssignments(requested, await SerialPort.list());
    let snapshot;
    try {
      snapshot = JSON.parse(fs.readFileSync(process.argv[3], "utf8").replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("READER_RECONFIGURATION_CONFIG_INVALID");
    }
    const stage = withReaderAssignments(snapshot, readers);
    const fd = fs.openSync(process.argv[4], "wx");
    try {
      fs.writeFileSync(fd, JSON.stringify(stage));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return readers;
  })().then((readers) => {
    console.log(JSON.stringify({ readers }));
  }, (error) => {
    const code = String(error?.message || "");
    console.log(JSON.stringify({ error: /^READER_[A-Z_]+(?::[A-Za-z0-9_-]{1,64})?$/.test(code) ? code : "SERIAL_INVENTORY_UNAVAILABLE" }));
    process.exitCode = 1;
  });
}

module.exports = { matchSerialIdentity, prepareReaderAssignments, readSerialIdentity, serialPath, withReaderAssignments };
