import 'dart:async';
import 'dart:math';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/legacy.dart';
import 'package:zippy/core/data/delivery_config_repository.dart';
import 'package:zippy/core/domain/delivery_config.dart';
import 'package:zippy/core/analytics/analytics_service.dart';
import 'package:zippy/core/cart/application/cart_state.dart';
import 'package:zippy/core/cart/data/cart_repository_impl.dart';
import 'package:zippy/core/cart/data/local_cart_store.dart';
import 'package:zippy/core/cart/domain/bill_calculator.dart';
import 'package:zippy/core/cart/domain/cart_line.dart';
import 'package:zippy/core/cart/domain/cart_repository.dart';
import 'package:zippy/core/data/catalog_repository.dart';
import 'package:zippy/core/data/catalog_repository_impl.dart';
import 'package:zippy/core/data/coupon_repository.dart';
import 'package:zippy/core/data/coupon_repository_impl.dart';
import 'package:zippy/core/domain/coupon.dart';
import 'package:zippy/core/data/provider/shared_preference_provider.dart';
import 'package:zippy/core/domain/cart_item.dart';
import 'package:zippy/core/domain/product.dart';
import 'package:zippy/core/domain/product_variant.dart';
import 'package:zippy/core/marketplace/data/marketplace_repository_impl.dart';
import 'package:zippy/core/marketplace/domain/marketplace_repository.dart';
import 'package:zippy/core/marketplace/domain/offer.dart';
import 'package:zippy/core/utils/snack_bar.dart';

/// Which cart limit stopped an increase.
enum CartLimit {
  /// [CartNotifier.maxPerItem] units of one item.
  perItem,

  /// [CartNotifier.maxUnitsPerOrder] units in the order.
  perOrder;

  String get messageKey =>
      this == perItem ? 'cartMaxPerItem' : 'cartMaxPerOrder';

  int get value =>
      this == perItem ? CartNotifier.maxPerItem : CartNotifier.maxUnitsPerOrder;
}

/// Local-first cart. A tap changes [state] and [store] synchronously, so
/// the UI updates on the same frame; the server ([remote], firebase data source
/// only) is synced in the background:
/// - push: [pushDebounce] after the last tap, each changed ("dirty")
///   variant is written once with its latest quantity. Failures keep the
///   local cart and retry with backoff, and again on app resume.
/// - pull: on start, resume and [retry], the server's cart is merged in;
///   the server wins for variants with no unsynced local change.
class CartNotifier extends StateNotifier<CartState> {
  static const pushDebounce = Duration(milliseconds: 400);
  static const _minRetry = Duration(seconds: 2);
  static const _maxRetry = Duration(seconds: 30);

  final LocalCartStore store;
  final CartRepository? remote;
  final CatalogRepository catalogRepository;
  final CouponRepository couponRepository;

  /// Current prices of sellers' lines on pull (firebase data source).
  final MarketplaceRepository? marketplace;

  Timer? _pushTimer;
  Duration _retryDelay = _minRetry;
  Future<bool>? _pushInFlight;
  late final AppLifecycleListener _lifecycle;

  /// Bumped on every local change to a line (by [CartLine.key]), so a
  /// push that raced a newer tap doesn't mark that newer value as synced.
  final Map<String, int> _versions = {};

  CartNotifier(
    this.store,
    this.remote,
    this.catalogRepository,
    this.couponRepository, {
    this.marketplace,
  }) : super(CartState(loading: false)) {
    final (lines, over) = withinLimits(store.readLines());
    _setLines(lines, persist: over.isNotEmpty);
    over.forEach(_markChanged);
    // Only a first-ever launch (nothing on the device yet) waits on the
    // server; otherwise the saved cart shows straight away.
    state = state.copyWith(loading: remote != null && lines.isEmpty);

    _lifecycle = AppLifecycleListener(onResume: _sync);
    _sync();
  }

  // ---- Reads -------------------------------------------------------------

