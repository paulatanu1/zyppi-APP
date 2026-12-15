import { parseInstructions } from "../customer/model";
import { isOpenAt, parseHours } from "../shared/hours";
import {
  LISTINGS,
  MARKETPLACE_CONFIG_DOC,
  OFFERS,
  SELLERS,
  ZYPPI_SELLER_ID,
  inventoryIdFor,
  listingIdFor,
} from "../marketplace/model";
import {
  type ListingLite,
  type SellerLite,
  type StoreLite,
  candidateStores,
  listingPriceInput,
  readListing,
  readSellerLite,
  sellerCanSell,
} from "../marketplace/offers";
import { priceListing } from "../marketplace/pricing";
import { marketplaceConfigFrom } from "../marketplace/ranking";
import { newHandoverCode } from "../dispatch/model";
import { DocumentReference, type DocumentSnapshot, FieldValue, Timestamp, Transaction } from "firebase-admin/firestore";
import { holdId, walletEntryRef, writeWalletEntry } from "../wallet/ledger";
import {
  REPLACEMENT_METHOD,
  WALLET_BALANCE_CHANGED,
  WALLET_METHOD,
  checkWalletOrder,
  walletBalanceOf,
} from "../wallet/model";
import {
  PICKUP_CODES,
  type StoreInfo,
  buildPickupStops,
  estimateEtaMinutes,
  newPickupCode,
  publicStops,
  routeDistanceM,
  sellersToAccept,
} from "../dispatch/pickups";
import { COUPON_MESSAGES, discountFor, normalizeCode } from "../coupons/model";
import { lookupCoupon, problemOf, recordRedemption } from "../coupons/usage";
import { db } from "../shared/firebase";
import { RESERVED_STORES } from "../catalog/reservations";
import { serviceAreas } from "../shared/area_cache";
import { DELIVERY_CONFIG_PATH, deliveryConfigFrom, deliveryFeeFor } from "./delivery_config";
import { AreaLike, findServiceableArea } from "../shared/geo";
import { buildOrderOps, opsLineConflicts, opsLineKey, opsRef, withoutLineMoney } from "./ops";

/** ₹100 tip cap, matching the app (CartNotifier.maxTipPaise). */
export const MAX_TIP_PAISE = 10000;

export const COD = "Cash on delivery";
export const ONLINE_METHODS = ["UPI", "Credit or debit card"];

/**
 * A reason an order can't be placed. The messages are the same English
 * sentences the old SQL raised, so the app's checkout_errors mapping keeps
 * matching them ("Insufficient stock for Milk" → translated text).
 */
export class OrderError extends Error {}

/** Most distinct lines one order can have (a real cart is far below). */
export const MAX_CART_LINES = 100;
export const TOO_MANY_CART_LINES = "Too many items in cart";

/**
 * Units of one variant per order (all sellers' lines together), and units
 * per order. Must match CartNotifier.maxPerItem / maxUnitsPerOrder in the
 * app and the cart row cap in firestore.rules.
 */
export const MAX_QTY_PER_ITEM = 5;
export const MAX_UNITS_PER_ORDER = 50;

/**
 * The cart-limit problem with [lines], as the OrderError message the app
 * maps (checkout_errors.dart), or null. Pure, for tests.
 */
export function quantityLimitProblem(
  lines: { variantId: string; productId: string; quantity: number }[],
  nameOf: (productId: string) => string,
): string | null {
  const perVariant = new Map<string, number>();
  let total = 0;
  for (const l of lines) {
    total += l.quantity;
    perVariant.set(l.variantId, (perVariant.get(l.variantId) ?? 0) + l.quantity);
  }
  for (const l of lines) {
    if ((perVariant.get(l.variantId) ?? 0) > MAX_QTY_PER_ITEM) {
      return `MAX_PER_ITEM:${MAX_QTY_PER_ITEM}:${nameOf(l.productId)}`;
    }
  }
  if (total > MAX_UNITS_PER_ORDER) return `MAX_UNITS_PER_ORDER:${MAX_UNITS_PER_ORDER}`;
  return null;
}

