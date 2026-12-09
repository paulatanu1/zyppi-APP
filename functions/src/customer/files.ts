import { randomBytes, randomUUID } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { HttpsError, onCall, onRequest } from "firebase-functions/https";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { requireAccount, requireUid } from "../shared/callable";
import { db } from "../shared/firebase";
import { rateLimit } from "../shared/rate_limit";
import { TRACKING_LINKS, publicTracking, trackingLinkLive } from "./model";

/**
 * Saves [bytes] at [path] in the default bucket with a download token and
 * returns a link that works without Firebase Storage in the app (the
 * token is the access; only this function hands it out, to the owner).
 */
async function saveWithLink(path: string, bytes: Buffer, contentType: string): Promise<string> {
  const bucket = getStorage().bucket();
  const token = randomUUID();
  await bucket.file(path).save(bytes, {
    resumable: false,
    metadata: { contentType, metadata: { firebaseStorageDownloadTokens: token } },
  });
  const host = process.env.FIREBASE_STORAGE_EMULATOR_HOST
    ? `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`
    : "https://firebasestorage.googleapis.com";
  return `${host}/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
}

const iso = (v: unknown) =>
  v instanceof Timestamp ? v.toDate().toISOString() : v && typeof v === "object" && "toDate" in (v as object) ? String(v) : v ?? null;

/** Firestore values → plain JSON (Timestamps as ISO text). */
function plain(v: unknown): unknown {
  if (v instanceof Timestamp) return iso(v);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}

/**
 * Privacy & data → "Download my data": the profile, saved addresses and
 * orders as one JSON file; returns a download link. Internal fields
 * (push tokens, seller payouts, margins) are left out.
 */
export const exportMyData = onCall({ timeoutSeconds: 120, memory: "512MiB" }, async (request) => {
  const uid = requireAccount(request);
  rateLimit("exportMyData", uid);
  const [user, addresses, orders] = await Promise.all([
    db.collection("users").doc(uid).get(),
    db.collection("users").doc(uid).collection("addresses").get(),
    db.collection("orders").where("userId", "==", uid).orderBy("placedAt", "desc").limit(1000).get(),
  ]);
  const { fcmTokens: _t, pushTokens: _p, devices: _d, ...profile } = (user.data() ?? {}) as Record<string, unknown>;
  const data = {
    exportedAt: new Date().toISOString(),
    profile: plain(profile),
    addresses: addresses.docs.map((d) => plain({ id: d.id, ...d.data() })),
    orders: orders.docs.map((d) => {
      const o = d.data();
      return plain({
        id: d.id,
        status: o.status,
        placedAt: o.placedAt,
        deliveredAt: o.deliveredAt ?? null,
        addressText: o.addressText ?? null,
        paymentMethod: o.paymentMethod ?? null,
        itemTotalPaise: o.itemTotalPaise,
        deliveryFeePaise: o.deliveryFeePaise,
        handlingFeePaise: o.handlingFeePaise,
        tipPaise: o.tipPaise,
        discountPaise: o.discountPaise,
        walletPaise: o.walletPaise ?? 0,
        totalPaise: o.totalPaise,
        couponCode: o.couponCode ?? null,
        rating: o.rating ?? null,
        items: ((o.items as Record<string, unknown>[] | undefined) ?? []).map((i) => ({
          name: i.name,
          unit: i.unit,
          quantity: i.quantity,
          pricePaise: i.pricePaise,
          sellerName: i.sellerName ?? null,
        })),
      });
    }),
  };
  const url = await saveWithLink(
    `exports/${uid}/zyppi-data-${Date.now()}.json`,
    Buffer.from(JSON.stringify(data, null, 2)),
    "application/json",
  );
  return { url };
});

const rs = (paise: number) => `Rs ${(paise / 100).toFixed(2)}`;

/**
 * Seller details printed on invoices (config/invoice, set by an admin):
 * {legalName, address, gstin?, fssaiNo?}. Without it the invoice shows
 * "Zyppi" only — fill it in before launch.
 */
async function invoiceIssuer(): Promise<{ legalName: string; address: string; gstin: string | null; fssaiNo: string | null }> {
  const d = (await db.doc("config/invoice").get()).data() ?? {};
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    legalName: s(d.legalName) ?? "Zyppi",
    address: s(d.address) ?? "",
    gstin: s(d.gstin),
    fssaiNo: s(d.fssaiNo),
  };
}

/** Builds a one-page A4 invoice PDF for a delivered order. */
export async function invoicePdf(orderId: string, o: Record<string, unknown>, issuer: Awaited<ReturnType<typeof invoiceIssuer>>): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.08, 0.08, 0.1), grey = rgb(0.4, 0.4, 0.45), purple = rgb(0.4, 0.23, 0.72);
  let y = 790;
  // Helvetica (WinAnsi) can't draw ₹ or Indic text: keep to plain ASCII.
  const safe = (t: unknown) => String(t ?? "").replace(/[^\x20-\x7E]/g, "?");
  const text = (t: unknown, x: number, size = 10, f = font, color = ink) => page.drawText(safe(t), { x, y, size, font: f, color });
  text("TAX INVOICE", 40, 18, bold, purple);
  y -= 24;
  text(issuer.legalName, 40, 11, bold);
  y -= 14;
  if (issuer.address) { text(issuer.address, 40, 9, font, grey); y -= 12; }
  if (issuer.gstin) { text(`GSTIN: ${issuer.gstin}`, 40, 9, font, grey); y -= 12; }
  if (issuer.fssaiNo) { text(`FSSAI: ${issuer.fssaiNo}`, 40, 9, font, grey); y -= 12; }
  y -= 10;
  const placed = o.placedAt instanceof Timestamp ? o.placedAt.toDate() : new Date();
  text(`Order #${orderId}`, 40, 10, bold);
  text(`Date: ${placed.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}`, 380, 10);
  y -= 14;
  text(`Deliver to: ${o.addressText ?? ""}`.slice(0, 95), 40, 9, font, grey);
  y -= 24;
  text("Item", 40, 9, bold); text("Qty", 360, 9, bold); text("Price", 410, 9, bold); text("Amount", 490, 9, bold);
  y -= 6;
  page.drawLine({ start: { x: 40, y }, end: { x: 555, y }, thickness: 0.5, color: grey });
  y -= 14;
  const items = (o.items as { name?: string; unit?: string; quantity?: number; pricePaise?: number }[] | undefined) ?? [];
  for (const i of items.slice(0, 40)) {
    const q = i.quantity ?? 0, p = i.pricePaise ?? 0;
    text(`${i.name ?? ""}${i.unit ? ` (${i.unit})` : ""}`.slice(0, 60), 40, 9);
    text(q, 360, 9); text(rs(p), 410, 9); text(rs(p * q), 490, 9);
    y -= 14;
  }
  y -= 4;
  page.drawLine({ start: { x: 40, y }, end: { x: 555, y }, thickness: 0.5, color: grey });
  y -= 16;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  const rows: [string, number][] = [
    ["Item total", n(o.itemTotalPaise)],
    ["Delivery fee", n(o.deliveryFeePaise)],
    ["Handling fee", n(o.handlingFeePaise)],
    ["Delivery partner tip", n(o.tipPaise)],
    ["Discount", -n(o.discountPaise)],
  ];
  for (const [label, v] of rows) {
    if (!v && label !== "Item total") continue;
    text(label, 360, 9, font, grey); text(rs(v), 490, 9); y -= 14;
  }
  text("Total", 360, 11, bold); text(rs(n(o.totalPaise)), 490, 11, bold);
  y -= 16;
  text(`Paid by: ${o.paymentMethod ?? ""}`, 360, 9, font, grey);
  y = 60;
  text("Prices include applicable taxes. This is a computer-generated invoice.", 40, 8, font, grey);
  return pdf.save();
}

