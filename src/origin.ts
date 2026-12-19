import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sha256Hex } from "./hash.js";
import { snapshotPath } from "./paths.js";
import type { DiscoveryMetadata, PackedIndex, PackedIndexRecord } from "./types.js";

export class OriginError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export async function fetchText(
  url: string,
  userAgent: string,
  options: FetchLimitOptions = {},
): Promise<{ status: number; text: string; contentType: string; reportedSha: string | null }> {
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "User-Agent": userAgent,
      Accept: "application/json, text/plain, */*",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(90_000),
  });
  if (res.url) {
    assertSameOriginRedirect(url, res.url);
  }
  const raw = await readBodyBounded(res, resolveMaxBytes(options.maxBytes, "AZCL_MAX_TEXT_BYTES", DEFAULT_MAX_TEXT_BYTES), url);
  const text = new TextDecoder("utf-8").decode(raw);
  return {
    status: res.status,
    text,
    contentType: res.headers.get("content-type") || "",
    reportedSha: (res.headers.get("x-aziel-sha256") || "").trim().toLowerCase() || null,
  };
}

export async function fetchBytes(
  url: string,
  userAgent: string,
  options: FetchLimitOptions = {},
): Promise<{ status: number; bytes: Buffer; contentType: string; filename: string | null; reportedSha: string | null }> {
  const res = await fetch(url, {
    method: "GET",
    headers: {
      "User-Agent": userAgent,
      Accept: "*/*",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(90_000),
  });
  if (res.url) {
    assertSameOriginRedirect(url, res.url);
  }
  const bytes = Buffer.from(await readBodyBounded(res, resolveMaxBytes(options.maxBytes, "AZCL_MAX_FILE_BYTES", DEFAULT_MAX_FILE_BYTES), url));
  const disposition = res.headers.get("content-disposition") || "";
  const nameMatch = /filename="?([^"]+)"?/i.exec(disposition);
  return {
    status: res.status,
    bytes,
    contentType: res.headers.get("content-type") || "application/octet-stream",
    filename: nameMatch?.[1] ?? null,
    reportedSha: (res.headers.get("x-aziel-sha256") || "").toLowerCase() || null,
  };
}

export type FetchLimitOptions = {
  /** Per-call byte cap override. Must be a positive safe integer when set. */
  maxBytes?: number;
};

/** AUD-116: default caps for buffered origin responses (decoded bytes). */
export const DEFAULT_MAX_TEXT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024;

/**
 * AUD-116: resolve the byte cap. A per-call option wins, then the env var,
 * then the default. An invalid configured value fails closed.
 */
export function resolveMaxBytes(option: number | undefined, envName: string, fallback: number): number {
  if (option !== undefined) {
    if (!Number.isSafeInteger(option) || option <= 0) {
      throw new OriginError(`invalid maxBytes option: ${String(option)}`);
    }
    return option;
  }
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === "") return fallback;
  const text = raw.trim();
  if (!/^[0-9]+$/.test(text)) {
    throw new OriginError(`invalid ${envName}: ${raw}`);
  }
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new OriginError(`invalid ${envName}: ${raw}`);
  }
  return n;
}

/**
 * AUD-116: read a response body through a bounded streaming reader.
 * Refuses before reading when Content-Length already exceeds the cap, and
 * aborts (cancels the stream) as soon as the streamed bytes pass the cap,
 * so an oversized body is never fully buffered. Fails closed.
 */