export interface OrderParams {
  uid: string;
  /**
   * Areas where new orders are paused (config/features). Only the entry
   * points pass it: a customer who has already paid is never refused.
   */
  closedAreaIds?: readonly string[];
  /**
   * Set by the entry points only: stores closed at this time (see
   * storeTakesOrders) can't take the order. A paid order is never refused.
   */
  openAt?: Date;
  addressId: string;
  deliverySlotId: string;
  couponCode?: string | null;
  /**
   * The customer has already paid the price quoted with this coupon, so
   * its limits (expiry, uses) are not re-checked; the discount still has
   * to come out the same or the payment goes to review.
   */
  honourCoupon?: boolean;
  tipPaise: number;
  paymentMethod: string;
  /** Checkout's "No doorbell" / "Leave at door"… (customer/model.ts). */
  deliveryInstructions?: readonly string[];
  /**
   * A free replacement for an approved claim (wallet/claims.ts): these
   * lines instead of the customer's cart, which is left alone; no coupon,
   * no minimum order, no fees, nothing to pay.
   */
  replacement?: { lines: { productId: string; variantId: string; offerId: string | null; quantity: number }[] };
  /**
   * Units this customer's PayU payment held (payments/stock_hold.ts), by
   * inventory path: available to this order on top of `quantity`. Whatever
   * the order doesn't take goes back on sale when it's placed.
   */
  heldUnits?: ReadonlyMap<string, number>;
}

interface Variant {
  id: string;
  label: string;
  pricePaise: number;
  mrpPaise?: number;
}

export interface QuoteLine {
  productId: string;
  variantId: string;
  name: string;
  unit: string;
  image: string | null;
  quantity: number;
  pricePaise: number;
  /** Marketplace (docs/MARKETPLACE.md): who sells it and, per unit, what
   * the seller is paid and what Zyppi keeps (pricePaise = payout + margin). */
  offerId: string;
  sellerId: string;
  sellerName: string;
  model: string;
  payoutPaise: number;
  marginPaise: number;
  /** Stock taken from each store: [inventory doc ref, units, current qty]. */
  allocations: { ref: DocumentReference; storeId: string; take: number; current: number }[];
}

export interface AddressSnapshot {
  label: string;
  line1: string;
  area: string;
  city: string;
  state: string;
  postalCode: string;
  landmark: string | null;
  lat: number;
  lng: number;
}

export interface Quote {
  serviceAreaId: string;
  /** The area's active stores (pickup stops: name, place, contact). */
  stores: StoreInfo[];
  /** config/marketplace.acceptSlaMinutes. */
  acceptSlaMinutes: number;
  address: AddressSnapshot;
  addressLabel: string;
  addressText: string;
  etaMinutes: number | null;
  /** Set only when it takes something off (counted as a use). */
  couponCode: string | null;
  /**
   * honourCoupon only: the coupon's limits failed but it was honoured
   * because the customer had already paid with it (audit C-6).
   */
  couponOverused: boolean;
  lines: QuoteLine[];
  cartRefs: DocumentReference[];
  itemTotalPaise: number;
  deliveryFeePaise: number;
  handlingFeePaise: number;
  discountPaise: number;
  tipPaise: number;
  totalPaise: number;
}

export interface PricingProduct {
  name: string;
  isActive: boolean;
  imageUrl: string | null;
  variants: Variant[];
}

/**
 * Whether a store takes orders at `at`: during its hours, and a seller's
 * shop also outside them while the seller is Online (the switch wins over
 * the hours). Zyppi's own stores have no switch: hours only.
 */
export function storeTakesOrders(hours: unknown, sellerOnline: unknown, at: Date): boolean {
  return sellerOnline === true || isOpenAt(parseHours(hours), at);
}

/**
 * Prices each cart line and picks the stock rows it takes (pure, so it is
 * unit-tested; quoteOrder does the reads). Zyppi lines are priced from the
 * product; a seller's from their listing at `now`. Stock comes from the
 * fullest row first and spills over to the next.
 */
