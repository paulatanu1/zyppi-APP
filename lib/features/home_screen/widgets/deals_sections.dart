import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/cart/presentation/catalog_product_card.dart';
import 'package:zippy/core/domain/product.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_chrome.dart';
import 'package:zippy/core/widgets/z_commerce.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/core/widgets/z_product_card.dart';
import 'package:zippy/features/home_screen/application/deals_provider.dart';

/// "Price store": three tiles (under ₹99 / ₹149 / ₹199) opening a list of
/// everything in stock at or under that price. Hidden while loading, on
/// error, or when the catalog has nothing that cheap.
class PriceStoreSection extends ConsumerWidget {
  const PriceStoreSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final counts = ref.watch(priceStoreCountsProvider).value;
    if (counts == null || counts.every((c) => c == 0)) {
      return const SizedBox.shrink();
    }
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final tints = [z.tileVeg, z.tileFruit, z.tileDrink];

    return ZEntrance(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          ZSpace.screen,
          0,
          ZSpace.screen,
          ZSpace.x4,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ZSectionHeader('priceStore'.tr()),
            Row(
              children: [
                for (var i = 0; i < priceStoreCaps.length; i++) ...[
                  if (i > 0) const SizedBox(width: ZSpace.x3),
                  Expanded(
                    child: Semantics(
                      button: true,
                      label: 'priceStoreTileSemantics'.tr(
                        args: [rupees(priceStoreCaps[i]), '${counts[i]}'],
                      ),
                      excludeSemantics: true,
                      child: ZPressable(
                        onTap: counts[i] == 0
                            ? null
                            : () => context.push(
                                '/priceStore?max=${priceStoreCaps[i]}',
                              ),
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: ZSpace.x3,
                            vertical: ZSpace.x3,
                          ),
                          decoration: BoxDecoration(
                            color: tints[i],
                            borderRadius: ZRadius.all(ZRadius.tile),
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                'under'.tr().toUpperCase(),
                                style: t.labelSmall!.copyWith(
                                  color: z.ink2,
                                  fontWeight: FontWeight.w800,
                                  letterSpacing: 1,
                                ),
                              ),
                              FittedBox(
                                fit: BoxFit.scaleDown,
                                alignment: Alignment.centerLeft,
                                child: Text(
                                  rupees(priceStoreCaps[i]),
                                  style: t.headlineSmall!.copyWith(
                                    color: z.brandText,
                                    fontWeight: FontWeight.w800,
                                  ),
                                ),
                              ),
                              const SizedBox(height: 2),
                              Text(
                                'itemCount'.plural(counts[i]),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: t.bodySmall!.copyWith(color: z.ink2),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// "Deals for you": category tabs over a row of discounted products,
/// biggest % OFF first. Hidden when nothing is on offer.
class DealsForYouSection extends ConsumerStatefulWidget {
  const DealsForYouSection({super.key});

  @override
  ConsumerState<DealsForYouSection> createState() => _DealsForYouSectionState();
}

class _DealsForYouSectionState extends ConsumerState<DealsForYouSection> {
  /// Null = "All".
  String? _categoryId;

  static const double _cardWidth = 150;

  @override
  Widget build(BuildContext context) {
    final deals = ref.watch(homeDealsProvider).value;
    if (deals == null || deals.all.isEmpty) return const SizedBox.shrink();

    final tab = deals.byCategory
        .where((e) => e.$1.id == _categoryId)
        .firstOrNull;
    final List<Product> shown = tab?.$2 ?? deals.all;

    return ZEntrance(
      child: Padding(
        padding: const EdgeInsets.only(bottom: ZSpace.x4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: ZSpace.screen),
              child: ZSectionHeader('dealsForYou'.tr()),
            ),
            if (deals.byCategory.length > 1) ...[
              SizedBox(
                height: ZSize.touch,
                child: ListView(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.symmetric(
                    horizontal: ZSpace.screen,
                  ),
                  children: [
                    ZChip(
                      label: 'ordersAll'.tr(),
                      selected: tab == null,
                      onTap: () => setState(() => _categoryId = null),
                    ),
                    for (final (c, _) in deals.byCategory) ...[
                      const SizedBox(width: ZSpace.x2),
                      ZChip(
                        label: c.name,
                        selected: c.id == tab?.$1.id,
                        onTap: () => setState(() => _categoryId = c.id),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: ZSpace.x3),
            ],
            SizedBox(
              height: ZProductCard.height(context),
              child: ListView.separated(
                key: ValueKey(tab?.$1.id),
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.symmetric(horizontal: ZSpace.screen),
                itemCount: shown.length,
                separatorBuilder: (context, index) =>
                    const SizedBox(width: ZSpace.x3),
                itemBuilder: (context, index) => CatalogProductCard(
                  product: shown[index],
                  width: _cardWidth,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
