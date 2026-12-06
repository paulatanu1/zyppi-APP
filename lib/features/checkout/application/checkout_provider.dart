import 'dart:async';

import 'package:easy_localization/easy_localization.dart';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/legacy.dart';
import 'package:zippy/core/analytics/analytics_service.dart';
import 'package:zippy/core/domain/address.dart';
import 'package:zippy/core/cart/application/cart_provider.dart';
import 'package:zippy/core/config/env.dart';
import 'package:zippy/core/data/address_repository_impl.dart';
import 'package:zippy/core/data/delivery_slot_repository_impl.dart';
import 'package:zippy/core/data/profile_repository_impl.dart';
import 'package:zippy/core/domain/order.dart';
import 'package:zippy/core/domain/order_item.dart';
import 'package:zippy/core/domain/order_status.dart';
import 'package:zippy/core/order/data/order_repository_impl.dart';
import 'package:zippy/core/payments/data/payment_repository_impl.dart';
import 'package:zippy/core/payments/data/payu_checkout.dart';
import 'package:zippy/core/payments/data/pending_payment_store.dart';
import 'package:zippy/core/payments/domain/payment_repository.dart';
import 'package:zippy/core/payments/presentation/payment_options.dart';
import 'package:zippy/core/payments/domain/payment_order.dart';
import 'package:zippy/features/checkout/application/checkout_errors.dart';
import 'package:zippy/features/checkout/application/checkout_state.dart';
import 'package:zippy/features/wallet/data/wallet_repository.dart';

// How long to wait before each payment-status check: PayU can report a
// payment as pending for a few seconds after the SDK returns success.
const _verifyDelays = [
  Duration.zero,
  Duration(seconds: 2),
  Duration(seconds: 3),
  Duration(seconds: 5),
  Duration(seconds: 8),
];

/// How a payment check ended.
enum _PaymentCheck { placed, review, failed, pending }

class CheckoutProvider extends StateNotifier<CheckoutState> {
  final Ref ref;

  CheckoutProvider(this.ref)
    : super(CheckoutState(paymentMethod: defaultPaymentMethod)) {
    // A method switched off in Settings → Services moves the choice to the
    // first one still offered (cash on delivery at worst).
    ref.listen(enabledPaymentMethodsProvider, (_, methods) {
      if (mounted && !methods.contains(state.paymentMethod)) {
        state = state.copyWith(paymentMethod: methods.first);
      }
    }, fireImmediately: true);
    _load();
  }

  Future<void> _load() async {
    // Skeletons only on the first load; a reload (e.g. after adding an
    // address) keeps the current cards on screen.
    state = state.copyWith(loading: state.slots.isEmpty, error: null);

    try {
      // Independent reads: one round trip of wait instead of two.
      final (addresses, slots) = await (
        ref.read(addressRepositoryProvider).fetchAddresses(),
        ref.read(deliverySlotRepositoryProvider).fetchSlots(),
      ).wait;
      if (!mounted) return;

      // Prefer: an address just added on reload, then the current pick,
      // then the default, then the first.
      final previousIds = {for (final a in state.addresses) a.id};
      final added = state.addresses.isEmpty
          ? const <Address>[]
          : addresses.where((a) => !previousIds.contains(a.id));
      final current = addresses.where((a) => a.id == state.selectedAddress?.id);
      final defaultAddress = addresses.where((a) => a.isDefault);
      final keptSlot = slots.where((s) => s.id == state.selectedSlot?.id);

      state = state.copyWith(
        addresses: addresses,
        selectedAddress: added.isNotEmpty
            ? added.first
            : current.isNotEmpty
            ? current.first
            : defaultAddress.isNotEmpty
            ? defaultAddress.first
            : addresses.firstOrNull,
        slots: slots,
        selectedSlot: keptSlot.isNotEmpty ? keptSlot.first : slots.firstOrNull,
        loading: false,
      );
    } catch (error) {
      if (mounted) {
        state = state.copyWith(loading: false, error: error.toString());
      }
      return;
    }

    // Analytics must never turn a loaded checkout into the error state.
    try {
      unawaited(
        AnalyticsService.logBeginCheckout(
          totalPaise: ref.read(cartProvider).bill.totalPaise,
        ).catchError((_) {}),
      );
    } catch (_) {}

    unawaited(_applyPreferredMethod());

    // A payment started earlier (user left checkout, or the app was
    // killed) that never became an order: settle it before anything else
    // so the customer isn't asked to pay twice.
    if (!Env.isMockDataSource &&
        mounted &&
        ref.read(pendingPaymentStoreProvider).read() != null) {
      state = state.copyWith(placingOrder: true);
      final handled = await _resolvePendingPayment();
      if (!handled && mounted) state = state.copyWith(placingOrder: false);
    }
  }

