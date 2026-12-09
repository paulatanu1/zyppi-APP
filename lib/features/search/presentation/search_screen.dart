import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/core/widgets/z_chrome.dart';
import 'package:zippy/features/search/application/search_provider.dart';
import 'package:zippy/core/data/search_suggestions_provider.dart';
import 'package:zippy/features/search/data/recent_searches.dart';
import 'package:zippy/features/search/widgets/product_list_row.dart';
import 'package:zippy/core/marketplace/application/marketplace_providers.dart';
import 'package:zippy/features/filter/presentation/filter_screen.dart';

/// docs/screens/light/08-search.png. Before typing: recent searches (this
/// device) and "Try searching" suggestions. Results sit on a white card,
/// out-of-stock last; no results offers "Request this product". Left out:
/// trending tiles and "See all N results" (every result is listed).
class SearchScreen extends ConsumerStatefulWidget {
  const SearchScreen({super.key});

  @override
  ConsumerState<SearchScreen> createState() => _SearchScreenState();
}

class _SearchScreenState extends ConsumerState<SearchScreen> {
  // Owned by the State so it survives rebuilds and is disposed; starts
  // from the provider's query so the box and the results always agree.
  late final searchController = TextEditingController(
    text: ref.read(searchProvider).query,
  );

  late final _recent = ref.read(recentSearchesProvider.notifier);

  /// Latest query that found something: saved as a recent search when the
  /// user leaves (or submits), so half-typed prefixes aren't remembered.
  String? _lastFound;

  @override
  void dispose() {
    final found = _lastFound;
    if (found != null) _recent.add(found);
    searchController.dispose();
    super.dispose();
  }

  void _useSuggestion(String query) {
    searchController
      ..text = query
      ..selection = TextSelection.collapsed(offset: query.length);
    ref.read(searchProvider.notifier).search(query);
    FocusScope.of(context).unfocus();
  }

