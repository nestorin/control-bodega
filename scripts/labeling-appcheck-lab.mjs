// Local App Check attestation lab for the labeling integration test.
//
// WHY THIS EXISTS
// The callable is declared with `enforce_app_check=True`, so the firebase-functions
// Python SDK rejects any request without a cryptographically valid App Check token
// (`X-Firebase-AppCheck`). firebase-tools ships no App Check emulator, and
// firebase-admin's Python verifier fetches the signing keys from
// https://firebaseappcheck.googleapis.com/v1/jwks, which is unreachable offline.
//
// This lab reproduces that verification for real instead of bypassing it:
//   * it signs an RS256 App Check token with a locally generated key,
//   * it serves the matching JWKS over TLS with a local CA,
//   * it lets firebase-admin verify the token (signature, `aud`, `iss`, `exp`)
//     exactly as it would in production.
//
// The trust anchor is injected with `SSL_CERT_FILE` and the key endpoint is reached
// through an HTTP CONNECT proxy bound to 127.0.0.1. Nothing outside the emulator
// process is modified: no /etc/hosts entry, no system CA store change, no source
// edit, and no relaxation of `enforce_app_check` in the application code.
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { createSecureContext, TLSSocket } from "node:tls";
import { createSign, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";

const APP_CHECK_HOST = "firebaseappcheck.googleapis.com";
const SYSTEM_CA_BUNDLES = ["/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt"];

/** Stable identifier for the infrastructure blockage this harness can hit. */
export const BIND_BLOCKED_CODE = "LABELING_INTEGRATION_BIND_BLOCKED";

/** Ports the Firebase emulators need; they require the same bind capability. */
export const EMULATOR_PORTS = [4400, 8082, 9100, 9199, 5001];

/**
 * Probe whether this process is allowed to open a TCP listener.
 *
 * `EADDRINUSE` means the bind capability IS available (the address was busy),
 * so it is treated as a successful probe. `EPERM`/`EACCES` mean the sandbox or
 * endpoint policy denies `bind()`/`listen()` outright.
 */
export async function probeLoopbackBind({ host = "127.0.0.1", port = 0 } = {}) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error) => {
      const addressInUse = error.code === "EADDRINUSE";
      const denied = error.code === "EPERM" || error.code === "EACCES";
      resolve({
        ok: !addressInUse && !denied,
        denied,
        addressInUse,
        code: error.code ?? "UNKNOWN",
        errno: error.errno ?? null,
        syscall: error.syscall ?? null,
        address: error.address ?? host,
        port: error.port ?? port,
        message: error.message ?? String(error),
      });
    });
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      server.close(() =>
        resolve({
          ok: true,
          denied: false,
          addressInUse: false,
          code: "OK",
          errno: null,
          syscall: null,
          address: host,
          port: actualPort,
          message: `bind ok on ${host}:${actualPort}`,
        }),
      );
    });
  });
}

/**
 * Human-readable diagnosis for a denied TCP bind.
 */
export function describeBindDenial(probe, { host, label }) {
  return [
    `[integration] ${BIND_BLOCKED_CODE}: no se puede abrir un listener TCP (${probe.code} ${probe.syscall ?? "listen"}: ${probe.message}).`,
    `  * Origen: política del entorno (sandbox / EDR / restricted container) que deniega bind() en loopback.`,
    `  * No es reparable cambiando el host del lab: los emuladores de Firebase necesitan la MISMA capacidad`,
    `    (puertos ${EMULATOR_PORTS.join(", ")}) y fallan igual ("Error: Could not start emulator hub, port taken.").`,
    `  * Diagnóstico standalone: node scripts/labeling-bind-diagnose.mjs`,
    `  * Salida: ejecutar este comando FUERA del sandbox que deniega red, o conceder permiso de bind al proceso.`,
    `  * Target probed: ${label ?? "app-check lab"} ${host}:${probe.port ?? "0"}`,
  ].join("\n");
}

/**
 * Generate a local CA plus a leaf certificate for the App Check JWKS host.
 */