  Future<void> retry() => _load();

  void selectAddress(String addressId) {
    final match = state.addresses.where((a) => a.id == addressId);
    if (match.isEmpty) return;

    state = state.copyWith(selectedAddress: match.first);
  }

  void selectSlot(String slotId) {
    final match = state.slots.where((s) => s.id == slotId);
    if (match.isEmpty) return;

    state = state.copyWith(selectedSlot: match.first);
  }

  bool _methodChosen = false;

  void setUseWallet(bool use) => state = state.copyWith(useWallet: use);

  /// Turns one delivery instruction on or off.
  void toggleInstruction(String key) {
    final now = [...state.deliveryInstructions];
    now.contains(key) ? now.remove(key) : now.add(key);
    state = state.copyWith(deliveryInstructions: now);
  }

  /// The wallet's part of this order and the balance it came from, as
  /// the screen shows them right now.
  ({int balance, int applied}) walletSplit() {
    final balance = ref.read(walletBalanceProvider).value ?? 0;
    final total = ref.read(cartProvider).bill.totalPaise;
    return (
      balance: balance,
      applied: walletToApply(balance, total, use: state.useWallet),
    );
  }

  void selectPaymentMethod(String method) {
    _methodChosen = true;
    state = state.copyWith(paymentMethod: method);
  }

  /// Account → Payment settings: start with the user's preferred method,
  /// unless they've already picked one on this screen.
  Future<void> _applyPreferredMethod() async {
    try {
      final profile = await ref.read(profileRepositoryProvider).fetchProfile();
      final preferred = profile.preferredPaymentMethod;
      if (preferred != null &&
          ref.read(enabledPaymentMethodsProvider).contains(preferred) &&
          mounted &&
          !_methodChosen) {
        state = state.copyWith(paymentMethod: preferred);
      }
    } catch (_) {
      // Keep the default; this is only a convenience.
    }
  }

