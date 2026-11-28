import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { HttpsError, onCall } from "firebase-functions/https";
import { fetchWithTimeout } from "../shared/http";
import { requireRole } from "../shared/roles";

/**
 * Bulk import: fetches a product photo from an https link so the admin
 * panel can compress it (WebP, ≤1000 px, as for picked files) and keep it
 * in our own Storage under catalog/products/. Browsers can't read most
 * shop CDNs (no CORS), hence this server-side proxy. Catalog staff only;
 * public https hosts only, ≤10 MB, image types only, ≤3 redirects.
 * (10 MB → ~13.4 MB base64, well under the callable response limit.)
 */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];
/** Labels some CDNs (often S3) put on any file, images included. */
const GENERIC_TYPES = ["", "application/octet-stream", "binary/octet-stream", "application/binary"];

/** The image type from the file's first bytes, or null if it isn't one we take. */
export function sniffImageType(b: Uint8Array): string | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((x, j) => b[i + j] === x);
  const ascii = (i: number, t: string) => at(i, ...[...t].map((c) => c.charCodeAt(0)));
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(4, "ftypavif") || ascii(4, "ftypavis")) return "image/avif";
  return null;
}

/** True for loopback, private, link-local, CGNAT, multicast and reserved addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return (
      s === "::" ||
      s === "::1" ||
      s.startsWith("fc") ||
      s.startsWith("fd") ||
      /^fe[89ab]/.test(s) ||
      s.startsWith("ff")
    );
  }
  return true;
}

/** Parses and checks a link; throws invalid-argument with a readable reason. */
export function checkImageUrl(raw: unknown): URL {
  if (typeof raw !== "string" || raw.length > 2048) {
    throw new HttpsError("invalid-argument", "Send one image link");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new HttpsError("invalid-argument", "That isn’t a valid link");
  }
  if (url.protocol !== "https:") throw new HttpsError("invalid-argument", "Only https:// links");
  if (url.username || url.password) throw new HttpsError("invalid-argument", "Links with a login aren’t allowed");
  if (url.port && url.port !== "443") throw new HttpsError("invalid-argument", "Only the standard https port");
  return url;
}

export type Resolver = (host: string) => Promise<string[]>;
const dnsResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

async function checkHost(url: URL, resolve: Resolver) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [host] : await resolve(host).catch(() => [] as string[]);
  if (addrs.length === 0) throw new HttpsError("failed-precondition", "That site couldn’t be found");
  if (addrs.some(isPrivateAddress)) throw new HttpsError("invalid-argument", "That address isn’t allowed");
}

const TOO_BIG = `The image is over ${IMAGE_MAX_BYTES / 1024 / 1024} MB`;

async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > max) throw new HttpsError("failed-precondition", TOO_BIG);
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new HttpsError("failed-precondition", TOO_BIG);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Exported for the tests: `fetcher` and `resolve` are stubbed there. */
export async function fetchImage(
  rawUrl: unknown,
  fetcher: typeof fetchWithTimeout = fetchWithTimeout,
  resolve: Resolver = dnsResolver,
): Promise<{ contentType: string; data: string }> {
  let url = checkImageUrl(rawUrl);
  for (let hop = 0; ; hop++) {
    await checkHost(url, resolve);
    let res: Response;
    try {
      res = await fetcher(
        url,
        {
          redirect: "manual",
          headers: {
            accept: IMAGE_TYPES.join(","),
            "user-agent": "Mozilla/5.0 (compatible; ZyppiCatalogImport/1.0)",
          },
        },
        IMAGE_TIMEOUT_MS,
      );
    } catch {
      throw new HttpsError("unavailable", "The site didn’t answer in time");
    }
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      if (!next || hop >= MAX_REDIRECTS) throw new HttpsError("failed-precondition", "Too many redirects");
      url = checkImageUrl(new URL(next, url).toString());
      continue;
    }
    if (!res.ok) throw new HttpsError("failed-precondition", `The site answered ${res.status}`);
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!IMAGE_TYPES.includes(type) && !GENERIC_TYPES.includes(type)) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpsError("failed-precondition", `Not an image (${type})`);
    }
    const body = await readCapped(res, IMAGE_MAX_BYTES);
    if (body.length === 0) throw new HttpsError("failed-precondition", "The image is empty");
    // The bytes decide: a mislabelled image is fine, a page labelled image isn't.
    const sniffed = sniffImageType(body);
    if (!sniffed) {
      throw new HttpsError("failed-precondition", `Not an image (${type || "unknown type"})`);
    }
    return { contentType: sniffed, data: body.toString("base64") };
  }
}

/** Catalog → Products → Import. Request: {url}. Response: {contentType, data (base64)}. */
export const adminImportImage = onCall({ timeoutSeconds: 60, memory: "512MiB" }, async (request) => {
  requireRole(request, ["catalog"]);
  return fetchImage(request.data?.url);
});
