/// Customer extras backed by functions/src/customer (purple redesign):
/// the store card, "delivered today", stock alerts, order ratings, coupon
/// suggestions, "notify me when you open", "often bought together", data
/// export, invoices and shared tracking links.
library;

/// What customers may see about the store serving their area.
class PublicStore {
  const PublicStore({
    required this.id,
    required this.name,
    this.openTime,
    this.closeTime,
    this.lat,
    this.lng,
    this.ratingAvg,
    this.ratingCount = 0,
    this.lastRestockAt,
  });

  final String id, name;

  /// "08:00" / "23:00" India time; both null = open all day.
  final String? openTime, closeTime;
  final double? lat, lng;
  final double? ratingAvg;
  final int ratingCount;
  final DateTime? lastRestockAt;
}

/// A coupon the cart can suggest, with what it saves right now.
class CouponSuggestion {
  const CouponSuggestion({
    required this.code,
    required this.description,
    required this.minOrderPaise,
    required this.savesPaise,
  });

  final String code, description;
  final int minOrderPaise, savesPaise;
}

abstract class ExtrasRepository {
  /// The first active store of [areaId] (null when none is public).
  Stream<PublicStore?> watchStore(String areaId);

  /// Orders delivered in [areaId] on [day] (yyyy-mm-dd, India time).
  Stream<int> watchDeliveredToday(String areaId, String day);

  /// Product ids most often bought with [productId], best first.
  Future<List<String>> boughtWith(String productId);

  /// Whether the signed-in customer asked to hear when this is back.
  Stream<bool> watchStockAlert(
    String productId,
    String variantId,
    String areaId,
  );
  Future<void> setStockAlert(
    String productId,
    String variantId,
    String areaId, {
    required bool on,
  });

  Future<void> rateOrder(String orderId, int stars, {String? comment});

  Future<List<CouponSuggestion>> suggestCoupons({
    String? serviceAreaId,
    required int itemTotalPaise,
  });

  Future<void> joinAreaWaitlist({
    required double lat,
    required double lng,
    String? label,
  });

  /// Download links (opened in the browser / PDF viewer).
  Future<String> exportMyData();
  Future<String> invoiceUrl(String orderId);
  Future<String> trackingLink(String orderId);
}