  Future<void> placeOrder() async {
    final cart = ref.read(cartProvider);
    if (state.placingOrder ||
        cart.lines.isEmpty ||
        state.selectedAddress == null ||
        state.selectedSlot == null) {
      return;
    }

    // Clear the last payment error so the same message (e.g. still
    // pending) shows again on retry.
    state = state.copyWith(placingOrder: true, error: null, paymentError: null);

    // The server orders what's in *its* copy of the cart, and taps sync to
    // it in the background — push any pending ones first.
    try {
      await ref.read(cartProvider.notifier).flush();
    } catch (_) {
      _fail('cartNotSynced'.tr());
      return;
    }
    if (!mounted) return;

    // Wallet: the server re-reads the balance in the order's own
    // transaction and refuses if it isn't the one shown here.
    final wallet = walletSplit();
    final walletCoversAll =
        wallet.applied > 0 && wallet.applied >= cart.bill.totalPaise;

    // The mock flavor has no real payment gateway to open — every method
    // just places the order directly, same as COD always does.
    if (state.paymentMethod == codPaymentMethod ||
        walletCoversAll ||
        Env.isMockDataSource) {
      try {
        final orderId = await ref
            .read(orderRepositoryProvider)
            .placeOrder(
              _orderFromCart().copyWith(
                paymentMethod: walletCoversAll
                    ? walletPaymentMethod
                    : state.paymentMethod,
              ),
              deliverySlotId: state.selectedSlot!.id,
              couponCode: cart.appliedCoupon?.code,
              useWallet: wallet.applied > 0,
              walletBalancePaise: wallet.applied > 0 ? wallet.balance : null,
              expectedTotalPaise: cart.bill.totalPaise,
            );
        await _onOrderPlaced(orderId, cart.bill.totalPaise);
      } catch (error) {
        _refreshIfPricesChanged(error);
        _fail(friendlyOrderError(error));
      }
      return;
    }

    // Online payments aren't offered in this build (no PayU credentials yet).
    if (!Env.onlinePaymentsEnabled) {
      _fail('paymentFailed'.tr());
      return;
    }

    // A payment from an earlier attempt that never settled: re-check it
    // instead of charging again, whatever the cart total is now.
    if (await _resolvePendingPayment() || !mounted) return;

    final PaymentOrder paymentOrder;
    try {
      // Priced server-side from the synced cart; fails here (before any
      // money moves) if something is out of stock or undeliverable.
      paymentOrder = await ref
          .read(paymentRepositoryProvider)
          .createOrder(
            paymentMethod: state.paymentMethod,
            addressId: state.selectedAddress!.id,
            deliverySlotId: state.selectedSlot!.id,
            couponCode: cart.appliedCoupon?.code,
            tipPaise: cart.tipPaise,
            deliveryInstructions: state.deliveryInstructions,
            useWallet: wallet.applied > 0,
            walletBalancePaise: wallet.applied > 0 ? wallet.balance : null,
            expectedTotalPaise: cart.bill.totalPaise,
          );
    } catch (error) {
      _refreshIfPricesChanged(error);
      _fail(friendlyOrderError(error));
      return;
    }

    await ref.read(pendingPaymentStoreProvider).save(paymentOrder.txnid);

    final PayUCheckoutResult sdkResult;
    try {
      sdkResult = await PayUCheckout(ref.read(paymentRepositoryProvider))
          .open(paymentOrder);
    } catch (_) {
      // The SDK itself failed to open; the server check below settles it.
      await _confirmPayment(paymentOrder.txnid, delays: const [Duration.zero]);
      return;
    }
    if (!mounted) return;

    // Even when the SDK reports failure, check once with the server: the
    // payment may have gone through (e.g. the app was backgrounded). If
    // PayU closed without saying (closed), it may have been paid, so
    // give the server the full settling time.
    await _confirmPayment(
      paymentOrder.txnid,
      delays:
          sdkResult == PayUCheckoutResult.success ||
              sdkResult == PayUCheckoutResult.closed
          ? _verifyDelays
          : const [Duration.zero],
    );
  }

  /// Settles the payment left in [PendingPaymentStore], if any. Returns
  /// true when that settled checkout for now (an order, a review or an
  /// error on screen); false when there's nothing to wait for and a new
  /// payment may start.
  ///
  /// A recent payment is waited on, so the customer isn't charged twice.
  /// One PayU has left unsettled for [PendingPayment.staleAfter] (the
  /// bank page never finished) is checked once and then let go: the
  /// server's reconciler still turns a late capture into an order.
  Future<bool> _resolvePendingPayment() async {
    final store = ref.read(pendingPaymentStoreProvider);
    final pending = store.read();
    if (pending == null) return false;

    if (!pending.isStale(DateTime.now())) {
      await _confirmPayment(pending.txnid);
      return true;
    }

    final check = await _confirmPayment(
      pending.txnid,
      delays: const [Duration.zero],
      quiet: true,
    );
    if (check == _PaymentCheck.placed || check == _PaymentCheck.review) {
      return true;
    }
    await store.clear();
    return false;
  }