  void _clear() {
    searchController.clear();
    ref.read(searchProvider.notifier).search('');
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final state = ref.watch(searchProvider);
    ref.listen(searchProvider, (_, next) {
      if (!next.loading && next.results.isNotEmpty) {
        _lastFound = next.query.trim();
      }
    });
    final notifier = ref.read(searchProvider.notifier);
    // A product with no variant can't be shown or added; dropping it here
    // (not in the list builder) keeps the dividers even.
    final sellable = state.results.where((p) => p.variants.isNotEmpty);
    // Out-of-stock last, keeping the search order otherwise.
    final inStock = inStockIn(ref.watch(shoppingAreaIdProvider));
    final results = [
      ...sellable.where(inStock),
      ...sellable.where((p) => !inStock(p)),
    ];

    final Widget body;
    if (state.error != null) {
      body = Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text('somethingWentWrong'.tr(), style: t.bodyMedium),
            const SizedBox(height: ZSpace.x3),
            FilledButton(onPressed: notifier.retry, child: Text('retry'.tr())),
          ],
        ),
      );
    } else if (state.loading && results.isEmpty) {
      body = ListView(
        padding: const EdgeInsets.all(ZSpace.screen),
        children: [
          for (var i = 0; i < 5; i++) ...[
            const Row(
              children: [
                ZSkeleton(
                  width: ZSize.input,
                  height: ZSize.input,
                  radius: ZRadius.tile,
                ),
                SizedBox(width: ZSpace.x3),
                Expanded(child: ZSkeleton(height: 16)),
                SizedBox(width: ZSpace.x6),
                ZSkeleton(
                  width: 70,
                  height: ZSize.addButton,
                  radius: ZRadius.control,
                ),
              ],
            ),
            const SizedBox(height: ZSpace.x6),
          ],
        ],
      );
    } else if (state.query.trim().isEmpty) {
      body = _IdleSuggestions(onPick: _useSuggestion);
    } else if (results.isEmpty) {
      body = _NoResults(query: state.query.trim(), onPick: _useSuggestion);
    } else {
      // Results sit on one white card (redesign, 2026-12).
      body = CustomScrollView(
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        slivers: [
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(
              ZSpace.screen,
              ZSpace.x4,
              ZSpace.screen,
              ZSpace.x2,
            ),
            sliver: SliverToBoxAdapter(
              child: Text(
                '${'resultsFor'.tr(args: [state.query.trim()])} · ${results.length}'
                    .toUpperCase(),
                style: t.labelSmall!.copyWith(
                  color: z.ink2,
                  fontWeight: FontWeight.w800,
                  letterSpacing: 1.1,
                ),
              ),
            ),
          ),
          SliverPadding(
            padding: const EdgeInsets.fromLTRB(
              ZSpace.screen,
              0,
              ZSpace.screen,
              ZSpace.x6,
            ),
            sliver: DecoratedSliver(
              decoration: z.card(),
              sliver: SliverPadding(
                padding: const EdgeInsets.symmetric(horizontal: ZSpace.x3),
                sliver: SliverList.separated(
                  itemCount: results.length,
                  separatorBuilder: (context, index) =>
                      Divider(height: 1, color: z.line),
                  itemBuilder: (context, index) => ProductListRow(
                    product: results[index],
                    query: state.query,
                  ),
                ),
              ),
            ),
          ),
        ],
      );
    }

    return Scaffold(
      backgroundColor: z.bg,
      body: SafeArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Container(
              padding: const EdgeInsets.fromLTRB(
                ZSpace.x1,
                ZSpace.x2,
                ZSpace.screen,
                ZSpace.x3,
              ),
              decoration: BoxDecoration(
                // On the page, like the app bar (no divider).
                color: z.bg,
              ),
              child: Row(
                children: [
                  IconButton(
                    onPressed: () => context.pop(),
                    icon: const Icon(
                      Icons.arrow_back_ios_new_rounded,
                      size: 20,
                    ),
                    tooltip: 'back'.tr(),
                  ),
                  Expanded(
                    // Purple outline with a soft lilac ring (redesign).
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        borderRadius: ZRadius.all(ZRadius.input),
                        boxShadow: [
                          BoxShadow(color: z.brandSoft, spreadRadius: 4),
                        ],
                      ),
                      child: ValueListenableBuilder(
                        valueListenable: searchController,
                        builder: (context, value, _) => TextField(
                          controller: searchController,
                          autofocus: value.text.isEmpty,
                          onChanged: notifier.search,
                          onSubmitted: _recent.add,
                          textInputAction: TextInputAction.search,
                          decoration: InputDecoration(
                            hintText: 'searchStoreHint'.tr(),
                            isDense: true,
                            filled: true,
                            fillColor: z.surface,
                            enabledBorder: _ring(z),
                            focusedBorder: _ring(z),
                            prefixIcon: Icon(
                              Icons.search_rounded,
                              color: z.ink3,
                            ),
                            suffixIcon: value.text.isEmpty
                                ? null
                                : IconButton(
                                    onPressed: _clear,
                                    tooltip: 'clearSearch'.tr(),
                                    icon: Icon(
                                      Icons.cancel_outlined,
                                      color: z.ink3,
                                    ),
                                  ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Expanded(child: body),
          ],
        ),
      ),
    );
  }
}

OutlineInputBorder _ring(ZColors z) => OutlineInputBorder(
  borderRadius: ZRadius.all(ZRadius.input),
  borderSide: BorderSide(color: z.brand, width: 2),
);

/// Nothing matched: say so, suggest other words, and let the customer ask
/// the store to stock it (opens support chat with the request typed in).
class _NoResults extends ConsumerWidget {
  const _NoResults({required this.query, required this.onPick});

  final String query;
  final ValueChanged<String> onPick;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final suggestions = ref.watch(searchSuggestionsProvider).value ?? const [];
    return ListView(
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      padding: const EdgeInsets.all(ZSpace.x6),
      children: [
        Center(
          child: ZEntrance(
            child: Container(
              width: 64,
              height: 64,
              decoration: BoxDecoration(
                color: z.brandSoft,
                shape: BoxShape.circle,
              ),
              child: Icon(Icons.search_rounded, size: 28, color: z.brandText),
            ),
          ),
        ),
        const SizedBox(height: ZSpace.x3),
        Semantics(
          header: true,
          liveRegion: true,
          child: Text(
            'noResultsFor'.tr(args: [query]),
            textAlign: TextAlign.center,
            style: t.titleMedium,
          ),
        ),
        const SizedBox(height: ZSpace.x2),
        Text(
          'noResultsHint'.tr(),
          textAlign: TextAlign.center,
          style: t.bodyMedium!.copyWith(color: z.ink2),
        ),
        const SizedBox(height: ZSpace.x4),
        Center(
          child: OutlinedButton.icon(
            style: OutlinedButton.styleFrom(
              minimumSize: const Size(0, ZSize.touch),
            ),
            onPressed: () => context.push(
              Uri(
                path: '/supportChat',
                queryParameters: {
                  'draft': 'requestProductDraft'.tr(args: [query]),
                },
              ).toString(),
            ),
            icon: const Icon(Icons.add_shopping_cart_rounded),
            label: Text('requestThisProduct'.tr()),
          ),
        ),
        if (suggestions.isNotEmpty) ...[
          const SizedBox(height: ZSpace.x6),
          Text(
            'trySearching'.tr().toUpperCase(),
            style: t.labelSmall!.copyWith(color: z.ink3, letterSpacing: 1.1),
          ),
          const SizedBox(height: ZSpace.x2),
          Wrap(
            spacing: ZSpace.x2,
            runSpacing: ZSpace.x2,
            children: [
              for (final s in suggestions)
                ZChip(
                  label: s,
                  icon: Icons.trending_up_rounded,
                  onTap: () => onPick(s),
                ),
            ],
          ),
        ],
      ],
    );
  }
}

class _Message extends StatelessWidget {
  const _Message({required this.icon, required this.text});

  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(ZSpace.x6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 48, color: z.ink3),
            const SizedBox(height: ZSpace.x3),
            Text(
              text,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodyMedium!
                  .copyWith(color: z.ink2),
            ),
          ],
        ),
      ),
    );
  }
}

