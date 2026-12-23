import 'package:easy_localization/easy_localization.dart' hide TextDirection;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/common_widgets/catalog_image.dart';
import 'package:zippy/core/domain/order.dart';
import 'package:zippy/core/domain/order_status.dart';
import 'package:zippy/core/payments/presentation/payment_options.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_commerce.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/your_order/application/reorder_action.dart';

/// Placed, packed or on the way — shows "Track order".
bool isActiveOrder(OrderStatus status) =>
    status == OrderStatus.placed ||
    status == OrderStatus.packed ||
    status == OrderStatus.outForDelivery;

(Color, Color, String) _badge(BuildContext context, OrderStatus status) {
  switch (status) {
    case OrderStatus.outForDelivery:
      return (
        context.z.warnSoft,
        context.z.warn,
        'orderStatusOutForDelivery'.tr(),
      );
    case OrderStatus.delivered:
      return (context.z.okSoft, context.z.ok, 'orderStatusDelivered'.tr());
    case OrderStatus.cancelled:
      return (
        context.z.dangerSoft,
        context.z.danger,
        'orderStatusCancelled'.tr(),
      );
    case OrderStatus.placed:
      return (
        context.z.brandSoft,
        context.z.brandPress,
        'orderStatusPlaced'.tr(),
      );
    case OrderStatus.packed:
      return (
        context.z.brandSoft,
        context.z.brandPress,
        'orderStatusPacked'.tr(),
      );
  }
}

/// docs/screens/light/13-orders.png's order card: status badge and date
/// (right-aligned), the first item's photo, name × qty ("+N more") and
/// "N items · payment", the total, then "Track order" (active), Reorder ·
/// Order info (delivered) or Order again · Order info (cancelled, total
/// struck through). Active orders get a brand border.
class YourOrderWidget extends ConsumerWidget {
  final Order order;

  const YourOrderWidget({super.key, required this.order});

  static const double _thumb = 44;

  /// "20 Dec · 10:10 PM" in the app's locale.
  static String placedLabel(DateTime at, String locale) =>
      '${DateFormat('d MMM', locale).format(at)} · '
      '${DateFormat.jm(locale).format(at)}';

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final (bg, fg, label) = _badge(context, order.status);
    final itemCount = order.items.fold<int>(0, (sum, i) => sum + i.quantity);
    final isActive = isActiveOrder(order.status);
    final isCancelled = order.status == OrderStatus.cancelled;
    final first = order.items.isEmpty ? null : order.items.first;
    final moreLines = order.items.length - 1;

