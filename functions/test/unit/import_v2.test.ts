import { describe, expect, it } from "vitest";
import { planMissingCategories } from "../../src/catalog/import";
import {
  checkImageUrl,
  fetchImage,
  isPrivateAddress,
  sniffImageType,
} from "../../src/catalog/import_image";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const WEBP = new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBPVP8 ");

const cats = [
  { id: "dairy", name: "Dairy", parentId: null },
  { id: "milk", name: "Milk & Curd", parentId: "dairy" },
  { id: "bev", name: "Beverages", parentId: null },
];

describe("planMissingCategories", () => {
  it("lists new top-level and sub-categories once, matching names loosely", () => {
    const plan = planMissingCategories(cats, [
      { row: 2, key: "a", category: " dairy ", subcategory: "milk & curd", variant: "1 L" },
      { row: 3, key: "b", category: "Dairy", subcategory: "Milk Powder" },
      { row: 4, key: "c", category: "dairy", subcategory: "milk powder" },
      { row: 5, key: "d", category: "Personal Care", subcategory: "Oral Care" },
      { row: 6, key: "d", category: "", subcategory: "", variant: "200 g" },
      { row: 7, key: "e", category: "Personal Care", subcategory: "Oral care" },
      { row: 8, key: "f", category: "bev" },
    ]);
    expect(plan.top).toEqual(["Personal Care"]);
    expect(plan.subs).toEqual([
      { parent: "Dairy", name: "Milk Powder" },
      { parent: "Personal Care", name: "Oral Care" },
    ]);
  });

  it("uses the first category of a multi-row product", () => {
    const plan = planMissingCategories(cats, [
      { row: 2, key: "x", category: "Bread & Eggs", subcategory: "Eggs" },
      { row: 3, key: "x", category: "Other", subcategory: "Other sub" },
    ]);
    expect(plan.top).toEqual(["Bread & Eggs"]);
    expect(plan.subs).toEqual([{ parent: "Bread & Eggs", name: "Eggs" }]);
  });
});

describe("isPrivateAddress", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "nonsense"])(
    "refuses %s",
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(["142.250.183.14", "104.18.0.1", "2606:4700::6810:84e5"])("allows %s", (ip) =>
    expect(isPrivateAddress(ip)).toBe(false),
  );
});

describe("checkImageUrl", () => {
  it.each(["http://x.com/a.jpg", "ftp://x.com/a", "https://u:p@x.com/a.jpg", "https://x.com:8443/a", "not a url", 42])(
    "refuses %s",
    (u) => expect(() => checkImageUrl(u)).toThrow(),
  );
  it("accepts a plain https link", () => {
    expect(checkImageUrl(" https://cdn.example.com/p/1.jpg ").hostname).toBe("cdn.example.com");
  });
});

const publicDns = async () => ["104.18.0.1"];
const respond = (body: Uint8Array | string, init: ResponseInit) => async () =>
  new Response(body, init);

describe("fetchImage", () => {
  it("returns the image as base64", async () => {
    const out = await fetchImage(
      "https://cdn.example.com/a.jpg",
      respond(JPEG, { headers: { "content-type": "image/jpeg; charset=x" } }),
      publicDns,
    );
    expect(out).toEqual({ contentType: "image/jpeg", data: Buffer.from(JPEG).toString("base64") });
  });

  it("accepts images a CDN labels octet-stream, typed by their bytes", async () => {
    for (const [bytes, type] of [[PNG, "image/png"], [WEBP, "image/webp"]] as const) {
      const out = await fetchImage(
        "https://bucket.example.com/a",
        respond(bytes, { headers: { "content-type": "binary/octet-stream" } }),
        publicDns,
      );
      expect(out.contentType).toBe(type);
    }
  });

  it("refuses a page labelled as an image or octet-stream", async () => {
    for (const ct of ["image/png", "application/octet-stream"]) {
      await expect(
        fetchImage("https://cdn.example.com/a", respond("<html>", { headers: { "content-type": ct } }), publicDns),
      ).rejects.toThrow("Not an image");
    }
  });

  it("refuses hosts that resolve to private addresses", async () => {
    await expect(
      fetchImage("https://evil.example.com/a.jpg", respond("x", {}), async () => ["10.0.0.5"]),
    ).rejects.toThrow("address isn’t allowed");
  });

  it("re-checks each redirect hop", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: "https://internal.example/x" } });
    };
    const dns = async (h: string) => (h === "internal.example" ? ["127.0.0.1"] : ["104.18.0.1"]);
    await expect(fetchImage("https://cdn.example.com/a.jpg", fetcher, dns)).rejects.toThrow(
      "address isn’t allowed",
    );
    expect(calls).toBe(1);
  });

  it("refuses non-images and errors", async () => {
    await expect(
      fetchImage("https://cdn.example.com/a", respond("<html>", { headers: { "content-type": "text/html" } }), publicDns),
    ).rejects.toThrow("Not an image");
    await expect(
      fetchImage("https://cdn.example.com/a", respond("no", { status: 403 }), publicDns),
    ).rejects.toThrow("answered 403");
  });

  it("takes a 6 MB photo and refuses bodies over 10 MB", async () => {
    const six = new Uint8Array(6 * 1024 * 1024);
    six.set(JPEG);
    const ok = await fetchImage(
      "https://cdn.example.com/a.jpg",
      respond(six, { headers: { "content-type": "image/jpeg" } }),
      publicDns,
    );
    expect(ok.contentType).toBe("image/jpeg");
    await expect(
      fetchImage(
        "https://cdn.example.com/a.jpg",
        respond(new Uint8Array(10 * 1024 * 1024 + 1), { headers: { "content-type": "image/png" } }),
        publicDns,
      ),
    ).rejects.toThrow("over 10 MB");
  });
});

describe("sniffImageType", () => {
  it("knows the common formats and nothing else", () => {
    expect(sniffImageType(JPEG)).toBe("image/jpeg");
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(WEBP)).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode("GIF89a..."))).toBe("image/gif");
    expect(sniffImageType(new TextEncoder().encode("\x00\x00\x00\x1cftypavif"))).toBe("image/avif");
    expect(sniffImageType(new TextEncoder().encode("<!doctype html>"))).toBeNull();
  });
});
