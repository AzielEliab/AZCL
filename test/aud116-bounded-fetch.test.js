import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  fetchText,
  fetchBytes,
  fetchPackedIndex,
  readBodyBounded,
  resolveMaxBytes,
  OriginError,
  DEFAULT_MAX_TEXT_BYTES,
  DEFAULT_MAX_FILE_BYTES,
} from "../dist/origin.js";
import { loadSettings, saveSettings, MAX_CONCURRENCY } from "../dist/config.js";

const UA = "azcl-aud116-test";
const CHUNK = 64 * 1024;

/**
 * Streams `total` bytes in 64 KiB chunks with chunked transfer (no Content-Length)
 * unless contentLength is set. Records how many bytes were handed to the socket
 * and whether the client closed before the body finished.
 */
function streamingServer({ total, contentLength = false, contentType = "application/octet-stream", prefix = null }) {
  const state = { sent: 0, closedEarly: false, finished: false };
  const server = createServer((req, res) => {
    const headers = { "content-type": contentType };
    if (contentLength) headers["content-length"] = String(total);
    res.writeHead(200, headers);
    let sentPrefix = false;
    const pump = () => {
      while (state.sent < total) {
        if (res.destroyed || req.socket.destroyed) {
          state.closedEarly = true;
          return;
        }
        let buf;
        if (prefix && !sentPrefix) {
          buf = Buffer.from(prefix);
          sentPrefix = true;
        } else {
          buf = Buffer.alloc(Math.min(CHUNK, total - state.sent), 0x61);
        }
        state.sent += buf.length;
        if (!res.write(buf)) {
          res.once("drain", pump);
          return;
        }
      }
      state.finished = true;
      res.end();
    };
    res.on("close", () => {
      if (!state.finished) state.closedEarly = true;
    });
    pump();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, state, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((r) => server.close(r));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("AUD-116 fetchBytes aborts a chunked oversized body early without buffering it all", async () => {
  const total = 64 * 1024 * 1024;
  const cap = 1024 * 1024;
  const { server, state, origin } = await streamingServer({ total });
  try {
    await assert.rejects(fetchBytes(`${origin}/file/big`, UA, { maxBytes: cap }), (err) => {
      assert.ok(err instanceof OriginError);
      assert.match(err.message, /response too large/);
      return true;
    });
    await sleep(200);
    assert.equal(state.finished, false, "server must not have sent the whole body");
    assert.ok(state.sent < total / 2, `server sent ${state.sent} of ${total}`);
  } finally {
    await close(server);
  }
});

test("AUD-116 fetchText honors AZCL_MAX_TEXT_BYTES and aborts oversized chunked text early", async () => {
  const total = 32 * 1024 * 1024;
  const { server, state, origin } = await streamingServer({ total, contentType: "application/json" });
  const prev = process.env.AZCL_MAX_TEXT_BYTES;
  process.env.AZCL_MAX_TEXT_BYTES = String(512 * 1024);
  try {
    await assert.rejects(fetchText(`${origin}/v1/library-index`, UA), /response too large/);
    await sleep(200);
    assert.equal(state.finished, false);
    assert.ok(state.sent < total / 2, `server sent ${state.sent} of ${total}`);
  } finally {
    if (prev === undefined) delete process.env.AZCL_MAX_TEXT_BYTES;
    else process.env.AZCL_MAX_TEXT_BYTES = prev;
    await close(server);
  }
});

test("AUD-116 oversized Content-Length is refused before the body is read", async () => {
  const total = 16 * 1024 * 1024;
  const { server, state, origin } = await streamingServer({ total, contentLength: true });
  try {
    await assert.rejects(fetchBytes(`${origin}/file/big`, UA, { maxBytes: 1024 }), /Content-Length/);
    await sleep(200);
    assert.ok(state.sent < total, `server sent ${state.sent} of ${total}`);
  } finally {
    await close(server);
  }
});

function staticServer(body, contentType = "application/json") {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": contentType, "content-length": String(Buffer.byteLength(body)) });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test("AUD-116 fetchPackedIndex fails closed on an oversized index (env cap)", async () => {
  const body = JSON.stringify({ ts: "t", records: [] });
  const { server, origin } = await staticServer(body);
  const prev = process.env.AZCL_MAX_TEXT_BYTES;
  try {
    process.env.AZCL_MAX_TEXT_BYTES = String(body.length - 1);
    await assert.rejects(fetchPackedIndex(origin, UA), /response too large/);
    process.env.AZCL_MAX_TEXT_BYTES = String(body.length);
    const packed = await fetchPackedIndex(origin, UA);
    assert.deepEqual(packed.records, []);
  } finally {
    if (prev === undefined) delete process.env.AZCL_MAX_TEXT_BYTES;
    else process.env.AZCL_MAX_TEXT_BYTES = prev;
    await close(server);
  }
});

test("AUD-116 bodies at or under the cap are returned intact", async () => {
  const payload = JSON.stringify({ ts: "2026-12-18T00:00:00Z", records: [{ record_id: "AZDOC-1" }] });
  const { server, origin } = await staticServer(payload);
  try {
    const exact = await fetchText(`${origin}/v1/library-index`, UA, { maxBytes: payload.length });
    assert.equal(exact.status, 200);
    assert.equal(exact.text, payload);
    const packed = await fetchPackedIndex(origin, UA);
    assert.equal(packed.records.length, 1);
    const bytes = await fetchBytes(`${origin}/file/x`, UA, { maxBytes: payload.length });
    assert.equal(bytes.bytes.toString("utf8"), payload);
    await assert.rejects(fetchBytes(`${origin}/file/x`, UA, { maxBytes: payload.length - 1 }), /response too large/);
  } finally {
    await close(server);
  }
});

test("AUD-116 readBodyBounded works on a plain Response and caps are validated fail-closed", async () => {
  const res = new Response("hello world");
  const out = await readBodyBounded(res, 11, "mem");
  assert.equal(Buffer.from(out).toString(), "hello world");
  await assert.rejects(readBodyBounded(new Response("hello world"), 5, "mem"), /response too large/);

  assert.equal(resolveMaxBytes(undefined, "AZCL_TEST_UNSET_CAP", 123), 123);
  assert.equal(resolveMaxBytes(7, "AZCL_TEST_UNSET_CAP", 123), 7);
  for (const bad of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => resolveMaxBytes(bad, "AZCL_TEST_UNSET_CAP", 123), OriginError);
  }
  const prev = process.env.AZCL_TEST_CAP;
  try {
    for (const bad of ["abc", "0", "-5", "1e6", "12.5", "²"]) {
      process.env.AZCL_TEST_CAP = bad;
      assert.throws(() => resolveMaxBytes(undefined, "AZCL_TEST_CAP", 123), OriginError, bad);
    }
    process.env.AZCL_TEST_CAP = "4096";
    assert.equal(resolveMaxBytes(undefined, "AZCL_TEST_CAP", 123), 4096);
  } finally {
    if (prev === undefined) delete process.env.AZCL_TEST_CAP;
    else process.env.AZCL_TEST_CAP = prev;
  }
  assert.equal(DEFAULT_MAX_TEXT_BYTES, 32 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_FILE_BYTES, 512 * 1024 * 1024);
});

test("AUD-116 sync concurrency is clamped to MAX_CONCURRENCY", () => {
  const home = mkdtempSync(join(tmpdir(), "azcl-aud116-"));
  try {
    assert.equal(MAX_CONCURRENCY, 16);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ concurrency: 100000 }));
    assert.equal(loadSettings(home).concurrency, 16);
    assert.equal(saveSettings(home, { ...loadSettings(home), concurrency: 999 }).concurrency, 16);
    assert.equal(saveSettings(home, { ...loadSettings(home), concurrency: 3 }).concurrency, 3);
    assert.equal(saveSettings(home, { ...loadSettings(home), concurrency: 0 }).concurrency, 4);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