/// Shown before typing: recent searches (with Clear) and "Try searching"
/// chips; the plain hint when there are neither.
class _IdleSuggestions extends ConsumerWidget {
  const _IdleSuggestions({required this.onPick});

  final ValueChanged<String> onPick;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final recent = ref.watch(recentSearchesProvider);
    final suggestions = ref.watch(searchSuggestionsProvider).value ?? const [];

    if (recent.isEmpty && suggestions.isEmpty) {
      return _Message(icon: Icons.search_rounded, text: 'searchIdleHint'.tr());
    }

    Widget heading(String text, {Widget? trailing}) => Padding(
      padding: const EdgeInsets.only(bottom: ZSpace.x2),
      child: Row(
        children: [
          Expanded(
            child: Text(
              text.toUpperCase(),
              style: t.labelSmall!.copyWith(color: z.ink3, letterSpacing: 1.1),
            ),
          ),
          ?trailing,
        ],
      ),
    );

    Widget chips(List<String> items, IconData icon) => Wrap(
      spacing: ZSpace.x2,
      runSpacing: ZSpace.x2,
      children: [
        for (final (i, item) in items.indexed)
          ZEntrance(
            index: i,
            child: ZChip(label: item, icon: icon, onTap: () => onPick(item)),
          ),
      ],
    );

    return ListView(
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      padding: const EdgeInsets.all(ZSpace.screen),
      children: [
        if (recent.isNotEmpty) ...[
          heading(
            'recentSearches'.tr(),
            trailing: TextButton(
              onPressed: ref.read(recentSearchesProvider.notifier).clear,
              child: Text('clearRecentSearches'.tr()),
            ),
          ),
          chips(recent, Icons.history_rounded),
          const SizedBox(height: ZSpace.x6),
        ],
        if (suggestions.isNotEmpty) ...[
          heading('trySearching'.tr()),
          chips(suggestions, Icons.trending_up_rounded),
        ],
      ],
    );
  }
}
