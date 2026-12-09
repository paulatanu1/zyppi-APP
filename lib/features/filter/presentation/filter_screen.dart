import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/core/common_widgets/price_tag.dart';
import 'package:zippy/core/domain/product.dart';
import 'package:zippy/core/domain/product_filter.dart';
import 'package:zippy/core/marketplace/application/marketplace_providers.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_chrome.dart';
import 'package:zippy/features/category_details/application/category_details_provider.dart';
import 'package:zippy/features/category_details/application/category_details_state.dart';
import 'package:zippy/features/filter/widgets/filter_header.dart';

/// Display name of a sort order (filter sheet and the category sort sheet).
String productSortLabel(ProductSort sort) => switch (sort) {
  ProductSort.relevance => 'sortRelevance'.tr(),
  ProductSort.priceLowToHigh => 'sortPriceLowHigh'.tr(),
  ProductSort.priceHighToLow => 'sortPriceHighLow'.tr(),
  ProductSort.discount => 'sortDiscount'.tr(),
};

/// The stock check the product cards use: the shopping area's best offer
/// has units (unknown counts as in stock).
bool Function(Product) inStockIn(String? areaId) =>
    (p) => p.variants.isEmpty || cardPrice(p, p.variants.first, areaId).inStock;

/// "Sort & filter" as a sheet over the category listing (redesign,
/// 2026-12). Nothing changes until "Show N items".
Future<void> showFilterSheet(BuildContext context, String categoryId) =>
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      backgroundColor: context.z.surface,
      constraints: BoxConstraints(
        maxHeight: MediaQuery.sizeOf(context).height * .88,
      ),
      builder: (context) => FilterPanel(categoryId: categoryId),
    );

/// The `/filterScreen` route: the same panel as a full page.
class FilterScreen extends StatelessWidget {
  final String categoryId;

  const FilterScreen({super.key, required this.categoryId});

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: context.z.surface,
    body: SafeArea(child: FilterPanel(categoryId: categoryId)),
  );
}

/// Sort and narrow one category's listing. Opens with the filter that's
/// currently applied; "Show N items" writes it back to
/// [productFilterProvider], which the category screen applies. (No brand
/// or type facet: the catalog has neither field.)
class FilterPanel extends ConsumerStatefulWidget {
  const FilterPanel({super.key, required this.categoryId});

  final String categoryId;

  @override
  ConsumerState<FilterPanel> createState() => _FilterPanelState();
}

class _FilterPanelState extends ConsumerState<FilterPanel> {
  late ProductFilter _draft = ref.read(
    productFilterProvider(widget.categoryId),
  );

  void _apply() {
    ref.read(productFilterProvider(widget.categoryId).notifier).state = _draft;
    Navigator.of(context).pop();
  }

  void _set(ProductFilter next) => setState(() => _draft = next);

  static String _bandLabel(PriceBand band) => switch (band) {
    PriceBand(:final minPaise, maxPaise: final max?) when minPaise == null =>
      'priceUnder'.tr(args: [PriceTag.format(max)]),
    PriceBand(minPaise: final min?, :final maxPaise) when maxPaise == null =>
      'priceOver'.tr(args: [PriceTag.format(min)]),
    PriceBand(minPaise: final min?, maxPaise: final max?) =>
      '${PriceTag.format(min)} – ${PriceTag.format(max)}',
    _ => '',
  };

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final listing = ref.watch(categoryDetailsProvider(widget.categoryId));
    final inStock = inStockIn(ref.watch(shoppingAreaIdProvider));
    final count = _draft
        .apply(listing.visibleProducts, inStock: inStock)
        .length;

    Widget section(String title, List<Widget> chips) => Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Semantics(
          header: true,
          child: Text(
            title.toUpperCase(),
            style: t.labelSmall!.copyWith(
              color: z.ink2,
              fontWeight: FontWeight.w800,
              letterSpacing: 1.1,
            ),
          ),
        ),
        const SizedBox(height: ZSpace.x2),
        Wrap(spacing: ZSpace.x2, runSpacing: ZSpace.x2, children: chips),
      ],
    );

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(ZSpace.screen, 0, ZSpace.x2, 0),
          child: FilterHeader(onCrossIconClicked: Navigator.of(context).pop),
        ),
        Divider(height: 1, color: z.line),
        Flexible(
          child: ListView(
            shrinkWrap: true,
            padding: const EdgeInsets.all(ZSpace.screen),
            children: [
              section('sortBy'.tr(), [
                for (final sort in ProductSort.values)
                  Semantics(
                    inMutuallyExclusiveGroup: true,
                    child: ZChip(
                      label: productSortLabel(sort),
                      selected: _draft.sort == sort,
                      onTap: () => _set(_draft.copyWith(sort: sort)),
                    ),
                  ),
              ]),
              const SizedBox(height: ZSpace.x5),
              section('price'.tr(), [
                for (final band in PriceBand.values)
                  ZChip(
                    label: _bandLabel(band),
                    selected: _draft.priceBands.contains(band),
                    onTap: () {
                      final bands = {..._draft.priceBands};
                      bands.contains(band)
                          ? bands.remove(band)
                          : bands.add(band);
                      _set(_draft.copyWith(priceBands: bands));
                    },
                  ),
              ]),
              const SizedBox(height: ZSpace.x5),
              Container(
                decoration: z.card(),
                clipBehavior: Clip.antiAlias,
                // Own Material so the switch rows' ink shows on the card.
                child: Material(
                  type: MaterialType.transparency,
                  child: Column(
                    children: [
                      SwitchListTile(
                        title: Text('onlyDiscounted'.tr(), style: t.labelLarge),
                        value: _draft.onlyDiscounted,
                        onChanged: (on) =>
                            _set(_draft.copyWith(onlyDiscounted: on)),
                      ),
                      Divider(height: 1, color: z.line),
                      SwitchListTile(
                        title: Text('inStockOnly'.tr(), style: t.labelLarge),
                        subtitle: Text(
                          'inStockOnlyHint'.tr(),
                          style: t.bodySmall!.copyWith(color: z.ink2),
                        ),
                        value: _draft.inStockOnly,
                        onChanged: (on) =>
                            _set(_draft.copyWith(inStockOnly: on)),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
        Container(
          padding: EdgeInsets.fromLTRB(
            ZSpace.screen,
            ZSpace.x3,
            ZSpace.screen,
            ZSpace.x3 + MediaQuery.paddingOf(context).bottom,
          ),
          decoration: BoxDecoration(
            color: z.surface,
            border: Border(top: BorderSide(color: z.line)),
          ),
          child: Row(
            children: [
              Expanded(
                flex: 2,
                child: OutlinedButton(
                  style: OutlinedButton.styleFrom(
                    minimumSize: const Size(0, ZSize.button),
                  ),
                  onPressed: _draft.isActive
                      ? () => _set(ProductFilter.none)
                      : null,
                  child: Text('clearAll'.tr()),
                ),
              ),
              const SizedBox(width: ZSpace.x3),
              Expanded(
                flex: 3,
                child: FilledButton(
                  style: FilledButton.styleFrom(
                    minimumSize: const Size(0, ZSize.button),
                  ),
                  onPressed: _apply,
                  child: Text(
                    listing.loading
                        ? 'applyFilter'.tr()
                        : 'showNItems'.plural(count),
                  ),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
