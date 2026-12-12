import { parseInstructions } from "../customer/model";
import { assertNotBlocked } from "../admin/customers";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { HttpsError, onCall } from "firebase-functions/https";
import { db } from "../shared/firebase";
import { assertHasPhone } from "../shared/account_checks";
import { requireAccount, requireString, requireUid, toHttpsError } from "../shared/callable";
import { METHOD_UNAVAILABLE, assertCanOrder, getFeatures } from "../shared/features";
import { ONLINE_METHODS, OrderError, quoteOrder } from "../orders/quote";
import { normalizeCode } from "../coupons/model";
import { PRICE_CHANGED, shownTotalOf } from "../orders/place_order";
import { logLifecycle } from "../shared/log";
import {
  PAYU_SECRETS,
  amountString,
  classifyHash,
  isPayUProd,
  merchantKey,
  merchantSalt,
  newTxnId,
  payUSdkEnvironment,
  signHash,
  userCredential,
} from "./payu";
import { settleIntent } from "./settle";
import { clearPriorHolds, readPriorHolds, writeStockHold } from "./stock_hold";
import { holdId, writeWalletEntry } from "../wallet/ledger";
import { WALLET_BALANCE_CHANGED, WALLET_COVERS_ORDER, walletBalanceOf, walletToApply } from "../wallet/model";
import { HOT } from "../shared/scaling";
import { rateLimit } from "../shared/rate_limit";

const PRODUCT_INFO = "Zyppi order";

/** The production Firebase project: PayU must be in PRODUCTION there. */
export const PROD_PROJECT_ID = "zippy-app-2024";

/**
 * True when PayU is still in TEST mode on the production project (audit
 * C-1): customers would "pay" in PayU's sandbox and get real orders.
 */
export function payUTestOnProd(projectId: string | undefined, payUProd: boolean): boolean {
  return projectId === PROD_PROJECT_ID && !payUProd;
}

/**
 * The customer already has an unfinished online checkout with this coupon
 * (audit C-6): a one-use coupon can't be paid for twice at once. Ends when
 * that checkout is paid, fails or expires (settle.ts, reconcile.ts).
 */
export const COUPON_IN_USE = "COUPON_IN_USE";

/** PayU wants a plain first name, a valid-looking email and 10 digits. */
function payerDetails(user: Record<string, unknown>, authPhone: string | undefined) {
  const name = String(user.fullName ?? "")
    .replace(/[^A-Za-z ]/g, "")
    .trim()
    .split(/\s+/)[0];
  const email = String(user.email ?? "").trim();
  const digits = String(user.phone ?? authPhone ?? "").replace(/\D/g, "").slice(-10);
  return {
    firstName: name || "Customer",
    email: /^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/.test(email) ? email : "orders@zyppi.one",
    phone: digits.length === 10 ? digits : "9999999999",
  };
}

/**
 * Starts a PayU payment for the caller's server cart. The amount is never
 * taken from the client: quoteOrder validates address, slot, stock and
 * coupon and prices it from the live catalog, so an order that can't be
 * placed is rejected before the customer pays.
 *
 * Stock: the quoted units are held for the payment (payments/stock_hold.ts)
 * in the transaction that creates the intent.
 *
 * Wallet (`useWallet`): the balance is checked and the wallet part
 * reserved (taken off the balance, `pay_{txnid}` held) in the same
 * transaction that creates the intent, so it can't be spent twice while
 * PayU is open. PayU is asked only for the rest. A failed / expired
 * payment gives the reservation back (settle.ts, reconcile.ts). If the
 * wallet covers it all, use placeOrder with "Wallet" (WALLET_COVERS_ORDER).
 *
 * Request: {paymentMethod: "UPI" | "Credit or debit card", addressId,
 *           deliverySlotId, couponCode?, tipPaise?, useWallet?, walletBalancePaise?,
 *           expectedTotalPaise?}
 * A total different from `expectedTotalPaise` (the bill the app showed) is
 * refused with PRICE_CHANGED before PayU opens; a coupon already on another
 * open checkout of the customer's with COUPON_IN_USE.
 * Response: {txnid, key, amount, productInfo, firstName, email, phone,
 *            environment, userCredential, amountPaise, walletPaise, totalPaise}
 */