export function priceCartLines(input: {
  cart: { offerId: string | null; productId: string; variantId: string; quantity: number }[];
  products: Map<string, PricingProduct | null>;
  sellerOf: string[];
  listings: (ListingLite | null)[];
  sellers: Map<string, SellerLite | undefined>;
  candidates: { storeId: string; ref: DocumentReference; current: number }[][];
  /** Per line, units in stores that are closed now: never sold from, only
   * used to say "closed" instead of "out of stock". */
  closedUnits: number[];
  areaId: string;
  now: Date;
}): { lines: QuoteLine[]; itemTotal: number } {
  const lines: QuoteLine[] = [];
  let itemTotal = 0;
  for (const [i, item] of input.cart.entries()) {
    const product = input.products.get(item.productId) ?? null;
    const name = product?.name ?? "item";
    if (!product || !product.isActive) {
      throw new OrderError(`Product unavailable: ${name}`);
    }
    const variant = product.variants.find((v) => v.id === item.variantId);
    if (!variant) throw new OrderError(`Product unavailable: ${name}`);

    const sellerId = input.sellerOf[i];
    let price = { pricePaise: variant.pricePaise, payoutPaise: 0, marginPaise: variant.pricePaise };
    let sellerName = "Zyppi";
    let model = "own";
    if (sellerId !== ZYPPI_SELLER_ID) {
      const seller = input.sellers.get(sellerId);
      const listing = input.listings[i];
      if (!listing || !listing.isActive || !sellerCanSell(seller)) throw new OrderError(`Product unavailable: ${name}`);
      try {
        price = priceListing(listingPriceInput(listing, variant.mrpPaise ?? 0), input.now);
      } catch {
        throw new OrderError(`Product unavailable: ${name}`);
      }
      sellerName = seller!.name;
      model = listing.model;
    }

    const candidates = [...input.candidates[i]].sort((a, b) => b.current - a.current);
    if (candidates.length === 0) throw new OrderError("STORES_CLOSED");
    const available = candidates.reduce((sum, c) => sum + Math.max(c.current, 0), 0);
    if (available < item.quantity) {
      // An open Zyppi store is a candidate for a seller's line too, usually
      // with none of their units: the closed shop is the real reason.
      if (available === 0 && input.closedUnits[i] >= item.quantity) throw new OrderError("STORES_CLOSED");
      throw new OrderError(`Insufficient stock for ${name}`);
    }
    let remaining = item.quantity;
    const allocations: QuoteLine["allocations"] = [];
    for (const c of candidates) {
      if (remaining === 0) break;
      const take = Math.min(remaining, c.current);
      if (take <= 0) continue;
      allocations.push({ ref: c.ref, storeId: c.storeId, take, current: c.current });
      remaining -= take;
    }

    itemTotal += price.pricePaise * item.quantity;
    lines.push({
      productId: item.productId,
      variantId: item.variantId,
      name,
      unit: variant.label,
      image: product.imageUrl,
      quantity: item.quantity,
      pricePaise: price.pricePaise,
      offerId: item.offerId ?? listingIdFor(ZYPPI_SELLER_ID, input.areaId, item.variantId),
      sellerId,
      sellerName,
      model,
      payoutPaise: price.payoutPaise,
      marginPaise: price.marginPaise,
      allocations,
    });
  }
  // QA D7: private/ops keeps one payout / margin per seller + product +
  // variant. Two lines with that key priced differently (not possible with
  // one listing per seller and variant, but guarded) can't be stored.
  const clash = opsLineConflicts(lines)[0];
  if (clash) {
    const name = lines.find((l) => opsLineKey(l) === clash)?.name ?? "item";
    throw new OrderError(`Product unavailable: ${name}`);
  }
  return { lines, itemTotal };
}

/**
 * Validates and prices the user's server cart (port of `quote_order`).
 * Reads only, so it can run inside a transaction before any writes.
 * Throws [OrderError] if the order can't be placed.
 */
