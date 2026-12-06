import 'package:flutter_test/flutter_test.dart';
import 'package:zippy/core/domain/category.dart';
import 'package:zippy/core/domain/product.dart';
import 'package:zippy/core/domain/product_variant.dart';
import 'package:zippy/features/home_screen/application/deals_provider.dart';

Product _p(String id, String cat, int price, [int? mrp]) => Product(
  id: id,
  name: id,
  categoryId: cat,
  variants: [
    ProductVariant(
      id: '$id-v',
      label: '1 kg',
      pricePaise: price,
      mrpPaise: mrp,
    ),
  ],
);

void main() {
  final categories = [
    Category(id: 'veg', name: 'Veg'),
    Category(id: 'dairy', name: 'Dairy'),
    Category(id: 'sub', name: 'Leafy', parentId: 'veg'),
  ];
  final products = [
    _p('apple', 'veg', 9000, 10000), // 10% off
    _p('milk', 'dairy', 5000, 10000), // 50% off
    _p('rice', 'dairy', 20000), // no deal
    Product(id: 'none', name: 'none', categoryId: 'veg', variants: const []),
  ];
  final priced = priceAll(products, null);

  test('deals: discounted only, biggest % OFF first, grouped by category', () {
    final d = groupDeals(priced, categories);
    expect(d.all.map((p) => p.id), ['milk', 'apple']);
    expect(d.byCategory.map((e) => e.$1.id), ['veg', 'dairy']);
    expect(d.byCategory.last.$2.map((p) => p.id), ['milk']);
  });

  test('price store: at or under the cap, cheapest first', () {
    expect(underPrice(priced, 9000).map((p) => p.id), ['milk', 'apple']);
    expect(underPrice(priced, 4999), isEmpty);
    expect(underPrice(priced, 19900).length, 2);
  });

  test('products without variants are skipped', () {
    expect(priced.map((p) => p.product.id), isNot(contains('none')));
  });
}
