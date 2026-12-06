import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_riverpod/legacy.dart';
import 'package:zippy/core/data/catalog_repository.dart';
import 'package:zippy/core/data/catalog_repository_impl.dart';
import 'package:zippy/core/domain/category.dart';
import 'package:zippy/features/explore/application/explore_state.dart';

class ExploreNotifier extends StateNotifier<ExploreState> {
  final CatalogRepository repository;

  ExploreNotifier(this.repository) : super(ExploreState.initial()) {
    _load();
  }

  Future<void> _load() async {
    state = state.copyWith(loading: true, error: null);

    try {
      final categories = await repository.fetchCategories();

      state = state.copyWith(categories: categories.topLevel, loading: false);
    } catch (error) {
      state = state.copyWith(loading: false, error: error.toString());
    }
  }

  Future<void> retry() => _load();
}

final exploreNotifier =
    StateNotifierProvider.autoDispose<ExploreNotifier, ExploreState>(
      (ref) => ExploreNotifier(ref.read(catalogRepositoryProvider)),
    );

/// Products per top-level category, for the count badge on each tile.
/// Empty (no badges) while loading or if the catalog can't be read.
final categoryProductCountsProvider =
    FutureProvider.autoDispose<Map<String, int>>((ref) async {
      try {
        final products = await ref
            .watch(catalogRepositoryProvider)
            .fetchProducts();
        final counts = <String, int>{};
        for (final p in products) {
          if (p.variants.isEmpty) continue;
          counts[p.categoryId] = (counts[p.categoryId] ?? 0) + 1;
        }
        return counts;
      } catch (_) {
        return const {};
      }
    });