export async function quoteOrder(tx: Transaction, p: OrderParams): Promise<Quote> {
  if (!Number.isInteger(p.tipPaise) || p.tipPaise < 0 || p.tipPaise > MAX_TIP_PAISE) {
    throw new OrderError("Invalid tip");
  }

  const userRef = db.collection("users").doc(p.uid);
  const addressSnap = await tx.get(userRef.collection("addresses").doc(p.addressId));
  const address = addressSnap.data();
  if (!address) throw new OrderError("Address not found or not serviceable");

  // The area is derived from the address's coordinates on the server, not
  // trusted from the client.
  // Cached for a minute per instance (shared/area_cache.ts): not part of
  // the transaction, which is fine for rarely-edited config.
  const areas: AreaLike[] = await serviceAreas();
  const area = findServiceableArea(areas, address.lat, address.lng);
  if (!area) throw new OrderError("Address not found or not serviceable");
  if (p.closedAreaIds?.includes(area.id)) {
    throw new OrderError("Ordering is paused in your area right now");
  }

  const storesSnap = await tx.get(
    db.collection("stores")
      .where("serviceAreaId", "==", area.id)
      .where("isActive", "==", true),
  );
  if (storesSnap.empty) throw new OrderError("We do not deliver to this address yet");
  const allStores: StoreLite[] = storesSnap.docs.map((st) => ({
    id: st.id,
    serviceAreaId: area.id,
    isActive: true,
    sellerId: (st.get("sellerId") as string | undefined) ?? null,
  }));
  const slotSnap = await tx.get(db.collection("deliverySlots").doc(p.deliverySlotId));
  if (slotSnap.get("isActive") !== true) {
    throw new OrderError("Delivery slot is not available");
  }

  // Cart rows: legacy ones are keyed by variant id (Zyppi's own stock);
  // marketplace ones by offer id with `offerId` + `variantId` fields.
  // Bounded: the rules cap each row, not how many rows a client writes.
  const cartSnap = p.replacement ? null : await tx.get(userRef.collection("cart").limit(MAX_CART_LINES + 1));
  if (cartSnap && cartSnap.size > MAX_CART_LINES) throw new OrderError(TOO_MANY_CART_LINES);
  const cart = (
    cartSnap
      ? cartSnap.docs.map((d) => ({
          ref: d.ref as DocumentReference | null,
          offerId: (d.get("offerId") as string | undefined) ?? null,
          variantId: (d.get("variantId") as string | undefined) ?? d.id,
          productId: d.get("productId") as string,
          quantity: d.get("quantity") as number,
        }))
      : p.replacement!.lines.map((l) => ({ ref: null as DocumentReference | null, ...l }))
  ).filter((c) => Number.isInteger(c.quantity) && c.quantity > 0);
  if (cart.length === 0) throw new OrderError("Cart is empty");

  const productIds = [...new Set(cart.map((c) => c.productId))];
  const productSnaps = await tx.getAll(
    ...productIds.map((id) => db.collection("products").doc(id)),
  );
  const products = new Map(productSnaps.map((s) => [s.id, s]));

  // Which seller each line buys from (the offer says; legacy rows: Zyppi).
  const offerIds = [...new Set(cart.flatMap((c) => (c.offerId ? [c.offerId] : [])))];
  const offerSnaps = offerIds.length ? await tx.getAll(...offerIds.map((id) => db.collection(OFFERS).doc(id))) : [];
  const offers = new Map(offerSnaps.map((s) => [s.id, s]));
  const nameOf = (productId: string) => (products.get(productId)?.get("name") as string | undefined) ?? "item";
  // A replacement re-sends an order that was already accepted.
  if (!p.replacement) {
    const limit = quantityLimitProblem(cart, nameOf);
    if (limit) throw new OrderError(limit);
  }
  const sellerOf = cart.map((c) => {
    if (!c.offerId) return ZYPPI_SELLER_ID;
    const offer = offers.get(c.offerId);
    if (
      !offer?.exists ||
      offer.get("variantId") !== c.variantId ||
      offer.get("productId") !== c.productId ||
      offer.get("serviceAreaId") !== area.id
    ) {
      throw new OrderError(`Product unavailable: ${nameOf(c.productId)}`);
    }
    return offer.get("sellerId") as string;
  });
  const outsideSellers = [...new Set(sellerOf.filter((id) => id !== ZYPPI_SELLER_ID))];
  const config = marketplaceConfigFrom((await tx.get(db.doc(MARKETPLACE_CONFIG_DOC))).data());
  if (new Set(sellerOf).size > config.maxSellersPerOrder) {
    throw new OrderError(`TOO_MANY_SELLERS:${config.maxSellersPerOrder}`);
  }
  const sellerSnaps = outsideSellers.length
    ? await tx.getAll(...outsideSellers.map((id) => db.collection(SELLERS).doc(id)))
    : [];
  const sellers = new Map(sellerSnaps.map((s) => [s.id, s]));
  const openIds = new Set(
    storesSnap.docs
      .filter((st) => !p.openAt || storeTakesOrders(st.get("hours"), sellers.get(st.get("sellerId"))?.get("isOnline"), p.openAt))
      .map((st) => st.id),
  );
  if (openIds.size === 0) throw new OrderError("STORES_CLOSED");
  const listingSnaps = await Promise.all(
    cart.map((c, i) =>
      sellerOf[i] === ZYPPI_SELLER_ID
        ? Promise.resolve(null)
        : tx.get(db.collection(LISTINGS).doc(listingIdFor(sellerOf[i], area.id, c.variantId))),
    ),
  );

  // Every stock row that could fill each line, read up front (same stores
  // as the offers use). Only stores open now are sold from.
  const rowsOf = cart.map((c, i) =>
    candidateStores(allStores, area.id, sellerOf[i])
      .map((st) => ({ storeId: st.id, ref: db.collection("inventory").doc(inventoryIdFor(st.id, sellerOf[i], c.variantId)) })),
  );
  const inventoryRefs = rowsOf.flat().map((c) => c.ref);
  const inventorySnaps = inventoryRefs.length ? await tx.getAll(...inventoryRefs) : [];
  const stock = new Map(
    inventorySnaps.map((s) => [
      s.ref.path,
      ((s.get("quantity") as number | undefined) ?? 0) + (p.heldUnits?.get(s.ref.path) ?? 0),
    ]),
  );

  const { lines, itemTotal } = priceCartLines({
    cart,
    products: new Map(
      [...products].map(([id, snap]) => [
        id,
        snap.exists
          ? {
              name: (snap.get("name") as string | undefined) ?? "item",
              isActive: snap.get("isActive") === true,
              imageUrl: (snap.get("imageUrl") as string | undefined) ?? null,
              variants: (snap.get("variants") as Variant[] | undefined) ?? [],
            }
          : null,
      ]),
    ),
    sellerOf,
    listings: listingSnaps.map((l) => (l?.exists ? readListing(l.id, l.data()!) : null)),
    sellers: new Map([...sellers].map(([id, snap]) => [id, readSellerLite(snap.data())])),
    candidates: rowsOf.map((list) =>
      list.filter((c) => openIds.has(c.storeId)).map((c) => ({ ...c, current: stock.get(c.ref.path) ?? 0 })),
    ),
    closedUnits: rowsOf.map((list) =>
      list
        .filter((c) => !openIds.has(c.storeId))
        .reduce((sum, c) => sum + Math.max(stock.get(c.ref.path) ?? 0, 0), 0),
    ),
    areaId: area.id,
    now: p.openAt ?? new Date(),
  });

  // Coupons: below the minimum it just gives nothing (the cart says "add
  // ₹X more"); any other problem refuses the order, so the customer never
  // pays a different total from the one they saw.
  let discount = 0;
  let couponCode: string | null = null;
  let couponOverused = false;
  const rawCode = p.replacement ? undefined : p.couponCode?.trim();
  if (rawCode) {
    const code = normalizeCode(rawCode);
    const lookup = code ? await lookupCoupon(tx, code, p.uid) : null;
    const problem = lookup ? problemOf(lookup, area.id) : "invalid";
    if (problem && !p.honourCoupon) throw new OrderError(COUPON_MESSAGES[problem]);
    if (lookup?.terms) {
      discount = discountFor(lookup.terms, itemTotal);
      if (discount > 0) couponCode = lookup.code;
    }
    // Only a real coupon past its limits that still took money off.
    couponOverused = problem != null && problem !== "invalid" && discount > 0;
  }

  const delivery = deliveryConfigFrom(await tx.get(db.doc(DELIVERY_CONFIG_PATH)));
  if (!p.replacement && itemTotal < delivery.minOrderPaise) {
    throw new OrderError(`MIN_ORDER_NOT_MET:${delivery.minOrderPaise}`);
  }
  // A replacement is free: the whole item total is its discount.
  const deliveryFee = p.replacement ? 0 : deliveryFeeFor(itemTotal, delivery);
  const handlingFee = p.replacement ? 0 : delivery.handlingFeePaise;
  if (p.replacement) discount = itemTotal;

  const addressText = [address.line1, address.area, address.city, address.postalCode]
    .filter((part: unknown) => typeof part === "string" && part.trim() !== "")
    .join(", ");

  return {
    serviceAreaId: area.id,
    stores: storesSnap.docs.map((st) => ({
      id: st.id,
      name: (st.get("name") as string | undefined) ?? "Store",
      sellerId: (st.get("sellerId") as string | undefined) ?? null,
      address: (st.get("address") as string | undefined) ?? null,
      lat: (st.get("lat") as number | undefined) ?? null,
      lng: (st.get("lng") as number | undefined) ?? null,
      phone: (st.get("phone") as string | undefined) ?? null,
      prepMinutes: (st.get("prepMinutes") as number | undefined) ?? null,
    })),
    acceptSlaMinutes: config.acceptSlaMinutes,
    address: {
      label: address.label,
      line1: address.line1,
      area: address.area ?? "",
      city: address.city ?? "",
      state: address.state ?? "",
      postalCode: address.postalCode ?? "",
      landmark: address.landmark ?? null,
      lat: address.lat,
      lng: address.lng,
    },
    addressLabel: address.label,
    addressText,
    etaMinutes: (slotSnap.get("etaMinutes") as number | undefined) ?? null,
    couponCode,
    couponOverused,
    lines,
    cartRefs: cartSnap ? cartSnap.docs.map((d) => d.ref) : [],
    itemTotalPaise: itemTotal,
    deliveryFeePaise: deliveryFee,
    handlingFeePaise: handlingFee,
    discountPaise: discount,
    tipPaise: p.replacement ? 0 : p.tipPaise,
    totalPaise: itemTotal + deliveryFee + handlingFee + (p.replacement ? 0 : p.tipPaise) - discount,
  };
}