export const createPayUOrder = onCall({ ...HOT, secrets: PAYU_SECRETS }, async (request) => {
  const uid = requireAccount(request);
  rateLimit("createPayUOrder", uid);
  const data = (request.data ?? {}) as Record<string, unknown>;

  const paymentMethod = typeof data.paymentMethod === "string" ? data.paymentMethod : "UPI";
  if (!ONLINE_METHODS.includes(paymentMethod)) {
    throw new HttpsError("invalid-argument", "Invalid request");
  }
  if (payUTestOnProd(process.env.GCLOUD_PROJECT, isPayUProd())) {
    logger.error("payu.test_on_prod", { event: "payu.test_on_prod", uid, paymentMethod });
    throw new HttpsError("failed-precondition", METHOD_UNAVAILABLE);
  }
  const features = await getFeatures();
  assertCanOrder(features, paymentMethod);
  await assertNotBlocked(uid);
  await assertHasPhone(uid);

  const params = {
    uid,
    closedAreaIds: features.closedAreaIds,
    openAt: new Date(),
    addressId: requireString(data.addressId, "addressId"),
    deliverySlotId: requireString(data.deliverySlotId, "deliverySlotId"),
    couponCode: typeof data.couponCode === "string" ? data.couponCode : null,
    tipPaise: Math.trunc(Number(data.tipPaise ?? 0)),
    paymentMethod,
    deliveryInstructions: parseInstructions(data.deliveryInstructions),
  };
  const coupon = normalizeCode(params.couponCode);

  const shownTotal = shownTotalOf(data);
  const useWallet = data.useWallet === true;
  const shownBalancePaise = Number.isInteger(data.walletBalancePaise) ? (data.walletBalancePaise as number) : null;
  const txnid = newTxnId();
  const intentRef = db.collection("paymentIntents").doc(txnid);
  const userDocRef = db.collection("users").doc(uid);
  let result: { user: Record<string, unknown>; walletPaise: number; totalPaise: number };
  try {
    // One transaction: the quote's stock is held for this payment (so the
    // last unit can't be sold to someone else while PayU is open), taking
    // over any hold of the customer's earlier open checkouts, with the
    // wallet part and the intent.
    result = await db.runTransaction(async (tx) => {
      // The customer's earlier open checkouts: their stock moves to this
      // one, so at most one cart per customer is held (stock_hold.ts).
      const prior = await readPriorHolds(tx, uid);
      if (coupon && prior.couponCodes.includes(coupon)) throw new HttpsError("failed-precondition", COUPON_IN_USE);
      const quote = await quoteOrder(tx, { ...params, heldUnits: prior.held });
      const totalPaise = quote.totalPaise;
      if (shownTotal != null && totalPaise !== shownTotal) throw new OrderError(PRICE_CHANGED);
      const snap = await tx.get(userDocRef);
      const balance = walletBalanceOf(snap.data());
      if (useWallet && shownBalancePaise != null && shownBalancePaise !== balance) {
        throw new HttpsError("failed-precondition", WALLET_BALANCE_CHANGED);
      }
      const walletPaise = walletToApply(balance, totalPaise, useWallet);
      if (walletPaise >= totalPaise) throw new HttpsError("failed-precondition", WALLET_COVERS_ORDER);
      // Writes from here on.
      const stockHold = writeStockHold(tx, quote, prior.held);
      clearPriorHolds(tx, prior, txnid);
      tx.create(intentRef, {
        userId: uid,
        // What PayU charges; plus walletPaise = totalPaise.
        amountPaise: totalPaise - walletPaise,
        walletPaise,
        totalPaise,
        paymentMethod,
        addressId: params.addressId,
        deliverySlotId: params.deliverySlotId,
        couponCode: params.couponCode,
        tipPaise: params.tipPaise,
        deliveryInstructions: params.deliveryInstructions,
        status: "created",
        transactionId: null,
        orderId: null,
        failureReason: null,
        stockHold,
        // The phone PayU is given for this checkout: quick-pay hashes are
        // signed only for it (signPayUHash).
        payerPhone: payerDetails(snap.data() ?? {}, request.auth?.token.phone_number).phone,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (walletPaise > 0) {
        writeWalletEntry(tx, uid, holdId(txnid), {
          type: "spend",
          amountPaise: -walletPaise,
          reason: "Reserved for an online payment",
          intentId: txnid,
          status: "held",
        });
      }
      return { user: snap.data() ?? {}, walletPaise, totalPaise };
    });
  } catch (error) {
    toHttpsError(error, { event: "payment.refused", uid, paymentMethod, shownTotalPaise: shownTotal ?? null });
  }
  const { user, walletPaise, totalPaise } = result;
  logLifecycle("payment.intent", { txnid, uid, paymentMethod, totalPaise, walletPaise });
  const amountPaise = totalPaise - walletPaise;
  const payer = payerDetails(user, request.auth?.token.phone_number);

  return {
    txnid,
    key: merchantKey(),
    amount: amountString(amountPaise),
    productInfo: PRODUCT_INFO,
    ...payer,
    environment: payUSdkEnvironment(),
    // CheckoutPro refuses to take a payment without one, even with saved
    // cards off; it scopes any card the customer chooses to save.
    userCredential: userCredential(merchantKey(), uid),
    amountPaise,
    walletPaise,
    totalPaise,
  };
});

// A payment hash is only signed for an intent created recently.
const SIGNABLE_INTENT_AGE_MS = 60 * 60 * 1000;
// Offers / quick-pay hashes only while a checkout opened this recently.
const SDK_EVENT_INTENT_AGE_MS = 15 * 60 * 1000;

/**
 * Signs a hash CheckoutPro asks for (its `generateHash` callback). The
 * salt stays here, and only safe strings are signed: allow-listed
 * read-only commands, a payment for one of the caller's own open
 * intents at exactly the quoted amount, or (offers / quick-pay) a
 * fresh `body|date|` string during the caller's own open checkout.
 *
 * Request: {hashName, hashString, hashType?, postSalt?}
 * Response: {[hashName]: hash}
 */
export const signPayUHash = onCall({ ...HOT, secrets: PAYU_SECRETS }, async (request) => {
  const uid = requireAccount(request);
  rateLimit("signPayUHash", uid);
  const data = (request.data ?? {}) as Record<string, unknown>;
  const hashRequest = {
    hashName: requireString(data.hashName, "hashName"),
    hashString: requireString(data.hashString, "hashString"),
    hashType: typeof data.hashType === "string" ? data.hashType : null,
    postSalt: typeof data.postSalt === "string" ? data.postSalt : null,
  };

  const decision = classifyHash(hashRequest, merchantKey());
  const refuse = (reason: string): never => {
    logger.warn("Refused PayU hash", { uid, hashName: hashRequest.hashName, reason });
    throw new HttpsError("permission-denied", "Hash not allowed");
  };

  const ownOpenIntent = async (txnid: string) => {
    const intent = (await db.collection("paymentIntents").doc(txnid).get()).data();
    if (!intent || intent.userId !== uid || intent.status !== "created") return null;
    const createdAt = intent.createdAt as Timestamp | undefined;
    if (!createdAt || Date.now() - createdAt.toMillis() > SIGNABLE_INTENT_AGE_MS) return null;
    return intent;
  };

  switch (decision.kind) {
    case "reject":
      return refuse(decision.reason);
    case "payment": {
      const intent = await ownOpenIntent(decision.txnid);
      if (!intent) return refuse("unknown txnid");
      if (intent.amountPaise !== decision.amountPaise) return refuse("amount differs");
      break;
    }
    case "v2": {
      const intent = await ownOpenIntent(decision.txnid);
      if (!intent) return refuse("unknown txnid");
      if (intent.amountPaise !== decision.amountPaise) return refuse("amount differs");
      break;
    }
    case "command":
      break;
    case "userCommand":
      if (decision.credential !== userCredential(merchantKey(), uid)) {
        return refuse("another user's credential");
      }
      break;
    case "sdkEvent": {
      // Only during the caller's own checkout: an open intent from the
      // last 15 minutes.
      // Bounded: only the window checked below, newest first.
      const open = await db
        .collection("paymentIntents")
        .where("userId", "==", uid)
        .where("status", "==", "created")
        .where("createdAt", ">=", Timestamp.fromMillis(Date.now() - SDK_EVENT_INTENT_AGE_MS))
        .orderBy("createdAt", "desc")
        .limit(10)
        .get();
      if (
        decision.credential !== null &&
        decision.credential !== userCredential(merchantKey(), uid)
      ) {
        return refuse("another user's credential");
      }
      const fresh = open.docs.some((doc) => {
        const createdAt = doc.get("createdAt") as Timestamp | undefined;
        return (
          createdAt &&
          Date.now() - createdAt.toMillis() <= SDK_EVENT_INTENT_AGE_MS &&
          (decision.amountPaise === null || doc.get("amountPaise") === decision.amountPaise) &&
          (decision.txnid === null || doc.id === decision.txnid) &&
          (decision.phone === null || doc.get("payerPhone") === decision.phone)
        );
      });
      if (!fresh) return refuse("no open checkout for this amount / txnid / phone");
      logger.info("Signed PayU SDK event hash", {
        uid,
        hashName: hashRequest.hashName,
        body: decision.bodyShape,
      });
      break;
    }
  }

  return { [hashRequest.hashName]: signHash(hashRequest, merchantSalt()) };
});

/**
 * Confirms a PayU payment server-side (verify_payment) and, once captured
 * for the quoted amount, creates the order. Safe to call repeatedly.
 *
 * Request: {txnid}
 * Response: {verified, pending, orderId, needsReview}
 */
export const verifyPayUPayment = onCall({ ...HOT, secrets: PAYU_SECRETS }, async (request) => {
  const uid = requireUid(request);
  rateLimit("verifyPayUPayment", uid);
  const txnid = requireString(request.data?.txnid, "txnid");

  // Only the payer may check (and complete) their own payment.
  const intent = (await db.collection("paymentIntents").doc(txnid).get()).data();
  if (!intent || intent.userId !== uid) {
    throw new HttpsError("not-found", "Unknown payment");
  }

  let settlement;
  try {
    settlement = await settleIntent(txnid);
  } catch (error) {
    logger.error("PayU verify failed", { txnid, error: String(error) });
    throw new HttpsError("unavailable", "Could not check payment");
  }

  switch (settlement.state) {
    case "completed":
      return { verified: true, pending: false, orderId: settlement.orderId, needsReview: false };
    case "needs_review":
      return { verified: true, pending: false, orderId: null, needsReview: true };
    case "pending":
      return { verified: false, pending: true, orderId: null, needsReview: false };
    case "failed":
      return { verified: false, pending: false, orderId: null, needsReview: false };
  }
});
