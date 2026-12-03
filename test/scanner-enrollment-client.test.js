const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { exchangeScannerEnrollment, scannerRegistrationCredentials, writeEnrollmentReceipt } = require("../scanner-enrollment-client");

const input = {
  baseUrl: "https://scanner.example.test",
  hostId: "order-hub-test",
  installationId: "fixture-installation",
  code: "ABCD2345EFG6",
};
const credential = "seh1_" + "a".repeat(43);

test("exchanges a code only on the selected HTTPS origin and requires the expected installation", async () => {
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(url, "https://scanner.example.test/api/session-hub/scanner-host/enrollment/exchange");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.deepEqual(JSON.parse(options.body), { host_id: input.hostId, installation_id: input.installationId, code: input.code });
    return { status: 201, json: async () => ({ installation_id: input.installationId, credential }) };
  };
  assert.deepEqual(await exchangeScannerEnrollment({ ...input, fetchImpl }), { installationId: input.installationId, credential });
  await assert.rejects(exchangeScannerEnrollment({ ...input, baseUrl: "http://scanner.example.test", fetchImpl }), /HTTPS_REQUIRED/);
  await assert.rejects(exchangeScannerEnrollment({ ...input, baseUrl: "https://extra@scanner.example.test", fetchImpl }), /HTTPS_REQUIRED/);
  assert.equal(calls, 1);
  await assert.rejects(exchangeScannerEnrollment({ ...input, fetchImpl: async () => ({ status: 201, json: async () => ({ installation_id: "another-installation", credential }) }) }), /RESPONSE_INVALID/);
});

test("a rejected or interrupted exchange returns a stable error without retries or secret text", async () => {
  let attempts = 0;
  for (const [status, code] of [[409, "CODE_INVALID"], [429, "RATE_LIMITED"], [502, "SERVER_REJECTED"]]) {
    await assert.rejects(exchangeScannerEnrollment({ ...input, fetchImpl: async () => {
      attempts++;
      return { status, json: async () => { throw new Error(credential); } };
    } }), { message: `SCANNER_ENROLLMENT_${code}` });
  }
  await assert.rejects(exchangeScannerEnrollment({ ...input, fetchImpl: async () => {
    attempts++;
    throw new Error(input.code);
  } }), { message: "SCANNER_ENROLLMENT_SERVER_UNREACHABLE" });
  assert.equal(attempts, 4);
});

test("a provisioned bridge sends only its scoped credential and rejects a malformed value", () => {
  assert.deepEqual(scannerRegistrationCredentials({ enrollmentCredential: credential, sharedSecret: "fixture-shared" }), { enrollment_credential: credential });
  assert.deepEqual(scannerRegistrationCredentials({ sharedSecret: "fixture-shared" }), { shared_secret: "fixture-shared" });
  assert.throws(() => scannerRegistrationCredentials({ enrollmentCredential: "malformed", sharedSecret: "fixture-shared" }), /CREDENTIAL_INVALID/);
});

test("a successful exchange returns the receipt through the prepared file and never overwrites it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner enrollment "));
  try {
    const output = path.join(dir, "receipt.json");
    let attempts = 0;
    const exchange = async () => { attempts++; return { installationId: input.installationId, credential }; };
    await assert.rejects(writeEnrollmentReceipt(input, output, exchange), /ENOENT/);
    fs.closeSync(fs.openSync(output, "wx", 0o600));
    assert.equal(await writeEnrollmentReceipt(input, output, exchange), undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(output)), { installationId: input.installationId, credential });
    await assert.rejects(writeEnrollmentReceipt(input, output, exchange), /RECEIPT_INVALID/);
    assert.equal(attempts, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
