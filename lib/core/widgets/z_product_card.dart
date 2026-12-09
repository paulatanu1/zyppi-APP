import 'package:easy_localization/easy_localization.dart' hide TextDirection;
import 'package:flutter/material.dart';

import '../theme/zyppi_theme.dart';
import 'z_commerce.dart';
import 'z_motion.dart';

/// Product card from docs/screens/light/05-home.png and 06-category.png.
///
/// Layout (top → bottom): image tile 112 high with OFF badge top-left and
/// heart top-right, ETA chip, 2-line name (13.5/700), weight (12/600 ink3),
/// then price block left + ADD/stepper right.
///
/// Every card has the same height for a given text scale — use [height]
/// for grid `mainAxisExtent` / carousel height.
class ZProductCard extends StatelessWidget {
  const ZProductCard({
    super.key,
    required this.name,
    required this.weight,
    required this.image,
    required this.price,
    this.mrp,
    this.tileColor,
    this.quantity = 0,
    this.favourite = false,
    this.onTap,
    this.onAdd,
    this.onRemove,
    this.onFavourite,
    this.width,
    this.eta,
    this.heroTag,
    this.soldOut = false,
    this.canAdd = true,
    this.stacked = false,
  });

  /// Narrow cards (the category grid beside its rail): the price gets its
  /// own line and ADD / the stepper spans the card under it, so the two
  /// never crowd each other. Size grids with `height(context, stacked:)`.
  final bool stacked;

  /// Cards narrower than this should be [stacked].
  static const double stackBelowWidth = 160;

  /// No stock where the customer shops: the photo dims and "Out of stock"
  /// replaces ADD (a stepper still shows if some is already in the cart,
  /// so it can be taken out).
  final bool soldOut;

  /// False at a cart limit (see [ZAddStepper.canAdd]).
  final bool canAdd;

  final String name, weight;

  /// When set, the photo flies to the product screen's hero image (which
  /// uses the same tag) on tap. Must be unique on the screen.
  final Object? heroTag;

  /// ETA chip label; defaults to the store-wide `etaBadge`.
  final String? eta;

  /// Usually `CatalogImage(image: url, fit: BoxFit.contain)`.
  final Widget image;

  /// Null when the product can't be bought (no variant): the card then
  /// shows `productUnavailable` and no ADD button.
  final int? price;
  final int? mrp;
  final Color? tileColor;
  final int quantity;
  final bool favourite;
  final VoidCallback? onTap;

  /// Heart button; hidden when null.
  final VoidCallback? onFavourite;
  final VoidCallback? onAdd, onRemove;
  final double? width;

  int? get _offPercent => (price != null && mrp != null && mrp! > price!)
      ? (((mrp! - price!) * 100) / mrp!).round()
      : null;

  /// Measured line heights, keyed by style + text scale + sample. Every
  /// card (and every grid's item extent) asks for the same few, so they're
  /// laid out once instead of with fresh TextPainters on each build.
  static final _lineHeights = <(TextStyle, TextScaler, String), double>{};

  static double _lineHeight(
    TextStyle style,
    TextScaler scaler, {
    String sample = 'Ag',
  }) {
    // Theme or text-size changes add new keys; keep the map small.
    if (_lineHeights.length > 64) _lineHeights.clear();
    return _lineHeights.putIfAbsent((
      style,
      scaler,
      sample,
    ), () => _measure(style, scaler, sample));
  }

  static double _measure(TextStyle style, TextScaler scaler, String sample) {
    final painter = TextPainter(
      text: TextSpan(text: sample, style: style),
      textScaler: scaler,
      textDirection: TextDirection.ltr,
      maxLines: 1,
    )..layout();
    final h = painter.height;
    painter.dispose();
    return h;
  }