  /// Asks the server about [txnid] until PayU settles it. The
  /// server creates the order itself once the payment is confirmed, so
  /// this only has to report the outcome. Leaving checkout mid-way is
  /// safe: the payment stays in [PendingPaymentStore] and is re-checked
  /// next time.
  ///
  /// [quiet]: a failed or still-pending payment isn't reported on screen
  /// (the caller decides what follows).
  Future<_PaymentCheck> _confirmPayment(
    String txnid, {
    List<Duration> delays = _verifyDelays,
    bool quiet = false,
  }) async {
    final store = ref.read(pendingPaymentStoreProvider);

    for (final delay in delays) {
      await Future<void>.delayed(delay);
      if (!mounted) return _PaymentCheck.pending;

      final PaymentVerification verification;
      try {
        verification = await ref
            .read(paymentRepositoryProvider)
            .verifyPayment(txnid);
      } catch (_) {
        continue; // network blip — try again on the next delay
      }
      if (!mounted) return _PaymentCheck.pending;

      if (verification.orderId != null) {
        await store.clear();
        await _onOrderPlaced(
          verification.orderId!,
          ref.read(cartProvider).bill.totalPaise,
        );
        return _PaymentCheck.placed;
      }

      if (verification.needsReview) {
        await store.clear();
        _fail('paymentNeedsReview'.tr());
        return _PaymentCheck.review;
      }

      if (!verification.verified && !verification.pending) {
        await store.clear();
        if (!quiet) _fail('paymentFailed'.tr());
        return _PaymentCheck.failed;
      }
    }

    if (!quiet) _fail('paymentPendingRetry'.tr());
    return _PaymentCheck.pending;
  }

  Future<void> _onOrderPlaced(String orderId, int totalPaise) async {
    try {
      unawaited(
        AnalyticsService.logPurchase(
          orderId: orderId,
          totalPaise: totalPaise,
        ).catchError((_) {}),
      );
    } catch (_) {}

    await ref.read(cartProvider.notifier).clear();
    if (!mounted) return;

    state = state.copyWith(placingOrder: false, placedOrderId: orderId);
  }

  void _fail(String message) {
    if (!mounted) return;
    state = state.copyWith(placingOrder: false, paymentError: message);
  }

  /// The server's total differed from the bill shown (a price changed):
  /// re-read the cart's prices so the bill on screen is the one that will
  /// be charged, and the customer can place the order again.
  void _refreshIfPricesChanged(Object error) {
    if (isPriceChanged(error)) {
      unawaited(ref.read(cartProvider.notifier).retry());
    }
  }

  /// The client-side view of the order; only the mock repository stores
  /// it as-is (the placeOrder function re-derives everything server-side).
  Order _orderFromCart() {
    final cart = ref.read(cartProvider);

    return Order(
      id: 'order-${DateTime.now().millisecondsSinceEpoch}',
      items: cart.lines
          .map(
            (line) => OrderItem(
              productId: line.product.id,
              variantId: line.variant.id,
              name: line.product.name,
              unit: line.variant.label,
              quantity: line.quantity,
              pricePaise: line.unitPricePaise,
              image: line.product.image,
              sellerId: line.offer?.sellerId,
              sellerName: line.offer?.sellerName,
            ),
          )
          .toList(),
      status: OrderStatus.placed,
      placedAt: DateTime.now(),
      itemTotalPaise: cart.bill.itemTotalPaise,
      deliveryFeePaise: cart.bill.deliveryFeePaise,
      handlingFeePaise: cart.bill.handlingFeePaise,
      tipPaise: cart.bill.tipPaise,
      discountPaise: cart.bill.discountPaise,
      totalPaise: cart.bill.totalPaise,
      addressId: state.selectedAddress!.id,
      addressLabel: state.selectedAddress!.label,
      addressText: [
        state.selectedAddress!.line1,
        state.selectedAddress!.area,
        state.selectedAddress!.city,
      ].where((s) => s.isNotEmpty).join(', '),
      paymentMethod: state.paymentMethod,
      etaMinutes: state.selectedSlot?.etaMinutes,
      deliveryInstructions: state.deliveryInstructions,
    );
  }
}

final checkoutProvider =
    StateNotifierProvider.autoDispose<CheckoutProvider, CheckoutState>(
      (ref) => CheckoutProvider(ref),
    );