  /// The line buying [variantId] from [offer]'s seller (Zyppi's own stock
  /// when null).
  int quantityOf(String productId, String variantId, {OfferPick? offer}) {
    final key = CartLine.keyFor(variantId, _seller(offer));
    final line = state.lines.where(
      (l) => l.product.id == productId && l.key == key,
    );
    return line.isEmpty ? 0 : line.first.quantity;
  }

  /// Zyppi's own offer is kept as "no offer": its lines stay keyed by
  /// variant id, which the server reads as Zyppi's stock.
  static OfferPick? _seller(OfferPick? offer) => cartKeyPick(offer);

  // ---- Local writes (synchronous) ---------------------------------------

  /// Most units of one variant in a cart (all sellers' lines together).
  /// Must match MAX_QTY_PER_ITEM in functions/src/orders/quote.ts and the
  /// cart row cap in firestore.rules.
  static const maxPerItem = 5;

  /// Most units in one order. Must match MAX_UNITS_PER_ORDER in
  /// functions/src/orders/quote.ts.
  static const maxUnitsPerOrder = 50;

  /// Called when a tap asked for more than a limit allows (the app shows a
  /// message; see [cartProvider]).
  void Function(CartLimit limit)? onLimit;

  /// Units of [variantId] in lines other than [exceptKey].
  int _variantUnits(String variantId, String exceptKey) => state.lines
      .where((l) => l.variant.id == variantId && l.key != exceptKey)
      .fold(0, (sum, l) => sum + l.quantity);

  /// Units in the cart outside the line [exceptKey].
  int _orderUnits(String exceptKey) => state.lines
      .where((l) => l.key != exceptKey)
      .fold(0, (sum, l) => sum + l.quantity);

  /// Whether one more unit of [variantId] fits both limits.
  bool canAddOne(String variantId) =>
      _variantUnits(variantId, '') < maxPerItem &&
      _orderUnits('') < maxUnitsPerOrder;

  /// Returns the limit that stopped an increase, if any.
  CartLimit? setQuantity({
    required Product product,
    required ProductVariant variant,
    required int quantity,
    OfferPick? offer,
  }) {
    final seller = _seller(offer);
    final key = CartLine.keyFor(variant.id, seller);
    final lines = [...state.lines];
    final index = lines.indexWhere(
      (l) => l.product.id == product.id && l.key == key,
    );
    final current = index < 0 ? 0 : lines[index].quantity;

    final itemRoom = maxPerItem - _variantUnits(variant.id, key);
    final orderRoom = maxUnitsPerOrder - _orderUnits(key);
    var next = max(0, quantity);
    CartLimit? limit;
    if (next > current) {
      // Never above a limit; a line already over one (an old cart) only
      // goes down.
      final room = max(current, min(itemRoom, orderRoom));
      if (next > room) {
        limit = itemRoom <= orderRoom ? CartLimit.perItem : CartLimit.perOrder;
        next = room;
      }
    }
    if (limit != null) {
      onLimit?.call(limit);
      if (next == current) return limit;
    }

    if (next == 0) {
      if (index < 0) return limit;
      lines.removeAt(index);
    } else if (index < 0) {
      lines.add(
        CartLine(
          product: product,
          variant: variant,
          quantity: next,
          offer: seller,
        ),
      );
    } else {
      // The latest price seen for that seller.
      lines[index] = lines[index].copyWith(quantity: next, offer: seller);
    }

    _setLines(lines);
    _markChanged(key);
    return limit;
  }

  void _markChanged(String key) {
    if (remote == null) return;
    _versions[key] = (_versions[key] ?? 0) + 1;
    store.markDirty(key);
    _schedulePush(pushDebounce);
  }