/**
 * Per order: the outside sellers in it (seller app queries
 * `sellerIds array-contains`) and what each is owed. Zyppi's own lines only
 * count towards the margin. Only `sellerIds` goes on orders/{id}; the
 * totals go to orders/{id}/private/ops (Batch 3 R2).
 */
export function sellerSummary(lines: Pick<QuoteLine, "sellerId" | "quantity" | "pricePaise" | "payoutPaise" | "marginPaise">[]) {
  const sellerIds = [...new Set(lines.map((l) => l.sellerId).filter((id) => id !== ZYPPI_SELLER_ID))];
  const sellerTotals: Record<string, { itemTotalPaise: number; payoutPaise: number }> = {};
  for (const l of lines) {
    if (l.sellerId === ZYPPI_SELLER_ID) continue;
    const t = (sellerTotals[l.sellerId] ??= { itemTotalPaise: 0, payoutPaise: 0 });
    t.itemTotalPaise += l.pricePaise * l.quantity;
    t.payoutPaise += l.payoutPaise * l.quantity;
  }
  return {
    sellerIds,
    sellerTotals,
    payoutTotalPaise: Object.values(sellerTotals).reduce((a, t) => a + t.payoutPaise, 0),
    marginTotalPaise: lines.reduce((a, l) => a + l.marginPaise * l.quantity, 0),
  };
}

