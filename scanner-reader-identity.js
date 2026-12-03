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

module.exports = { readSerialIdentity, serialPath };
