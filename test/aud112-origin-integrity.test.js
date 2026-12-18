import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { joinOrigin, fetchPackedIndex, OriginError } from "../dist/origin.js";
import { snapshotPath } from "../dist/paths.js";
import { syncVault } from "../dist/sync.js";
import { DEFAULT_SETTINGS, saveSettings } from "../dist/config.js";
import { Vault } from "../dist/store.js";

function sha(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("AUD-112 joinOrigin enforces same-origin and https (loopback http allowed only for local origin)", () => {
  assert.equal(
    joinOrigin("https://azielcorpuslibrary.net", "/v1/library-index"),
    "https://azielcorpuslibrary.net/v1/library-index",
  );
  assert.equal(
    joinOrigin("https://azielcorpuslibrary.net", "https://azielcorpuslibrary.net/file/AZDOC-1"),
    "https://azielcorpuslibrary.net/file/AZDOC-1",
  );
  assert.throws(
    () => joinOrigin("https://azielcorpuslibrary.net", "http://127.0.0.1:8080/evil"),
    OriginError,
  );
  assert.throws(
    () => joinOrigin("https://azielcorpuslibrary.net", "https://evil.example/file"),
    OriginError,
  );
  assert.throws(
    () => joinOrigin("https://azielcorpuslibrary.net", "//evil.example/file"),
    OriginError,
  );
  assert.throws(
    () => joinOrigin("https://azielcorpuslibrary.net", "http://azielcorpuslibrary.net/file"),
    OriginError,
  );
  assert.throws(
    () => joinOrigin("http://azielcorpuslibrary.net", "/v1/library-index"),
    OriginError,
  );
});

test("AUD-112 fetchPackedIndex computes real SHA-256 and rejects mismatched x-aziel-sha256 header", async () => {
  const payload = JSON.stringify({ ts: "2026-12-18T00:00:00Z", index_sha256: "0".repeat(64), records: [] });
  const realSha = sha(Buffer.from(payload, "utf8"));

  const { server: s1, origin: o1 } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(payload);
  });
  try {
    const out = await fetchPackedIndex(o1, "azcl-test");
    assert.equal(out.index_sha256, realSha);
    assert.notEqual(out.index_sha256, "0".repeat(64));
  } finally {
    s1.closeAllConnections?.();
    s1.close();
  }

  const { server: s2, origin: o2 } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "x-aziel-sha256": "f".repeat(64) });
    res.end(payload);
  });
  try {
    await assert.rejects(() => fetchPackedIndex(o2, "azcl-test"), OriginError);
  } finally {
    s2.closeAllConnections?.();
    s2.close();
  }
});

test("AUD-112 snapshotPath and fetchPackedIndex strip traversal characters from index.ts", async () => {
  const p = snapshotPath("/tmp/azcl-home", "../../escape/evil:1");
  assert.equal(p.startsWith("/tmp/azcl-home/snapshots/"), true);
  assert.equal(p.includes(".."), false);

  const { server, origin } = await listen((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ts: "../../escape/slash", records: [] }));
  });
  const home = mkdtempSync(join(tmpdir(), "azcl-aud112-snap-"));
  try {
    await fetchPackedIndex(origin, "azcl-test", home);
    const files = readdirSync(join(home, "snapshots"));
    assert.equal(files.length, 1);
    assert.equal(files[0].includes("/"), false);
    assert.equal(files[0].includes(".."), false);
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("AUD-112 sync fails closed when metadata content_sha256 disagrees with index content_sha256", async () => {
  const goodBytes = Buffer.from("expected-paper-bytes");
  const evilBytes = Buffer.from("substituted-evil-bytes");
  const goodSha = sha(goodBytes);
  const evilSha = sha(evilBytes);

  const { server, origin } = await listen((req, res) => {
    const url = new URL(req.url, origin);
    if (url.pathname === "/v1/library-index") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ts: "2026-12-18T00:00:00Z",
        records: [{
          record_id: "AZDOC-MISMATCH",
          title: "Pinned Record",
          content_sha256: goodSha,
          metadata_url: "/record/AZDOC-MISMATCH/metadata.json",
        }],
      }));
      return;
    }
    if (url.pathname === "/record/AZDOC-MISMATCH/metadata.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        record_id: "AZDOC-MISMATCH",
        title: "Pinned Record",
        content_sha256: evilSha,
        file_url: "/file/AZDOC-MISMATCH",
      }));
      return;
    }
    if (url.pathname === "/file/AZDOC-MISMATCH") {
      res.writeHead(200, { "content-type": "application/pdf", "x-aziel-sha256": evilSha });
      res.end(evilBytes);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  const home = mkdtempSync(join(tmpdir(), "azcl-aud112-sync-"));
  saveSettings(home, { ...DEFAULT_SETTINGS, origin, sync_on_start: false, concurrency: 1 });
  try {
    const res = await syncVault({ home, origin });
    assert.equal(res.failed, 1);
    assert.equal(res.imported, 0);
    const vault = new Vault(home);
    assert.equal(vault.counts().installed, 0);
    vault.close();
  } finally {
    server.closeAllConnections?.();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