  CartLimit? addItem({
    required Product product,
    required ProductVariant variant,
    int quantity = 1,
    OfferPick? offer,
  }) {
    final before = quantityOf(product.id, variant.id, offer: offer);
    final limit = setQuantity(
      product: product,
      variant: variant,
      offer: offer,
      quantity: before + quantity,
    );
    final added = quantityOf(product.id, variant.id, offer: offer) - before;
    if (added <= 0) return limit;

    unawaited(
      AnalyticsService.logAddToCart(
        itemId: variant.id,
        itemName: product.name,
        pricePaise: _seller(offer)?.pricePaise ?? variant.pricePaise,
        quantity: added,
      ).catchError((_) {}),
    );
    return limit;
  }

  /// Product cards show every seller's line of a variant as one count:
  /// "−" takes one from [prefer]'s line, else from the last line added.
  void removeOne({
    required Product product,
    required ProductVariant variant,
    OfferPick? prefer,
  }) {
    final key = CartLine.keyFor(variant.id, _seller(prefer));
    final lines = state.lines.where(
      (l) => l.product.id == product.id && l.variant.id == variant.id,
    );
    final line =
        lines.where((l) => l.key == key).firstOrNull ?? lines.lastOrNull;
    if (line == null) return;
    setQuantity(
      product: product,
      variant: variant,
      offer: line.offer,
      quantity: line.quantity - 1,
    );
  }

  /// [lines] cut down to the limits (a cart saved before them can hold
  /// 207 of one item), with the keys of the lines that changed. Later
  /// lines give way first.
  @visibleForTesting
  static (List<CartLine>, List<String>) withinLimits(List<CartLine> lines) {
    final perVariant = <String, int>{};
    var total = 0;
    final out = <CartLine>[];
    final changed = <String>[];
    for (final line in lines) {
      final used = perVariant[line.variant.id] ?? 0;
      final q = min(
        line.quantity,
        min(maxPerItem - used, maxUnitsPerOrder - total),
      );
      if (q != line.quantity) changed.add(line.key);
      if (q <= 0) continue;
      perVariant[line.variant.id] = used + q;
      total += q;
      out.add(q == line.quantity ? line : line.copyWith(quantity: q));
    }
    return (out, changed);
  }

  void _setLines(List<CartLine> lines, {bool persist = true}) {
    if (persist) store.writeLines(lines);
    state = state.copyWith(
      lines: lines,
      loading: false,
      error: null,
      bill: BillCalculator.calculate(
        delivery: state.delivery,
        lines: lines,
        tipPaise: state.tipPaise,
        coupon: state.appliedCoupon,
      ),
    );
  }

  // ---- Background sync ---------------------------------------------------

  Future<void> _sync() async {
    if (remote == null) return;
    await _push();
    await _pull();
  }

  void _schedulePush(Duration delay) {
    _pushTimer?.cancel();
    _pushTimer = Timer(delay, _push);
  }

  /// Pushes every dirty variant once. Returns false if any write failed
  /// (a retry is then scheduled). Concurrent callers share one run.
  Future<bool> _push() {
    _pushTimer?.cancel();
    return _pushInFlight ??= _pushDirty().whenComplete(
      () => _pushInFlight = null,
    );
  }

  Future<bool> _pushDirty() async {
    final repo = remote;
    if (repo == null) return true;

    for (final key in store.dirtyVariantIds()) {
      final version = _versions[key];
      final line = state.lines.where((l) => l.key == key).firstOrNull;
      // A removed line is deleted by its key (its server doc id).
      final item = CartItem(
        productId: line?.product.id ?? '',
        variantId: line?.variant.id ?? key,
        quantity: line?.quantity ?? 0,
        offerId: line?.offer?.offerId,
      );

      try {
        await repo.setQuantity(item);
      } catch (_) {
        if (mounted) {
          _schedulePush(_retryDelay);
          _retryDelay = Duration(
            milliseconds: min(
              _retryDelay.inMilliseconds * 2,
              _maxRetry.inMilliseconds,
            ),
          );
        }
        return false;
      }

      if (!mounted) return true;
      // A newer tap on this line is already queued; leave it dirty.
      if (_versions[key] == version) store.markClean(key);
    }

    _retryDelay = _minRetry;
    if (mounted && store.dirtyVariantIds().isNotEmpty) {
      _schedulePush(pushDebounce);
    }
    return true;
  }

