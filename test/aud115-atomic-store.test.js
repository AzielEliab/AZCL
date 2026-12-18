import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Vault } from "../dist/store.js";
import { sha256Hex, sha256Json } from "../dist/hash.js";
import { objectPath, metaPath, dbPath } from "../dist/paths.js";
import { DatabaseSync } from "node:sqlite";

function tmpHome() {
  return mkdtempSync(join(tmpdir(), "azcl-aud115-"));
}

test("AUD-115 putObject heals a pre-existing truncated object file atomically", () => {
  const home = tmpHome();
  const vault = new Vault(home);
  const bytes = Buffer.from("%PDF-1.4 full object content for AUD-115 healing test");
  const sha = sha256Hex(bytes);
  vault.putObject(bytes, sha, { filename: "a.pdf" });
  const path = objectPath(home, sha);
  // simulate crash mid-write: truncated file left at final path
  writeFileSync(path, bytes.subarray(0, 10));
  assert.equal(vault.hasObject(sha), false, "truncated object must not count as present");
  vault.putObject(bytes, sha, { filename: "a.pdf" });
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(vault.hasObject(sha), true);
  // no leftover temp files
  assert.deepEqual(readdirSync(dirname(path)).filter((f) => f.endsWith(".tmp")), []);
  vault.close();
  rmSync(home, { recursive: true, force: true });
});

test("AUD-115 putObject refuses bytes that do not match the content address", () => {
  const home = tmpHome();
  const vault = new Vault(home);
  const bytes = Buffer.from("real");
  const sha = sha256Hex(bytes);
  assert.throws(() => vault.putObject(Buffer.from("other"), sha));
  vault.close();
  rmSync(home, { recursive: true, force: true });
});

test("AUD-115 putMetadata heals a truncated metadata file", () => {
  const home = tmpHome();
  const vault = new Vault(home);
  const meta = { record_id: "AZDOC-1", title: "Title", nested: { a: [1, 2, 3] } };
  const hex = vault.putMetadata(meta);
  assert.equal(hex, sha256Json(meta));
  const path = metaPath(home, hex);
  const full = readFileSync(path, "utf8");
  writeFileSync(path, full.slice(0, 12));
  assert.throws(() => vault.readMetadata(hex));
  vault.putMetadata(meta);
  assert.equal(readFileSync(path, "utf8"), full);
  assert.deepEqual(vault.readMetadata(hex), meta);
  // corrupt-but-valid JSON with different content is also replaced
  writeFileSync(path, JSON.stringify({ record_id: "other" }));
  vault.putMetadata(meta);
  assert.deepEqual(vault.readMetadata(hex), meta);
  assert.deepEqual(readdirSync(dirname(path)).filter((f) => f.endsWith(".tmp")), []);
  vault.close();
  rmSync(home, { recursive: true, force: true });
});

test("AUD-115 WAL journal mode and synchronous FULL are active", () => {
  const home = tmpHome();
  const vault = new Vault(home);
  const mode = vault.db.prepare("PRAGMA journal_mode").get();
  assert.equal(String(mode.journal_mode).toLowerCase(), "wal");
  const sync = vault.db.prepare("PRAGMA synchronous").get();
  assert.equal(Number(sync.synchronous), 2);
  vault.close();
  // WAL persists in the DB file
  const db = new DatabaseSync(dbPath(home));
  assert.equal(String(db.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase(), "wal");
  db.close();
  rmSync(home, { recursive: true, force: true });
});

test("AUD-115 mid-record failure rolls back the SQLite transaction", () => {
  const home = tmpHome();
  const vault = new Vault(home);
  const bytes = Buffer.from("tx-bytes");
  const sha = sha256Hex(bytes);
  const row = {
    record_id: "AZDOC-TX",
    json_record_id: "JSONAZDOC-TX",
    title: "Tx",
    concept: "Tx",
    content_sha256: sha,
    chain_tip: "t1",
    paper_chain_tip: "t1",
    paper_chain_sequence: 1,
    lattice_tip_json: null,
    library: "aziel",
    author: "Aziel Eliab",
    filename: "tx.bin",
    metadata_sha256: null,
    added_utc: new Date().toISOString(),
    source: "test",
  };
  assert.throws(() =>
    vault.transaction(() => {
      vault.putObject(bytes, sha);
      const r = vault.appendMaster(row);
      vault.setCurrent("AZDOC-TX", r.seq, true);
      vault.appendReceipt({ action: "import", record_id: "AZDOC-TX", content_sha256: sha });
      throw new Error("simulated crash mid-record");
    }),
  );
  assert.equal(vault.history("AZDOC-TX").length, 0);
  assert.equal(vault.current("AZDOC-TX"), undefined);
  assert.equal(vault.lastReceipt() ?? null, null);
  // connection still usable and next transaction commits
  const ok = vault.transaction(() => {
    const r = vault.appendMaster(row);
    vault.setCurrent("AZDOC-TX", r.seq, true);
    return r;
  });
  assert.equal(ok.appended, true);
  assert.equal(vault.history("AZDOC-TX").length, 1);
  vault.close();
  rmSync(home, { recursive: true, force: true });
});