export function generateLabCertificates(labDir) {
  mkdirSync(labDir, { recursive: true });
  const caKey = join(labDir, "ca.key");
  const caCert = join(labDir, "ca.crt");
  const leafKey = join(labDir, "leaf.key");
  const leafCsr = join(labDir, "leaf.csr");
  const leafCert = join(labDir, "leaf.crt");
  const extFile = join(labDir, "leaf.ext");

  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKey,
      "-out",
      caCert,
      "-days",
      "2",
      "-subj",
      "/CN=Labeling Integration Local App Check CA",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      leafKey,
      "-out",
      leafCsr,
      "-subj",
      `/CN=${APP_CHECK_HOST}`,
    ],
    { stdio: "ignore" },
  );
  writeFileSync(
    extFile,
    [
      `subjectAltName=DNS:${APP_CHECK_HOST}`,
      "basicConstraints=CA:FALSE",
      "extendedKeyUsage=serverAuth",
      "",
    ].join("\n"),
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      leafCsr,
      "-CA",
      caCert,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-out",
      leafCert,
      "-days",
      "2",
      "-extfile",
      extFile,
    ],
    { stdio: "ignore" },
  );

  // Trust anchor = system bundle + local CA, so unrelated TLS keeps working.
  const bundlePath = join(labDir, "ca-bundle.crt");
  const systemBundle = SYSTEM_CA_BUNDLES.find((candidate) => existsSync(candidate));
  const bundle = systemBundle ? `${readFileSync(systemBundle, "utf8")}\n` : "";
  writeFileSync(bundlePath, `${bundle}${readFileSync(caCert, "utf8")}`);

  return {
    caCertPath: caCert,
    caKeyPath: caKey,
    leafKeyPath: leafKey,
    leafCertPath: leafCert,
    bundlePath,
  };
}

/**
 * Start the JWKS server + CONNECT proxy and mint an App Check token.
 */
export async function startAppCheckLab({ labDir, projectId, host = "127.0.0.1", port = 0 }) {
  // Fail fast and explicitly when the environment denies TCP listeners, instead
  // of surfacing an opaque stack trace after the certificates were generated.
  const probe = await probeLoopbackBind({ host, port });
  if (!probe.ok) {
    const error = new Error(describeBindDenial(probe, { host, label: "app-check lab" }));
    error.code = BIND_BLOCKED_CODE;
    error.probe = probe;
    throw error;
  }

  const { caCertPath, leafKeyPath, leafCertPath, bundlePath } = generateLabCertificates(labDir);
  const caCert = readFileSync(caCertPath);
  const leafKey = readFileSync(leafKeyPath);
  const leafCert = readFileSync(leafCertPath);

  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const kid = "labeling-integration-local-key";
  const jwks = JSON.stringify({
    keys: [{ ...jwk, kid, use: "sig", alg: "RS256" }],
  });

  const base64url = (value) => Buffer.from(value).toString("base64url");
  const mintAppCheckToken = () => {
    const now = Math.floor(Date.now() / 1000);
    const header = { typ: "JWT", alg: "RS256", kid };
    const payload = {
      aud: [`projects/${projectId}`],
      iss: `https://${APP_CHECK_HOST}/${projectId}`,
      sub: "1:1234567890:web:labeling-integration",
      iat: now,
      exp: now + 3600,
    };
    const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
    const signature = createSign("RSA-SHA256").update(signingInput).sign(privateKey);
    return `${signingInput}.${signature.toString("base64url")}`;
  };

  const tlsContext = createSecureContext({ key: leafKey, cert: leafCert, ca: caCert });
  const server = createServer((req, res) => {
    // Plain HTTP forward-proxy request (absolute-form URL). firebase-tools forces a
    // ProxyAgent for every request, so local emulator traffic also arrives here.
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400).end("invalid proxy request");
      return;
    }
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end("proxy upstream error");
    });
    req.pipe(upstream);
  });

  server.on("connect", (req, clientSocket, head) => {
    const [host, portText] = (req.url || "").split(":");
    const port = Number(portText || 443);

    if (host !== APP_CHECK_HOST) {
      // Any other host is tunnelled untouched so unrelated traffic keeps working.
      const upstream = net.connect(port, host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
      return;
    }

    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const tlsSocket = new TLSSocket(clientSocket, { isServer: true, secureContext: tlsContext });
    tlsSocket.on("error", () => clientSocket.destroy());
    tlsSocket.on("data", (chunk) => {
      const requestLine = chunk.toString("utf8").split("\r\n")[0] || "";
      const path = requestLine.split(" ")[1] || "";
      if (!path.startsWith("/v1/jwks")) {
        tlsSocket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      tlsSocket.end(
        [
          "HTTP/1.1 200 OK",
          "Content-Type: application/json",
          `Content-Length: ${Buffer.byteLength(jwks)}`,
          "Connection: close",
          "",
          jwks,
        ].join("\r\n"),
      );
    });
    if (head && head.length) tlsSocket.write(head);
  });

  const boundPort = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server.address().port));
  });

  const token = mintAppCheckToken();
  const tokenFile = join(labDir, "app-check-token.txt");
  writeFileSync(tokenFile, token);

  return {
    host,
    port: boundPort,
    token,
    tokenFile,
    bundlePath,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