    // Floating Cards: lifted on a shadow; the active order keeps a brand
    // ring.
    return DecoratedBox(
      decoration: z.card(),
      child: Material(
        color: z.surface,
        shape: RoundedRectangleBorder(
          borderRadius: ZRadius.all(ZRadius.card),
          side: isActive
              ? BorderSide(color: z.brand, width: 1.5)
              : BorderSide.none,
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: () => context.push('/orderDetailsScreen?orderId=${order.id}'),
          child: Padding(
            padding: const EdgeInsets.all(ZSpace.x4),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                // Loose Flexibles + spaceBetween: the date sits at the
                // right edge (Flexible + Expanded split the row in half
                // and left it floating mid-card); both still ellipsize at
                // large text sizes.
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Flexible(
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: ZSpace.x2,
                          vertical: ZSpace.x1,
                        ),
                        decoration: BoxDecoration(
                          color: bg,
                          borderRadius: ZRadius.all(ZRadius.badge),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (isActive) ...[
                              Icon(Icons.circle, size: 8, color: fg),
                              const SizedBox(width: ZSpace.x1),
                            ],
                            Flexible(
                              child: Text(
                                label,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: t.labelMedium!.copyWith(
                                  color: fg,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(width: ZSpace.x2),
                    Flexible(
                      child: Text(
                        placedLabel(
                          order.placedAt.toLocal(),
                          context.locale.toLanguageTag(),
                        ),
                        textAlign: TextAlign.end,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: t.bodySmall,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: ZSpace.x3),
                Row(
                  children: [
                    _Thumb(
                      child: first?.image == null
                          ? Icon(
                              Icons.shopping_basket_outlined,
                              size: 20,
                              color: z.ink3,
                            )
                          : CatalogImage(
                              image: first!.image,
                              fit: BoxFit.contain,
                            ),
                    ),
                    const SizedBox(width: ZSpace.x3),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          if (first != null)
                            Text(
                              [
                                '${first.name} ×${first.quantity}',
                                if (moreLines > 0)
                                  'moreItems'.tr(args: ['$moreLines']),
                              ].join('  '),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: t.labelLarge!.copyWith(color: z.ink),
                            ),
                          Text(
                            [
                              'itemCount'.plural(itemCount),
                              if (!isCancelled)
                                paymentMethodTitle(order.paymentMethod),
                            ].join(' · '),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: t.bodySmall,
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: ZSpace.x2),
                    Text(
                      rupees(order.totalPaise),
                      style: isCancelled
                          ? t.titleLarge!.copyWith(
                              color: z.ink3,
                              decoration: TextDecoration.lineThrough,
                              decorationColor: z.ink3,
                            )
                          : t.titleLarge,
                    ),
                  ],
                ),
                if (isActive) ...[
                  const SizedBox(height: ZSpace.x3),
                  SizedBox(
                    width: double.infinity,
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                        minimumSize: const Size(0, ZSize.touch),
                      ),
                      onPressed: () => context.push(
                        '/orderTrackingScreen?orderId=${order.id}',
                      ),
                      child: Text(
                        order.etaMinutes == null
                            ? 'trackOrder'.tr()
                            : 'trackOrderEta'.tr(args: ['${order.etaMinutes}']),
                        textAlign: TextAlign.center,
                      ),
                    ),
                  ),
                ] else if (order.status == OrderStatus.delivered ||
                    isCancelled) ...[
                  const SizedBox(height: ZSpace.x3),
                  Row(
                    children: [
                      Expanded(
                        child: _ActionButton(
                          icon: Icons.replay_rounded,
                          label: isCancelled
                              ? 'orderAgain'.tr()
                              : 'reOrder'.tr(),
                          primary: true,
                          onTap: () => reorder(context, ref, order),
                        ),
                      ),
                      const SizedBox(width: ZSpace.x2),
                      Expanded(
                        child: _ActionButton(
                          label: 'orderInfo'.tr(),
                          onTap: () => context.push(
                            '/orderDetailsScreen?orderId=${order.id}',
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Rounded photo square with a surface ring.
class _Thumb extends StatelessWidget {
  const _Thumb({required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      width: YourOrderWidget._thumb,
      height: YourOrderWidget._thumb,
      padding: const EdgeInsets.all(ZSpace.x1),
      alignment: Alignment.center,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: z.surface2,
        borderRadius: ZRadius.all(ZRadius.control),
        border: Border.all(color: z.surface, width: 2),
      ),
      child: child,
    );
  }
}

class _ActionButton extends StatelessWidget {
  const _ActionButton({
    required this.label,
    required this.onTap,
    this.icon,
    this.primary = false,
  });

  final String label;
  final VoidCallback onTap;
  final IconData? icon;
  final bool primary;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final fg = primary ? z.brandText : z.ink;
    return ZPressable(
      onTap: onTap,
      child: Container(
        constraints: const BoxConstraints(minHeight: ZSize.touch),
        alignment: Alignment.center,
        padding: const EdgeInsets.symmetric(horizontal: ZSpace.x2),
        decoration: BoxDecoration(
          color: primary ? z.brandSoft : z.surface,
          borderRadius: ZRadius.all(ZRadius.control),
          border: Border.all(color: primary ? z.brandSoft : z.line),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (icon != null) ...[
              Icon(icon, size: 18, color: fg),
              const SizedBox(width: ZSpace.x1),
            ],
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: Theme.of(context).textTheme.labelLarge!
                    .copyWith(color: fg),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