/** Order details → Invoice: a PDF for a delivered order; returns a link. */
export const getInvoice = onCall({ timeoutSeconds: 60 }, async (request) => {
  const uid = requireUid(request);
  rateLimit("getInvoice", uid);
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId : "";
  if (!/^[\w-]{1,64}$/.test(orderId)) throw new HttpsError("invalid-argument", "Invalid order");
  const order = await db.collection("orders").doc(orderId).get();
  if (!order.exists || order.get("userId") !== uid) throw new HttpsError("not-found", "Order not found");
  if (order.get("status") !== "delivered") throw new HttpsError("failed-precondition", "Invoice is ready once delivered");
  const bytes = await invoicePdf(orderId, order.data()!, await invoiceIssuer());
  const url = await saveWithLink(`invoices/${uid}/${orderId}.pdf`, Buffer.from(bytes), "application/pdf");
  return { url };
});

/** Base URL of [trackPage], e.g. https://asia-south1-<project>.cloudfunctions.net/trackPage. */
function trackPageBase(): string {
  const project = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "";
  return `https://asia-south1-${project}.cloudfunctions.net/trackPage`;
}

/**
 * Tracking → "Share live": a link anyone can open to follow the order
 * (status, ETA, rider's first name) until an hour after it ends. The same
 * link comes back on every call for that order.
 */
