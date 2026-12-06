import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:zippy/core/extras/domain/extras_repository.dart';

class FirebaseExtrasRepository implements ExtrasRepository {
  FirebaseExtrasRepository(this.auth, this.db, this.functions);

  final FirebaseAuth auth;
  final FirebaseFirestore db;
  final FirebaseFunctions functions;

  String get _uid => auth.currentUser?.uid ?? '';

  static PublicStore storeFrom(String id, Map<String, dynamic> d) {
    final hours = d['hours'] as Map?;
    final rating = d['rating'] as Map?;
    return PublicStore(
      id: id,
      name: d['name'] as String? ?? '',
      openTime: hours?['open'] as String?,
      closeTime: hours?['close'] as String?,
      lat: (d['lat'] as num?)?.toDouble(),
      lng: (d['lng'] as num?)?.toDouble(),
      ratingAvg: (rating?['avg'] as num?)?.toDouble(),
      ratingCount: (rating?['count'] as num?)?.round() ?? 0,
      lastRestockAt: (d['lastRestockAt'] as Timestamp?)?.toDate(),
    );
  }

  @override
  Stream<PublicStore?> watchStore(String areaId) => db
      .collection('publicStores')
      .where('serviceAreaId', isEqualTo: areaId)
      .limit(1)
      .snapshots()
      .map(
        (s) => s.docs.isEmpty
            ? null
            : storeFrom(s.docs.first.id, s.docs.first.data()),
      );

  @override
  Stream<int> watchDeliveredToday(String areaId, String day) => db
      .collection('publicStats')
      .doc('${areaId}_$day')
      .snapshots()
      .map((s) => (s.data()?['delivered'] as num?)?.round() ?? 0);

  @override
  Future<List<String>> boughtWith(String productId) async {
    final s = await db.collection('productPairs').doc(productId).get();
    return [
      for (final id in (s.data()?['ids'] as List?) ?? const [])
        if (id is String) id,
    ];
  }

  String _alertId(String p, String v, String a) => '${_uid}_${p}_${v}_$a';

  @override
  Stream<bool> watchStockAlert(
    String productId,
    String variantId,
    String areaId,
  ) {
    if (_uid.isEmpty) return Stream.value(false);
    return db
        .collection('stockAlerts')
        .doc(_alertId(productId, variantId, areaId))
        .snapshots()
        // A missing doc reads as "not permitted" under the rules: false.
        .map((s) => s.exists)
        .handleError((_) => false);
  }

  @override
  Future<void> setStockAlert(
    String productId,
    String variantId,
    String areaId, {
    required bool on,
  }) async {
    final ref = db
        .collection('stockAlerts')
        .doc(_alertId(productId, variantId, areaId));
    if (on) {
      await ref.set({
        'uid': _uid,
        'productId': productId,
        'variantId': variantId,
        'areaId': areaId,
        'createdAt': FieldValue.serverTimestamp(),
      });
    } else {
      await ref.delete();
    }
  }

  @override
  Future<void> rateOrder(String orderId, int stars, {String? comment}) =>
      functions.httpsCallable('rateOrder').call({
        'orderId': orderId,
        'stars': stars,
        'comment': ?comment,
      });

  @override
  Future<List<CouponSuggestion>> suggestCoupons({
    String? serviceAreaId,
    required int itemTotalPaise,
  }) async {
    final r = await functions.httpsCallable('listCoupons').call({
      'serviceAreaId': ?serviceAreaId,
      'itemTotalPaise': itemTotalPaise,
    });
    return [
      for (final c in ((r.data as Map)['coupons'] as List?) ?? const [])
        if (c is Map)
          CouponSuggestion(
            code: c['code'] as String,
            description: c['description'] as String? ?? '',
            minOrderPaise: (c['minOrderPaise'] as num?)?.round() ?? 0,
            savesPaise: (c['savesPaise'] as num?)?.round() ?? 0,
          ),
    ];
  }

  @override
  Future<void> joinAreaWaitlist({
    required double lat,
    required double lng,
    String? label,
  }) => functions.httpsCallable('joinAreaWaitlist').call({
    'lat': lat,
    'lng': lng,
    'label': ?label,
  });

  Future<String> _url(String name, [Map<String, dynamic>? data]) async {
    final r = await functions.httpsCallable(name).call(data);
    return (r.data as Map)['url'] as String;
  }

  @override
  Future<String> exportMyData() => _url('exportMyData');

  @override
  Future<String> invoiceUrl(String orderId) =>
      _url('getInvoice', {'orderId': orderId});

  @override
  Future<String> trackingLink(String orderId) =>
      _url('createTrackingLink', {'orderId': orderId});
}
