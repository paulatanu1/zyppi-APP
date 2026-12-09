import 'dart:async';

import 'package:zippy/core/extras/domain/extras_repository.dart';

/// Offline (mock flavor): fixed sample data, alerts kept in memory, and
/// the server-only actions explain that they need the real backend.
class MockExtrasRepository implements ExtrasRepository {
  final _alerts = <String>{};
  final _changes = StreamController<void>.broadcast();

  @override
  Stream<PublicStore?> watchStore(String areaId) => Stream.value(
    PublicStore(
      id: 'store-1',
      name: 'Zyppi Purulia',
      openTime: '07:00',
      closeTime: '23:00',
      ratingAvg: 4.6,
      ratingCount: 128,
      lastRestockAt: DateTime.now().copyWith(hour: 7, minute: 0),
    ),
  );

  @override
  Stream<int> watchDeliveredToday(String areaId, String day) =>
      Stream.value(38);

  @override
  Future<List<String>> boughtWith(String productId) async => const [];

  @override
  Stream<bool> watchStockAlert(String p, String v, String a) async* {
    yield _alerts.contains('$p|$v|$a');
    await for (final _ in _changes.stream) {
      yield _alerts.contains('$p|$v|$a');
    }
  }

  @override
  Future<void> setStockAlert(
    String p,
    String v,
    String a, {
    required bool on,
  }) async {
    on ? _alerts.add('$p|$v|$a') : _alerts.remove('$p|$v|$a');
    _changes.add(null);
  }

  @override
  Future<void> rateOrder(String orderId, int stars, {String? comment}) async {}

  @override
  Future<List<CouponSuggestion>> suggestCoupons({
    String? serviceAreaId,
    required int itemTotalPaise,
  }) async => [
    CouponSuggestion(
      code: 'SAVE30',
      description: '₹30 off on orders above ₹299',
      minOrderPaise: 29900,
      savesPaise: itemTotalPaise >= 29900 ? 3000 : 0,
    ),
  ];

  @override
  Future<void> joinAreaWaitlist({
    required double lat,
    required double lng,
    String? label,
  }) async {}

  @override
  Future<String> exportMyData() =>
      Future.error(UnsupportedError('Needs the Firebase backend'));

  @override
  Future<String> invoiceUrl(String orderId) =>
      Future.error(UnsupportedError('Needs the Firebase backend'));

  @override
  Future<String> trackingLink(String orderId) =>
      Future.error(UnsupportedError('Needs the Firebase backend'));
}
