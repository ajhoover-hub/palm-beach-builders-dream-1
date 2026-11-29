/**
 * Security spec for the Vite dev server started from the committed config.
 *
 * These tests fail while Vite embeds the request URL into the
 * `__vite-browser-external` and `__vite-optional-peer-dep` virtual modules
 * without escaping it. They pass once that embedding can no longer turn a
 * request into module source that the dev server trusts.
 *
 * `vite preview` is not covered: the preview server does not run the dev
 * transform middleware that loads those virtual modules.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function encodeModuleId(id) {
  // The dev server decodes the request path with decodeURI. encodeURI leaves
  // the characters decodeURI will not restore (including ":") unchanged, and
  // percent-encodes newlines, spaces, and backticks that the payload needs.
  return encodeURI(id);
}

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        method: "GET",
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("vite dev server request embedding", { concurrency: 1 }, () => {
  let server;
  let port;
  let scratch;

  before(async () => {
    scratch = mkdtempSync(path.join(tmpdir(), "vite-dev-server-injection-"));
    server = await createServer({
      configFile: path.join(root, "vite.config.ts"),
      root,
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer.address();
    assert.equal(typeof address, "object");
    port = address.port;
  });

  after(async () => {
    if (server) await server.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  test("browser-external id cannot add a file outside the allow list", async () => {
    const canaryPath = path.join(scratch, "browser-external.txt");
    const canary = `browser-external-canary-${randomBytes(8).toString("hex")}`;
    writeFileSync(canaryPath, canary);

    const blocked = await httpGet(port, `/@fs${canaryPath}`);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.includes(canary), false);

    const payload =
      "`);}});\n" +
      `import ${JSON.stringify(`/@fs${canaryPath}`)};\n` +
      "var z=new Proxy({}, {get(_, key) {throw new Error(`";
    const requestPath = `/@id/${encodeModuleId(`__vite-browser-external:${payload}`)}?import`;
    await httpGet(port, requestPath);

    const afterInjection = await httpGet(port, `/@fs${canaryPath}`);
    assert.equal(afterInjection.status, 403);
    assert.equal(afterInjection.body.includes(canary), false);
  });

  test("optional-peer-dep id cannot add a file outside the allow list", async () => {
    const canaryPath = path.join(scratch, "optional-peer-dep.txt");
    const canary = `optional-peer-canary-${randomBytes(8).toString("hex")}`;
    writeFileSync(canaryPath, canary);

    const blocked = await httpGet(port, `/@fs${canaryPath}`);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.includes(canary), false);

    // The loader splits this id on ":", so the injected text has none.
    const payload =
      "`);\n" +
      `import ${JSON.stringify(`/@fs${canaryPath}`)};\n` +
      "throw new Error(`";
    assert.equal(payload.includes(":"), false);
    const requestPath = `/@id/${encodeModuleId(`__vite-optional-peer-dep:${payload}:parent`)}?import`;
    await httpGet(port, requestPath);

    const afterInjection = await httpGet(port, `/@fs${canaryPath}`);
    assert.equal(afterInjection.status, 403);
    assert.equal(afterInjection.body.includes(canary), false);
  });

  test("browser-external id cannot evaluate code while importing a glob", async () => {
    const marker = `__vite_glob_marker_${randomBytes(8).toString("hex")}`;
    delete globalThis[marker];

    // The glob parser treats the first balanced ")" as the end of the call,
    // so the options object cannot itself contain parentheses. An assignment
    // still has to run on the server for this request to be safe.
    const payload =
      "`);}});\n" +
      `import.meta.glob(${JSON.stringify("/*.vite-injection-spec-no-match")}, { query: globalThis[${JSON.stringify(marker)}] = "ran" });\n` +
      "var z=new Proxy({}, {get(_, key) {throw new Error(`";
    const requestPath = `/@id/${encodeModuleId(`__vite-browser-external:${payload}`)}?import`;
    await httpGet(port, requestPath);

    assert.equal(globalThis[marker], undefined);
    delete globalThis[marker];
  });

  test("browser-external id cannot evaluate worker options", async () => {
    const marker = `__vite_worker_marker_${randomBytes(8).toString("hex")}`;
    delete globalThis[marker];

    // No nested ")" so the worker-options scan, which stops at the first
    // closing parenthesis, still evaluates the whole object.
    const payload =
      "`);}});\n" +
      `new Worker(new URL(${JSON.stringify("./worker.js")}, import.meta.url), { type: globalThis[${JSON.stringify(marker)}] = "ran" });\n` +
      "var z=new Proxy({}, {get(_, key) {throw new Error(`";
    const requestPath = `/@id/${encodeModuleId(`__vite-browser-external:${payload}`)}?import`;
    await httpGet(port, requestPath);

    assert.equal(globalThis[marker], undefined);
    delete globalThis[marker];
  });
});
