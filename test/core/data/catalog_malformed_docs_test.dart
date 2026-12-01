import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:flutter/painting.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:zippy/core/data/firebase_catalog_repository_impl.dart';
import 'package:zippy/core/theme/zyppi_colors.dart';

void main() {
  late FakeFirebaseFirestore db;

  setUp(() async {
    db = FakeFirebaseFirestore();
    // As written by the catalog import: no tile colours.
    await db.collection('categories').doc('dairy').set({
      'name': 'Dairy',
      'sortOrder': 1,
      'imageUrl': null,
      'colorHex': null,
      'borderColorHex': null,
      'parentId': null,
    });
    await db.collection('categories').doc('fruits').set({
      'name': 'Fruits',
      'sortOrder': 0,
      'colorHex': 'FFF2E6D9',
      'borderColorHex': 'FFE0D0C0',
    });
    // No name: unparseable.
    await db.collection('categories').doc('broken').set({'sortOrder': 2});

    await db.collection('products').doc('milk').set({
      'name': 'Milk',
      'categoryId': 'dairy',
      'isActive': true,
      'variants': [
        {'id': 'v1', 'label': '1 L', 'pricePaise': 6000, 'mrpPaise': 6000},
      ],
    });
    // Variant without a price.
    await db.collection('products').doc('bad').set({
      'name': 'Bad',
      'categoryId': 'dairy',
      'isActive': true,
      'variants': [
        {'id': 'v1', 'label': '1 L'},
      ],
    });
  });

  test(
    'categories with null colours load; unparseable ones are skipped',
    () async {
      final categories = await FirebaseCatalogRepository(db).fetchCategories();
      expect(categories.map((c) => c.id), ['fruits', 'dairy']);
      expect(categories.last.colorHex, isNull);
    },
  );

  test('one malformed product does not fail the list', () async {
    final repo = FirebaseCatalogRepository(db);
    expect((await repo.fetchProducts()).map((p) => p.id), ['milk']);
    expect((await repo.fetchProductsByIds(['milk', 'bad'])).map((p) => p.id), [
      'milk',
    ]);
  });

  test('fromHex falls back on null or malformed values', () {
    const fallback = Color(0xFF000001);
    expect(ZColors.fromHex(null, fallback: fallback), fallback);
    expect(ZColors.fromHex('nope', fallback: fallback), fallback);
    expect(ZColors.fromHex('FFF2E6D9'), const Color(0xFFF2E6D9));
  });
}
