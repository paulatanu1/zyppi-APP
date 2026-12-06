import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/core/cart/presentation/catalog_product_card.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_commerce.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/core/widgets/z_product_card.dart';
import 'package:zippy/features/home_screen/application/deals_provider.dart';

/// Home → Price store tile: everything in stock at or under [maxPaise],
/// cheapest first.
class PriceStoreScreen extends ConsumerWidget {
  const PriceStoreScreen({super.key, required this.maxPaise});

  final int maxPaise;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final async = ref.watch(priceStoreProductsProvider(maxPaise));
    final z = context.z;
    final t = Theme.of(context).textTheme;

    Widget grid(int count, IndexedWidgetBuilder item) => GridView.builder(
      padding: const EdgeInsets.fromLTRB(
        ZSpace.screen,
        ZSpace.screen,
        ZSpace.screen,
        ZSpace.x8,
      ),
      gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 2,
        crossAxisSpacing: ZSpace.x3,
        mainAxisSpacing: ZSpace.x3,
        mainAxisExtent: ZProductCard.height(context),
      ),
      itemCount: count,
      itemBuilder: item,
    );

    return ZHeroScaffold(
      overline: 'priceStore'.tr(),
      title: 'underPrice'.tr(args: [rupees(maxPaise)]),
      subtitle: async.value == null
          ? null
          : 'itemCount'.plural(async.value!.length),
      icon: Icons.sell_outlined,
      body: async.when(
        loading: () =>
            grid(4, (context, index) => const ZProductCardSkeleton()),
        error: (error, stackTrace) => Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text('somethingWentWrong'.tr(), style: t.bodyMedium),
              TextButton(
                onPressed: () =>
                    ref.invalidate(priceStoreProductsProvider(maxPaise)),
                child: Text('retry'.tr()),
              ),
            ],
          ),
        ),
        data: (products) => products.isEmpty
            ? Center(
                child: Text(
                  'noProductsAtPrice'.tr(),
                  style: t.bodyMedium!.copyWith(color: z.ink2),
                ),
              )
            : grid(
                products.length,
                (context, index) => ZEntrance(
                  index: index,
                  once: (identityHashCode(context), index),
                  child: CatalogProductCard(product: products[index]),
                ),
              ),
      ),
    );
  }
}
