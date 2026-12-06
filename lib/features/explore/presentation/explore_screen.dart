import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/core/common_widgets/catalog_image.dart';
import 'package:zippy/core/common_widgets/primary_button.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_chrome.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/explore/application/explore_provider.dart';

/// Every category, as tiles matching Home's "Shop by category" grid.
class ExploreScreen extends ConsumerWidget {
  const ExploreScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final exploreState = ref.watch(exploreNotifier);
    final counts =
        ref.watch(categoryProductCountsProvider).value ?? const <String, int>{};
    final t = Theme.of(context).textTheme;
    // Tiles fade in once per visit to this screen, not on every scroll.
    final screenId = identityHashCode(context);

    final Widget body;
    if (exploreState.error != null) {
      body = Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text('somethingWentWrong'.tr(), style: t.bodyMedium),
            const SizedBox(height: ZSpace.x3),
            SizedBox(
              width: 160,
              child: PrimaryButton(
                buttonTitle: 'retry'.tr(),
                action: () => ref.read(exploreNotifier.notifier).retry(),
              ),
            ),
          ],
        ),
      );
    } else if (!exploreState.loading && exploreState.categories.isEmpty) {
      body = Center(
        child: Text(
          'noCategories'.tr(),
          textAlign: TextAlign.center,
          style: t.bodyMedium,
        ),
      );
    } else {
      body = GridView.builder(
        physics: const BouncingScrollPhysics(),
        padding: const EdgeInsets.only(bottom: ZSpace.x4),
        gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: 4,
          crossAxisSpacing: ZSpace.x3,
          mainAxisSpacing: ZSpace.x4,
          mainAxisExtent: ZCategoryTile.height(context),
        ),
        itemCount: exploreState.loading ? 8 : exploreState.categories.length,
        itemBuilder: (context, index) {
          if (exploreState.loading) {
            return const Column(
              children: [
                ZSkeleton(height: ZSize.categoryTile, radius: ZRadius.tile),
                SizedBox(height: ZSpace.x2),
                ZSkeleton(height: 12),
              ],
            );
          }
          final category = exploreState.categories[index];
          final count = counts[category.id];
          return ZEntrance(
            index: index,
            once: (screenId, category.id),
            child: _WithCount(
              count: count,
              child: ZCategoryTile(
                label: category.name,
                image: CatalogImage(image: category.image, fit: BoxFit.contain),
                color: ZColors.fromHex(category.colorHex),
                onTap: () => context.push(
                  '/categoryDetailsScreen?categoryId=${category.id}',
                ),
              ),
            ),
          );
        },
      );
    }

    return Scaffold(
      backgroundColor: context.z.themeBg,
      body: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ZHero(
            title: 'findProducts'.tr(),
            subtitle: 'exploreSubtitle'.tr(),
            art: const ZHeroArt(icon: Icons.grid_view_rounded),
            bottomPadding: 50,
          ),
          // The search bar rides over the hero's rounded edge.
          Transform.translate(
            offset: const Offset(0, -26),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: ZSpace.screen),
              child: DecoratedBox(
                decoration: BoxDecoration(
                  borderRadius: ZRadius.all(ZRadius.input),
                  boxShadow: context.z.cardShadow,
                ),
                // Opens the real search screen; nothing is typed here.
                child: ZSearchBar(
                  hint: 'searchStore'.tr(),
                  onTap: () => context.push('/searchScreen'),
                ),
              ),
            ),
          ),
          Expanded(
            child: Transform.translate(
              offset: const Offset(0, -12),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: ZSpace.screen),
                child: MediaQuery.removePadding(
                  context: context,
                  removeTop: true,
                  child: body,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// A small "148" pill on the tile's top-right corner (hidden when unknown).
class _WithCount extends StatelessWidget {
  const _WithCount({required this.count, required this.child});

  final int? count;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    if (count == null || count == 0) return child;
    final z = context.z;
    return Stack(
      clipBehavior: Clip.none,
      children: [
        child,
        Positioned(
          top: -4,
          right: 0,
          child: Semantics(
            label: 'itemCount'.plural(count!),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: z.surface,
                borderRadius: ZRadius.all(999),
                boxShadow: z.softShadow,
              ),
              child: Text(
                '$count',
                style: Theme.of(context).textTheme.labelSmall!
                    .copyWith(color: z.brandText, fontWeight: FontWeight.w800),
              ),
            ),
          ),
        ),
      ],
    );
  }
}