  Future<void> _pull() async {
    final repo = remote;
    if (repo == null) return;

    try {
      final serverItems = await repo.getItems();

      // Re-read every product in the cart, not just new ones: a line saved
      // on the device keeps whatever price it had when it was added.
      final ids = {
        ...state.lines.map((l) => l.product.id),
        ...serverItems.map((i) => i.productId),
      }..remove('');
      final known = {for (final l in state.lines) l.product.id: l.product};
      if (ids.isNotEmpty) {
        for (final p in await catalogRepository.fetchProductsByIds(
          ids.toList(),
        )) {
          known[p.id] = p;
        }
      }
      // Sellers' current prices (their offers), for every seller line.
      final offerIds = {
        ...state.lines.map((l) => l.offer?.offerId),
        ...serverItems.map((i) => i.offerId),
      }.nonNulls.toList();
      final offers = <String, OfferPick>{
        if (offerIds.isNotEmpty && marketplace != null)
          for (final o in await marketplace!.fetchOffersByIds(offerIds))
            o.id: o.pick,
      };
      if (!mounted) return;

      // Read after the awaits so taps made meanwhile are respected.
      final dirty = store.dirtyVariantIds();
      final serverByKey = {
        for (final i in serverItems) i.offerId ?? i.variantId: i,
      };
      final merged = <CartLine>[];

      // The line with current catalog data (price, name, image) and, for
      // a seller's line, that seller's current price.
      CartLine fresh(CartLine line, int quantity) {
        final product = known[line.product.id];
        final variant = product?.variants
            .where((v) => v.id == line.variant.id)
            .firstOrNull;
        final offer = line.offer == null
            ? null
            : offers[line.offer!.offerId] ?? line.offer;
        return variant == null
            ? line.copyWith(quantity: quantity, offer: offer)
            : CartLine(
                product: product!,
                variant: variant,
                quantity: quantity,
                offer: offer,
              );
      }

      for (final line in state.lines) {
        if (dirty.contains(line.key)) {
          merged.add(fresh(line, line.quantity));
        } else if (serverByKey.remove(line.key) case final item?) {
          merged.add(fresh(line, item.quantity));
        }
        // Clean and gone from the server: removed elsewhere, drop it.
      }
      // Server rows that can't be shown (product gone or inactive, or a
      // seller's offer gone). placeOrder would refuse the whole cart over
      // them, and the user can't see them to remove them, so they are
      // deleted from the server below.
      final stale = <String>[];
      for (final entry in serverByKey.entries) {
        final item = entry.value;
        if (dirty.contains(entry.key)) continue;
        final product = known[item.productId];
        final variant = product?.variants.where((v) => v.id == item.variantId);
        if (variant == null || variant.isEmpty) {
          stale.add(entry.key);
          continue;
        }
        final offer = item.offerId == null ? null : offers[item.offerId];
        // A seller's offer that no longer exists can't be bought.
        if (item.offerId != null && offer == null) {
          if (marketplace != null) stale.add(entry.key);
          continue;
        }
        merged.add(
          CartLine(
            product: product!,
            variant: variant.first,
            quantity: item.quantity,
            offer: offer,
          ),
        );
      }

      final (clamped, over) = withinLimits(merged);
      _setLines(clamped);
      over.forEach(_markChanged);
      // Best effort: a failed delete is retried by the next pull.
      for (final key in stale) {
        unawaited(
          repo
              .setQuantity(CartItem(productId: '', variantId: key, quantity: 0))
              .catchError((Object _) {}),
        );
      }
    } catch (error) {
      // Offline etc.: keep showing the local cart; only surface an error
      // when there's nothing local to show.
      if (mounted) {
        state = state.copyWith(
          loading: false,
          error: state.lines.isEmpty ? error.toString() : null,
        );
      }
    }
  }

