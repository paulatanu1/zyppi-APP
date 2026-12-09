import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/core/data/catalog_repository_impl.dart';
import 'package:zippy/core/domain/category.dart';
import 'package:zippy/core/domain/product.dart';
import 'package:zippy/core/marketplace/application/marketplace_providers.dart';

/// Home's "Deals for you" and "Price store" are worked out in the app from
/// the (cached) catalog: no new data or backend. Both hide when empty.

/// Price caps shown by the Price store, in paise (under ₹99 / ₹149 / ₹199).
const priceStoreCaps = [9900, 14900, 19900];

/// Most deals shown per tab.
const dealsPerTab = 12;

/// A product as its card would show it where the customer shops.
typedef PricedProduct = ({Product product, int price, int? mrp, bool inStock});

List<PricedProduct> priceAll(List<Product> products, String? areaId) => [
  for (final p in products)
    if (p.variants.isNotEmpty)
      () {
        final o = cardPrice(p, p.variants.first, areaId);
        return (product: p, price: o.price, mrp: o.mrp, inStock: o.inStock);
      }(),
];

int _offPercent(PricedProduct p) => p.mrp != null && p.mrp! > p.price
    ? ((p.mrp! - p.price) * 100 / p.mrp!).round()
    : 0;

/// In-stock discounted products, biggest % OFF first, grouped as
/// "all" + one list per category that has any. Category ids keep the
/// catalog's order.
({List<Product> all, List<(Category, List<Product>)> byCategory}) groupDeals(
  List<PricedProduct> priced,
  List<Category> categories,
) {
  final deals = priced.where((p) => p.inStock && _offPercent(p) > 0).toList()
    ..sort((a, b) => _offPercent(b).compareTo(_offPercent(a)));
  final byCategory = <(Category, List<Product>)>[];
  for (final c in categories.where((c) => c.parentId == null)) {
    final list = [
      for (final d in deals)
        if (d.product.categoryId == c.id) d.product,
    ];
    if (list.isNotEmpty) {
      byCategory.add((c, list.take(dealsPerTab).toList()));
    }
  }
  return (
    all: [for (final d in deals.take(dealsPerTab)) d.product],
    byCategory: byCategory,
  );
}

/// In-stock products at or under [capPaise], cheapest first.
List<Product> underPrice(List<PricedProduct> priced, int capPaise) {
  final list = priced.where((p) => p.inStock && p.price <= capPaise).toList()
    ..sort((a, b) => a.price.compareTo(b.price));
  return [for (final p in list) p.product];
}

final _pricedCatalogProvider = FutureProvider.autoDispose<List<PricedProduct>>((
  ref,
) async {
  final products = await ref.watch(catalogRepositoryProvider).fetchProducts();
  return priceAll(products, ref.watch(shoppingAreaIdProvider));
});

/// "Deals for you" tabs. Empty lists hide the section.
final homeDealsProvider = FutureProvider.autoDispose((ref) async {
  final priced = await ref.watch(_pricedCatalogProvider.future);
  final categories = await ref
      .watch(catalogRepositoryProvider)
      .fetchCategories();
  return groupDeals(priced, categories);
});

/// How many products each Price store tile holds.
final priceStoreCountsProvider = FutureProvider.autoDispose<List<int>>((
  ref,
) async {
  final priced = await ref.watch(_pricedCatalogProvider.future);
  return [for (final cap in priceStoreCaps) underPrice(priced, cap).length];
});

/// The products behind one Price store tile.
final priceStoreProductsProvider = FutureProvider.autoDispose
    .family<List<Product>, int>((ref, capPaise) async {
      final priced = await ref.watch(_pricedCatalogProvider.future);
      return underPrice(priced, capPaise);
    });
