import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/core/config/env.dart';
import 'package:zippy/core/data/catalog_repository_impl.dart';
import 'package:zippy/core/domain/product.dart';
import 'package:zippy/core/extras/data/firebase_extras_repository.dart';
import 'package:zippy/core/extras/data/mock_extras_repository.dart';
import 'package:zippy/core/extras/domain/extras_repository.dart';
import 'package:zippy/core/firebase/firebase_setup.dart';

final extrasRepositoryProvider = Provider<ExtrasRepository>(
  (ref) => Env.isMockDataSource
      ? MockExtrasRepository()
      : FirebaseExtrasRepository(
          FirebaseAuth.instance,
          FirebaseFirestore.instance,
          zyppiFunctions(),
        ),
);

/// Today's date in India (yyyy-mm-dd), as functions/src/stats counts it.
String istDay(DateTime nowUtc) => nowUtc
    .toUtc()
    .add(const Duration(hours: 5, minutes: 30))
    .toIso8601String()
    .substring(0, 10);

/// Home's "Your store" card for an area; null hides it.
final areaStoreProvider = StreamProvider.autoDispose
    .family<PublicStore?, String>(
      (ref, areaId) => ref.watch(extrasRepositoryProvider).watchStore(areaId),
    );

/// "38 orders delivered near you today".
final deliveredTodayProvider = StreamProvider.autoDispose.family<int, String>(
  (ref, areaId) => ref
      .watch(extrasRepositoryProvider)
      .watchDeliveredToday(areaId, istDay(DateTime.now())),
);

/// "Often bought together" products for one product (hidden when none).
final boughtWithProvider = FutureProvider.autoDispose
    .family<List<Product>, String>((ref, productId) async {
      try {
        final ids = await ref
            .watch(extrasRepositoryProvider)
            .boughtWith(productId);
        if (ids.isEmpty) return const [];
        final products = await ref
            .read(catalogRepositoryProvider)
            .fetchProductsByIds(ids);
        final byId = {for (final p in products) p.id: p};
        return [
          for (final id in ids)
            if (byId[id] case final p? when p.variants.isNotEmpty) p,
        ];
      } catch (_) {
        return const [];
      }
    });

/// Whether "Notify me" is on for (product, variant, area).
final stockAlertProvider = StreamProvider.autoDispose
    .family<bool, (String, String, String)>(
      (ref, k) =>
          ref.watch(extrasRepositoryProvider).watchStockAlert(k.$1, k.$2, k.$3),
    );

/// Store open now, from "HH:MM" India-time hours (null hours = always).
bool storeOpenAt(PublicStore s, DateTime nowUtc) {
  final o = s.openTime, c = s.closeTime;
  if (o == null || c == null) return true;
  int mins(String hhmm) =>
      int.parse(hhmm.substring(0, 2)) * 60 + int.parse(hhmm.substring(3, 5));
  final ist = nowUtc.toUtc().add(const Duration(hours: 5, minutes: 30));
  final now = ist.hour * 60 + ist.minute;
  final open = mins(o), close = mins(c);
  return open < close
      ? now >= open && now < close
      : now >= open || now < close; // past midnight
}