export async function readBodyBounded(res: Response, maxBytes: number, url: string): Promise<Uint8Array> {
  const declared = (res.headers.get("content-length") || "").trim();
  const encoding = (res.headers.get("content-encoding") || "").trim().toLowerCase();
  if (declared && /^[0-9]+$/.test(declared) && (encoding === "" || encoding === "identity")) {
    if (Number(declared) > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new OriginError(
        `response too large: Content-Length ${declared} exceeds max ${maxBytes} bytes: ${url}`,
        res.status,
      );
    }
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OriginError(`response too large: body exceeds max ${maxBytes} bytes: ${url}`, res.status);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function parseValidatedOrigin(origin: string): URL {
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw new OriginError(`invalid origin URL: ${origin}`);
  }
  if (originUrl.protocol === "https:") return originUrl;
  if (originUrl.protocol === "http:" && isLoopbackHost(originUrl.hostname)) return originUrl;
  throw new OriginError(`origin must use https (or loopback http for local testing): ${origin}`);
}

function assertSameOriginRedirect(requestedUrl: string, finalUrl: string): void {
  const req = new URL(requestedUrl);
  const fin = new URL(finalUrl);
  if (fin.origin !== req.origin || fin.protocol !== req.protocol) {
    throw new OriginError(`cross-origin or scheme-downgrade redirect blocked: ${finalUrl}`);
  }
}

export function sanitizeSnapshotStamp(raw: string | undefined): string {
  const base = typeof raw === "string" && raw.trim() ? raw.trim() : new Date().toISOString();
  const clean = base.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  return clean || "snapshot";
}

export function joinOrigin(origin: string, path: string): string {
  const originUrl = parseValidatedOrigin(origin);
  const trimmed = String(path || "").trim();
  if (trimmed.startsWith("//")) {
    throw new OriginError(`protocol-relative URL refused: ${path}`);
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, originUrl);
  } catch {
    throw new OriginError(`invalid origin path: ${path}`);
  }
  if (resolved.origin !== originUrl.origin || resolved.protocol !== originUrl.protocol) {
    throw new OriginError(`cross-origin or scheme-mismatch URL refused: ${path}`);
  }
  return resolved.toString();
}

export async function fetchPackedIndex(
  origin: string,
  userAgent: string,
  home?: string,
): Promise<{ index: PackedIndex; index_sha256: string; records: PackedIndexRecord[] }> {
  const url = joinOrigin(origin, "/v1/library-index");
  const { status, text, reportedSha } = await fetchText(url, userAgent);
  if (status >= 400) {
    throw new OriginError(`library-index HTTP ${status}`, status);
  }
  let index: PackedIndex;
  try {
    index = JSON.parse(text) as PackedIndex;
  } catch {
    throw new OriginError("library-index is not JSON", status);
  }
  const records = Array.isArray(index.records) ? index.records : [];
  const computedSha = sha256Hex(Buffer.from(text, "utf8"));
  if (reportedSha && reportedSha !== computedSha) {
    throw new OriginError(`library-index x-aziel-sha256 mismatch: reported ${reportedSha}, actual ${computedSha}`, status);
  }
  const index_sha256 = computedSha;
  if (home) {
    const stamp = sanitizeSnapshotStamp(index.ts);
    const dest = snapshotPath(home, stamp);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text, "utf8");
  }
  return { index, index_sha256, records };
}

export async function fetchMetadata(
  origin: string,
  recordId: string,
  userAgent: string,
  metadataUrl?: string,
): Promise<DiscoveryMetadata | null> {
  const url = metadataUrl
    ? joinOrigin(origin, metadataUrl)
    : joinOrigin(origin, `/record/${encodeURIComponent(recordId)}/metadata.json`);
  const { status, text } = await fetchText(url, userAgent);
  if (status === 404) return null;
  if (status >= 400) throw new OriginError(`metadata ${recordId} HTTP ${status}`, status);
  try {
    return JSON.parse(text) as DiscoveryMetadata;
  } catch {
    throw new OriginError(`metadata ${recordId} is not JSON`, status);
  }
}

export async function fetchFile(
  origin: string,
  recordId: string,
  userAgent: string,
  fileUrl?: string,
): Promise<{ bytes: Buffer; contentType: string; filename: string | null; reportedSha: string | null }> {
  const url = fileUrl
    ? joinOrigin(origin, fileUrl)
    : joinOrigin(origin, `/file/${encodeURIComponent(recordId)}`);
  const result = await fetchBytes(url, userAgent);
  if (result.status >= 400) {
    throw new OriginError(`file ${recordId} HTTP ${result.status}`, result.status);
  }
  return result;
}

export function authorName(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object" && value && "name" in value) {
    return String((value as { name?: unknown }).name || "") || null;
  }
  return null;
}