  /// Pushes pending changes now. Checkout calls this first because
  /// placeOrder reads the *server's* cart. Throws if anything is still
  /// unsynced afterwards.
  Future<void> flush() async {
    if (remote == null) return;
    await _pushInFlight;
    final ok = await _push();
    if (!ok || store.dirtyVariantIds().isNotEmpty) {
      throw StateError('Cart not synced yet');
    }
  }

  // ---- Bill extras -------------------------------------------------------

  /// ₹100. The server rejects tips above this (MAX_TIP_PAISE in
  /// functions/src/orders/quote.ts).
  static const maxTipPaise = 10000;

  /// New delivery rule (config/delivery): re-price the bill.
  void setDeliveryConfig(DeliveryConfig delivery) {
    if (delivery == state.delivery) return;
    state = state.copyWith(
      delivery: delivery,
      bill: BillCalculator.calculate(
        delivery: delivery,
        lines: state.lines,
        tipPaise: state.tipPaise,
        coupon: state.appliedCoupon,
      ),
    );
  }

  void setTip(int tipPaise) {
    final tip = tipPaise.clamp(0, maxTipPaise);
    state = state.copyWith(
      tipPaise: tip,
      bill: BillCalculator.calculate(
        delivery: state.delivery,
        lines: state.lines,
        tipPaise: tip,
        coupon: state.appliedCoupon,
      ),
    );
  }

  /// [serviceAreaId] is where the customer is shopping, when known (an
  /// area-only coupon is refused elsewhere).
  Future<void> applyCoupon(String code, {String? serviceAreaId}) async {
    state = state.copyWith(couponError: null);

    try {
      final coupon = await couponRepository.findByCode(
        code,
        serviceAreaId: serviceAreaId,
      );

      if (coupon == null) {
        state = state.copyWith(couponError: 'invalidCoupon');
        return;
      }

      state = state.copyWith(
        appliedCoupon: coupon,
        bill: BillCalculator.calculate(
          delivery: state.delivery,
          lines: state.lines,
          tipPaise: state.tipPaise,
          coupon: coupon,
        ),
      );
    } on CouponRejected catch (rejected) {
      state = state.copyWith(couponError: rejected.problem.messageKey);
    } catch (_) {
      // A translation key, like 'invalidCoupon' — never a raw exception.
      state = state.copyWith(couponError: 'couponCheckFailed');
    }
  }

  void removeCoupon() {
    state = state.copyWith(
      appliedCoupon: null,
      bill: BillCalculator.calculate(
        delivery: state.delivery,
        lines: state.lines,
        tipPaise: state.tipPaise,
      ),
    );
  }

  /// After an order: placeOrder already emptied the server cart, so
  /// only the device copy (and its pending changes) needs clearing.
  Future<void> clear() async {
    _pushTimer?.cancel();
    _versions.clear();
    await store.clear();
    // Tip and coupon belong to the order just placed, not the next one.
    state = state.copyWith(appliedCoupon: null, tipPaise: 0, couponError: null);
    _setLines(const []);
  }

  Future<void> retry() {
    state = state.copyWith(loading: state.lines.isEmpty, error: null);
    return _sync();
  }

  @override
  void dispose() {
    _pushTimer?.cancel();
    _lifecycle.dispose();
    super.dispose();
  }
}

final cartProvider = StateNotifierProvider<CartNotifier, CartState>((ref) {
  // Rebuild on login/logout so a new account pulls its own cart.
  ref.watch(sharedPreferenceProvider);

  final notifier = CartNotifier(
    ref.read(localCartStoreProvider),
    ref.read(cartRepositoryProvider),
    ref.read(catalogRepositoryProvider),
    ref.read(couponRepositoryProvider),
    marketplace: ref.read(marketplaceRepositoryProvider),
  )..onLimit = showCartLimit;
  ref.listen(deliveryConfigProvider, (_, next) {
    final config = next.value;
    if (config != null) notifier.setDeliveryConfig(config);
  }, fireImmediately: true);
  return notifier;
});