export const createTrackingLink = onCall(async (request) => {
  const uid = requireUid(request);
  rateLimit("createTrackingLink", uid);
  const orderId = typeof request.data?.orderId === "string" ? request.data.orderId : "";
  if (!/^[\w-]{1,64}$/.test(orderId)) throw new HttpsError("invalid-argument", "Invalid order");
  const ref = db.collection("orders").doc(orderId);
  const token = await db.runTransaction(async (tx) => {
    const order = await tx.get(ref);
    if (!order.exists || order.get("userId") !== uid) throw new HttpsError("not-found", "Order not found");
    if (!trackingLinkLive(order.data(), Date.now())) throw new HttpsError("failed-precondition", "This order has ended");
    const existing = order.get("shareToken") as string | undefined;
    if (existing) return existing;
    const t = randomBytes(16).toString("hex");
    tx.create(db.collection(TRACKING_LINKS).doc(t), { orderId, uid, createdAt: FieldValue.serverTimestamp() });
    tx.update(ref, { shareToken: t });
    return t;
  });
  return { url: `${trackPageBase()}?t=${token}` };
});

const STATUS_TEXT: Record<string, string> = {
  placed: "Order placed - packing soon",
  packed: "Packed and ready",
  out_for_delivery: "On the way",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The shared tracking page (server-rendered, refreshes every 30 s). */
export const trackPage = onRequest(async (req, res) => {
  const token = typeof req.query.t === "string" ? req.query.t : "";
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex");
  const page = (body: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>Zyppi order tracking</title><style>body{margin:0;font-family:system-ui,sans-serif;background:#F3EEFB;color:#141519}.h{background:linear-gradient(170deg,#673AB7,#4A2A9A);color:#fff;padding:28px 20px 40px;border-radius:0 0 28px 28px}.h b{font-size:13px;letter-spacing:.1em;opacity:.8}.h h1{margin:6px 0 0;font-size:28px}.c{margin:-22px 16px 16px;background:#fff;border-radius:22px;padding:18px;box-shadow:0 10px 30px rgba(20,21,25,.12)}.c p{margin:6px 0;color:#55585F}.e{font-size:40px;font-weight:800;color:#5E35B1}</style></head><body>${body}</body></html>`;
  if (!/^[a-f0-9]{32}$/.test(token)) {
    res.status(404).send(page(`<div class="h"><b>ZYPPI</b><h1>Link not found</h1></div>`));
    return;
  }
  const link = await db.collection(TRACKING_LINKS).doc(token).get();
  const order = link.exists ? await db.collection("orders").doc(link.get("orderId") as string).get() : null;
  if (!order?.exists || !trackingLinkLive(order.data(), Date.now())) {
    res.status(410).send(page(`<div class="h"><b>ZYPPI</b><h1>This link has expired</h1></div>`));
    return;
  }
  const t = publicTracking(order.data()!);
  const status = STATUS_TEXT[t.status] ?? "In progress";
  const minsLeft =
    t.etaMinutes != null && t.placedAtMs != null && t.status !== "delivered" && t.status !== "cancelled"
      ? Math.max(1, Math.round((t.placedAtMs + t.etaMinutes * 60_000 - Date.now()) / 60_000))
      : null;
  res.status(200).send(
    page(
      `<div class="h"><b>ZYPPI ORDER</b><h1>${esc(status)}</h1></div><div class="c">${
        minsLeft != null ? `<div class="e">${minsLeft} min</div><p>Estimated time left</p>` : ""
      }${t.riderFirstName ? `<p>Delivery partner: <strong>${esc(t.riderFirstName)}</strong></p>` : ""}<p>${t.itemCount} item${t.itemCount === 1 ? "" : "s"}</p><p style="font-size:12px">This page refreshes every 30 seconds.</p></div>`,
    ),
  );
});
