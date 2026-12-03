"use strict";

const CREDENTIAL = /^seh1_[A-Za-z0-9_-]{43}$/;
const INSTALLATION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const HOST_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const CODE = /^[A-Z2-7]{12}$/;

function enrollmentOrigin(value) {
  let url;
  try { url = new URL(value); }
  catch { throw new Error("SCANNER_ENROLLMENT_HTTPS_REQUIRED"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("SCANNER_ENROLLMENT_HTTPS_REQUIRED");
  }
  return url.origin;
}

async function exchangeScannerEnrollment({ baseUrl, hostId, installationId, code, fetchImpl = fetch }) {
  const origin = enrollmentOrigin(baseUrl);
  const normalizedCode = typeof code === "string" ? code.trim().toUpperCase() : "";
  if (typeof hostId !== "string" || !HOST_ID.test(hostId) || typeof installationId !== "string" || !INSTALLATION_ID.test(installationId) || !CODE.test(normalizedCode)) {
    throw new Error("SCANNER_ENROLLMENT_INPUT_INVALID");
  }
  let response;
  try {
    response = await fetchImpl(`${origin}/api/session-hub/scanner-host/enrollment/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host_id: hostId, installation_id: installationId, code: normalizedCode }),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new Error("SCANNER_ENROLLMENT_SERVER_UNREACHABLE");
  }
  if (response.status === 429) throw new Error("SCANNER_ENROLLMENT_RATE_LIMITED");
  if (response.status === 409) throw new Error("SCANNER_ENROLLMENT_CODE_INVALID");
  if (response.status !== 201) throw new Error("SCANNER_ENROLLMENT_SERVER_REJECTED");
  let result;
  try { result = await response.json(); }
  catch { throw new Error("SCANNER_ENROLLMENT_RESPONSE_INVALID"); }
  if (result?.installation_id !== installationId || typeof result.credential !== "string" || !CREDENTIAL.test(result.credential)) {
    throw new Error("SCANNER_ENROLLMENT_RESPONSE_INVALID");
  }
  return { installationId, credential: result.credential };
}

function scannerRegistrationCredentials({ enrollmentCredential, sharedSecret }) {
  if (enrollmentCredential) {
    if (typeof enrollmentCredential !== "string" || !CREDENTIAL.test(enrollmentCredential)) throw new Error("SCANNER_ENROLLMENT_CREDENTIAL_INVALID");
    return { enrollment_credential: enrollmentCredential };
  }
  return sharedSecret ? { shared_secret: sharedSecret } : {};
}

module.exports = { enrollmentOrigin, exchangeScannerEnrollment, scannerRegistrationCredentials };