  /// Stacked: one price line (price and MRP side by side), a gap, then
  /// the full-width ADD button.
  static double _stackedPriceBlockHeight(BuildContext context) {
    final t = Theme.of(context).textTheme;
    final s = MediaQuery.textScalerOf(context);
    return _lineHeight(t.price, s, sample: '₹9') + 6 + ZSize.addButton;
  }

  /// Height of the price + ADD row: two text lines (price and struck MRP)
  /// or the ADD button, whichever is taller.
  static double _priceBlockHeight(BuildContext context) {
    final t = Theme.of(context).textTheme;
    final s = MediaQuery.textScalerOf(context);
    final text =
        _lineHeight(t.price, s, sample: '₹9') +
        _lineHeight(t.mrp, s, sample: '₹9');
    return text > ZSize.addButton ? text : ZSize.addButton;
  }

  /// The card's height at the current text scale.
  static double height(BuildContext context, {bool stacked = false}) {
    final t = Theme.of(context).textTheme;
    final s = MediaQuery.textScalerOf(context);
    final etaText = _lineHeight(ZEtaBadge.textStyle(context), s);
    final eta =
        (etaText > ZEtaBadge.iconSize ? etaText : ZEtaBadge.iconSize) +
        2 * ZEtaBadge.verticalPadding;
    // No border (Floating Cards): the card floats on a shadow.
    return 8 + // top padding
        ZSize.productTile +
        6 +
        eta +
        6 +
        s.scale(34) + // two-line name box
        2 +
        _lineHeight(t.bodySmall!, s) +
        6 +
        (stacked
            ? _stackedPriceBlockHeight(context)
            : _priceBlockHeight(context)) +
        10; // bottom padding
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    return ZPressable(
      onTap: onTap,
      scale: .98,
      child: Container(
        width: width,
        padding: const EdgeInsets.fromLTRB(8, 8, 8, 10),
        decoration: BoxDecoration(
          color: z.surface,
          borderRadius: ZRadius.all(ZRadius.card),
          boxShadow: z.cardShadow,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Stack(
              children: [
                ZImageTile(
                  image: Opacity(
                    opacity: soldOut ? .45 : 1,
                    child: heroTag == null
                        ? image
                        : Hero(tag: heroTag!, child: image),
                  ),
                  color: tileColor ?? z.surface2,
                ),
                if (_offPercent != null)
                  Positioned(left: 6, top: 6, child: ZOffBadge(_offPercent!)),
                if (onFavourite != null)
                  // 44 pt tap target around the 30 pt visible circle.
                  Positioned(
                    right: 0,
                    top: 0,
                    child: Semantics(
                      button: true,
                      label: favourite
                          ? 'removeFromFavourites'.tr()
                          : 'addToFavourites'.tr(),
                      excludeSemantics: true,
                      child: GestureDetector(
                        behavior: HitTestBehavior.opaque,
                        onTap: onFavourite,
                        child: SizedBox.square(
                          dimension: ZSize.touch,
                          child: Center(
                            child: Material(
                              color: z.surface,
                              shape: const CircleBorder(),
                              elevation: 1,
                              shadowColor: z.shadow,
                              child: SizedBox.square(
                                dimension: 30,
                                child: Icon(
                                  favourite
                                      ? Icons.favorite_rounded
                                      : Icons.favorite_border_rounded,
                                  size: 16,
                                  color: favourite ? z.brandText : z.ink2,
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 6),
            ZEtaBadge(label: eta),
            const SizedBox(height: 6),
            // Two lines of name at any text size, so cards in a row align.
            SizedBox(
              height: MediaQuery.textScalerOf(context).scale(34),
              child: Text(
                name,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: t.labelLarge!.copyWith(fontSize: 13.5, height: 1.25),
              ),
            ),
            const SizedBox(height: 2),
            SizedBox(
              height: _lineHeight(
                t.bodySmall!,
                MediaQuery.textScalerOf(context),
              ),
              child: Text(
                weight,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: t.bodySmall,
              ),
            ),
            const SizedBox(height: 6),
            if (stacked)
              _stackedPriceBlock(context)
            else
              SizedBox(
                height: _priceBlockHeight(context),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Expanded(
                      child: price == null
                          ? Text(
                              'productUnavailable'.tr(),
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: t.bodySmall,
                            )
                          // Shrinks rather than wraps at large text sizes.
                          : FittedBox(
                              fit: BoxFit.scaleDown,
                              alignment: Alignment.bottomLeft,
                              child: ZPrice(price: price!, mrp: mrp),
                            ),
                    ),
                    const SizedBox(width: ZSpace.x1),
                    if (price != null && soldOut && quantity == 0)
                      const ZSoldOutTag()
                    else if (price != null && onAdd != null && onRemove != null)
                      ZAddStepper(
                        quantity: quantity,
                        onAdd: onAdd!,
                        onRemove: onRemove!,
                        minWidth: 64,
                        canAdd: canAdd,
                        dense: true,
                      ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}

extension on ZProductCard {
  /// Price (and MRP) on one line, then ADD / the stepper across the card.
  Widget _stackedPriceBlock(BuildContext context) {
    final t = Theme.of(context).textTheme;
    final price = this.price;
    return SizedBox(
      height: ZProductCard._stackedPriceBlockHeight(context),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            child: price == null
                ? Text(
                    'productUnavailable'.tr(),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: t.bodySmall,
                  )
                : FittedBox(
                    fit: BoxFit.scaleDown,
                    alignment: Alignment.centerLeft,
                    child: ZPrice(price: price, mrp: mrp, horizontal: true),
                  ),
          ),
          const SizedBox(height: 6),
          if (price != null && soldOut && quantity == 0)
            const ZSoldOutTag()
          else if (price != null && onAdd != null && onRemove != null)
            LayoutBuilder(
              builder: (context, box) => ZAddStepper(
                quantity: quantity,
                onAdd: onAdd!,
                onRemove: onRemove!,
                minWidth: box.maxWidth,
                canAdd: canAdd,
                fill: true,
              ),
            )
          else
            const SizedBox(height: ZSize.addButton),
        ],
      ),
    );
  }
}

/// Loading placeholder with the same size and shape as [ZProductCard].
class ZProductCardSkeleton extends StatelessWidget {
  const ZProductCardSkeleton({super.key, this.width});
  final double? width;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      width: width,
      height: ZProductCard.height(context),
      padding: const EdgeInsets.fromLTRB(8, 8, 8, 10),
      decoration: BoxDecoration(
        color: z.surface,
        borderRadius: ZRadius.all(ZRadius.card),
        boxShadow: z.cardShadow,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const ZSkeleton(height: ZSize.productTile, radius: ZRadius.tile),
          const SizedBox(height: ZSpace.x2),
          const ZSkeleton(width: 56, height: 16, radius: ZRadius.badge),
          const SizedBox(height: ZSpace.x2),
          const ZSkeleton(height: 14),
          const SizedBox(height: ZSpace.x1),
          const ZSkeleton(width: 60, height: 12),
          const Spacer(),
          Row(
            children: const [
              ZSkeleton(width: 48, height: 18),
              Spacer(),
              ZSkeleton(
                width: 70,
                height: ZSize.addButton,
                radius: ZRadius.control,
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// "Out of stock" in place of ADD (product cards, search rows).
class ZSoldOutTag extends StatelessWidget {
  const ZSoldOutTag({super.key});

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      height: ZSize.addButton,
      padding: const EdgeInsets.symmetric(horizontal: ZSpace.x2),
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: z.surface2,
        borderRadius: ZRadius.all(ZRadius.control),
      ),
      child: Text(
        'outOfStock'.tr(),
        maxLines: 1,
        style: Theme.of(context).textTheme.labelSmall!
            .copyWith(color: z.ink3, fontWeight: FontWeight.w800),
      ),
    );
  }
}