/**
 * Creates the order from the user's server cart inside [tx] (port of
 * `place_order_internal`): quotes it, decrements stock, writes the order
 * and its first event, and empties the cart. Every read happens in
 * [quoteOrder] before the first write, as Firestore transactions require.
 */
/** How an order uses the wallet, and whether it replaces a claimed one. */
export interface PlaceExtras {
  wallet?:
    | { kind: "direct"; useWallet: boolean; shownBalancePaise?: number | null }
    | { kind: "intent"; txnid: string; amountPaise: number };
  /** The claim it replaces, and what that claim is worth (credited to the
   * wallet instead if the replacement is cancelled). */
  replacement?: { orderId: string; issueId: string; claimAmountPaise: number };
}

export async function placeOrderInTx(
  tx: Transaction,
  p: OrderParams,
  payment: { status: "pending" | "succeeded"; providerReference: string | null },
  expectedTotalPaise?: number,
  extra: PlaceExtras = {},
): Promise<string> {
  const quote = await quoteOrder(tx, p);
  if (expectedTotalPaise != null && quote.totalPaise !== expectedTotalPaise) {
    throw new OrderError("PAYMENT_AMOUNT_MISMATCH");
  }
  // Last reads before the writes: which (non-cancelled) order this is for
  // the customer (new-vs-repeat report), and their wallet balance.
  const userSnap = await tx.get(db.collection("users").doc(p.uid));
  const priorOrders = userSnap.get("orderCount");
  const customerOrderNo = (typeof priorOrders === "number" && priorOrders > 0 ? priorOrders : 0) + 1;

  // Wallet: checked here, against the balance read in this transaction,
  // before anything is written. Two orders at once can't both spend it:
  // Firestore retries the later one, which then sees the lower balance.
  let walletPaise = 0;
  let method = p.paymentMethod;
  let holdSnap: DocumentSnapshot | null = null;
  const wallet = extra.wallet;
  if (wallet?.kind === "direct") {
    const check = checkWalletOrder({
      method: p.paymentMethod,
      useWallet: wallet.useWallet,
      balancePaise: walletBalanceOf(userSnap.data()),
      totalPaise: quote.totalPaise,
      shownBalancePaise: wallet.shownBalancePaise,
    });
    if (!check.ok) throw new OrderError(check.code);
    walletPaise = check.walletPaise;
    method = check.method;
  } else if (wallet?.kind === "intent" && wallet.amountPaise > 0) {
    // Reserved when the PayU payment started (createPayUOrder). Released
    // since (payment had failed / expired)? Then the order can't use it:
    // the payment goes to review and is refunded.
    holdSnap = await tx.get(walletEntryRef(p.uid, holdId(wallet.txnid)));
    if (holdSnap.get("status") !== "held" || -((holdSnap.get("amountPaise") as number) ?? 0) !== wallet.amountPaise) {
      throw new OrderError(WALLET_BALANCE_CHANGED);
    }
    walletPaise = wallet.amountPaise;
  }
  const payablePaise = quote.totalPaise - walletPaise;
  const replacement = extra.replacement ?? null;
  if (replacement) method = REPLACEMENT_METHOD;
  const paidUpFront = method === WALLET_METHOD || method === REPLACEMENT_METHOD;

  // UUID ids keep the app's shortOrderId ("#3F2A9C1B") format.
  const orderRef = db.collection("orders").doc(crypto.randomUUID());
  const now = FieldValue.serverTimestamp();

  // One pickup stop per store, in route order; sellers' shops get a code
  // the rider shows there, and the seller has to accept in time.
  const { stops, order: pickupOrder } = buildPickupStops(
    quote.lines.flatMap((l) =>
      l.allocations.map((a) => ({
        storeId: a.storeId,
        productId: l.productId,
        variantId: l.variantId,
        name: l.name,
        unit: l.unit,
        take: a.take,
      })),
    ),
    new Map(quote.stores.map((st) => [st.id, st])),
    { lat: quote.address.lat, lng: quote.address.lng },
  );
  const toAccept = sellersToAccept(stops);

  // `current` already counts units this payment held; they were reserved
  // since, so only the difference is newly reserved.
  const held = p.heldUnits ?? new Map<string, number>();
  const taken = new Set<string>();
  for (const line of quote.lines) {
    for (const a of line.allocations) {
      taken.add(a.ref.path);
      const wasHeld = held.get(a.ref.path) ?? 0;
      // Sold but still on the shelf until the rider collects it
      // (catalog/reservations.ts).
      tx.update(a.ref, {
        quantity: a.current - a.take,
        reserved: FieldValue.increment(a.take - wasHeld),
        updatedAt: now,
      });
      // Stock history (admin Inventory): sales show next to adjustments.
      tx.create(db.collection("inventoryMovements").doc(), {
        storeId: a.storeId,
        sellerId: line.sellerId === ZYPPI_SELLER_ID ? null : line.sellerId,
        productId: line.productId,
        variantId: line.variantId,
        delta: -a.take,
        before: a.current,
        after: a.current - a.take,
        reason: "order",
        note: null,
        orderId: orderRef.id,
        actorUid: null,
        actorEmail: null,
        at: now,
      });
    }
  }

  // Held for this payment but not in the order (cart changed): back on sale.
  for (const [path, units] of held) {
    if (taken.has(path) || units <= 0) continue;
    tx.update(db.doc(path), {
      quantity: FieldValue.increment(units),
      reserved: FieldValue.increment(-units),
      updatedAt: now,
    });
  }

  const items = quote.lines.map((l) => ({
    productId: l.productId,
    variantId: l.variantId,
    name: l.name,
    unit: l.unit,
    image: l.image,
    quantity: l.quantity,
    pricePaise: l.pricePaise,
    // Frozen at order time: who sold it, what the seller is paid and
    // what Zyppi keeps per unit (settlement, invoices, margin report).
    // The payout / margin go to private/ops only (below).
    offerId: l.offerId,
    sellerId: l.sellerId,
    sellerName: l.sellerName,
    model: l.model,
    payoutPaise: l.payoutPaise,
    marginPaise: l.marginPaise,
  }));
  const summary = sellerSummary(quote.lines);
  // Batch 3 R2: what the customer can read. Stop address / position /
  // phone and the money stay in private/ops (written below).
  const publicItems = items.map(withoutLineMoney);

  tx.create(orderRef, {
    userId: p.uid,
    status: "placed",
    placedAt: now,
    addressId: p.addressId,
    addressLabel: quote.addressLabel,
    addressText: quote.addressText,
    // Full copy for the admin panel / invoices; survives address edits
    // and account deletion.
    address: quote.address,
    serviceAreaId: quote.serviceAreaId,
    deliverySlotId: p.deliverySlotId,
    // Shown to the rider and in the admin panel.
    deliveryInstructions: parseInstructions(p.deliveryInstructions),
    // The slot's promise, or longer when packing + the route need it.
    etaMinutes: estimateEtaMinutes({
      slotMinutes: quote.etaMinutes,
      prepMinutes: pickupOrder.map((id) => quote.stores.find((st) => st.id === id)?.prepMinutes),
      routeM: routeDistanceM(
        pickupOrder.map((id) => stops[id]),
        { lat: quote.address.lat, lng: quote.address.lng },
      ),
    }),
    couponCode: quote.couponCode,
    paymentMethod: method,
    // amountPaise: what is paid outside the wallet (PayU, or cash at the
    // door); walletPaise: what the wallet paid. Together: totalPaise.
    payment: {
      method,
      amountPaise: payablePaise,
      status: paidUpFront ? "succeeded" : payment.status,
      providerReference: payment.providerReference,
    },
    walletPaise,
    // Rider app: cash to take at the door (0 unless cash on delivery).
    cashToCollectPaise: method === COD ? payablePaise : 0,
    ...(replacement
      ? { replacementOf: replacement.orderId, issueId: replacement.issueId, claimAmountPaise: replacement.claimAmountPaise }
      : {}),
    itemTotalPaise: quote.itemTotalPaise,
    deliveryFeePaise: quote.deliveryFeePaise,
    handlingFeePaise: quote.handlingFeePaise,
    tipPaise: quote.tipPaise,
    discountPaise: quote.discountPaise,
    totalPaise: quote.totalPaise,
    // Counted against the coupon's limits; cancelling gives the use back.
    couponRedeemed: quote.couponCode != null,
    // A paid order whose coupon was over its limits by then: placed anyway
    // (the customer paid that price), flagged for ops (audit C-6).
    ...(quote.couponOverused ? { needsReview: "coupon_overuse" } : {}),
    // Added to users/{uid}.orderCount / totalSpentPaise (see below); a
    // replacement isn't a new order for the customer.
    countedForUser: !replacement,
    // 1 = the customer's first order (stats: new vs repeat).
    customerOrderNo,
    // Rider app: the delivery partner's call button.
    contactPhone: (userSnap.get("phone") as string | undefined) ?? null,
    riderName: null,
    riderPhone: null,
    // Which store's stock filled each line, so a cancellation puts it back
    // where it came from.
    allocations: quote.lines.flatMap((l) =>
      l.allocations.map((a) => ({
        storeId: a.storeId,
        sellerId: l.sellerId,
        productId: l.productId,
        variantId: l.variantId,
        quantity: a.take,
      })),
    ),
    items: publicItems,
    // Seller app queries `sellerIds array-contains`. Their totals, payout
    // and margin are in private/ops only (Batch 3 R2).
    sellerIds: summary.sellerIds,
    pickups: publicStops(stops),
    pickupOrder,
    pickupCount: pickupOrder.length,
    // Stores still holding this order's units (catalog/reservations.ts).
    [RESERVED_STORES]: [...new Set(quote.lines.flatMap((l) => l.allocations.map((a) => a.storeId)))],
    // Sellers accept / mark ready in the seller app (seller_orders.ts).
    sellerStatus: Object.fromEntries(toAccept.map((id) => [id, "pending"])),
    sellersPending: toAccept.length > 0,
    sellerAcceptDeadline: toAccept.length
      ? Timestamp.fromMillis(Date.now() + quote.acceptSlaMinutes * 60_000)
      : null,
  });
  for (const [storeId, stop] of Object.entries(stops)) {
    if (stop.otpRequired) {
      tx.create(orderRef.collection(PICKUP_CODES).doc(storeId), { code: newPickupCode(), attempts: 0 });
    }
  }
  // Ops and finance only (firestore.rules): stop contacts and money, from
  // the full stops and items (the order itself has neither). Stats count
  // this order's payout / margin from here (statsCounted starts at 0).
  tx.create(opsRef(orderRef), {
    ...buildOrderOps({ pickups: stops, items, ...summary }, { payoutPaise: 0, marginPaise: 0 }),
    createdAt: now,
  });
  tx.create(orderRef.collection("events").doc(), { status: "placed", createdAt: now });
  // 4-digit code the customer tells the rider at the door (riderDeliver).
  // Only the customer and staff can read it (firestore.rules).
  tx.create(orderRef.collection("private").doc("handover"), { code: newHandoverCode(), attempts: 0 });
  for (const ref of quote.cartRefs) tx.delete(ref);
  if (quote.couponCode) {
    recordRedemption(tx, quote.couponCode, p.uid, orderRef.id, quote.discountPaise);
  }
  if (wallet?.kind === "direct" && walletPaise > 0) {
    writeWalletEntry(tx, p.uid, `order_${orderRef.id}`, {
      type: "spend",
      amountPaise: -walletPaise,
      reason: "Order payment",
      orderId: orderRef.id,
    });
  } else if (holdSnap) {
    // Already taken off the balance when reserved; now it's spent.
    tx.update(holdSnap.ref, { status: "spent", orderId: orderRef.id });
  }
  // Customer aggregates for notification segments (cancelling takes the
  // order back off; lastOrderAt stays).
  if (!replacement) {
    tx.set(
      db.collection("users").doc(p.uid),
      {
        orderCount: FieldValue.increment(1),
        totalSpentPaise: FieldValue.increment(quote.totalPaise),
        lastOrderAt: now,
        serviceAreaId: quote.serviceAreaId,
      },
      { merge: true },
    );
  }

  return orderRef.id;
}
