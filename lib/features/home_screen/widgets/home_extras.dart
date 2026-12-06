import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/features/your_order/widgets/order_extras.dart';
import 'package:zippy/features/your_order/application/orders_provider.dart';
import 'package:zippy/core/domain/order_status.dart';
import 'package:zippy/core/extras/application/extras_providers.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/home_screen/application/home_schedule.dart';

/// Below this many, "orders delivered near you today" reads as a weakness.
const deliveredTodayMin = 5;

/// "38 orders delivered near you today" with a live dot. Hidden without
/// an area, under [deliveredTodayMin], or on error.
class DeliveredTodayStrip extends ConsumerWidget {
  const DeliveredTodayStrip({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final area = ref.watch(homeServiceAreaIdProvider);
    if (area == null) return const SizedBox.shrink();
    final n = ref.watch(deliveredTodayProvider(area)).value ?? 0;
    if (n < deliveredTodayMin) return const SizedBox.shrink();
    final z = context.z;
    return ZEntrance(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          ZSpace.screen,
          0,
          ZSpace.screen,
          ZSpace.x4,
        ),
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: ZSpace.x4,
            vertical: ZSpace.x3,
          ),
          decoration: z.card(),
          child: Row(
            children: [
              ZLoop(
                repeats: 4,
                child: Container(
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(
                    color: z.ok,
                    shape: BoxShape.circle,
                  ),
                ),
              ),
              const SizedBox(width: ZSpace.x3),
              Expanded(
                child: Text(
                  'deliveredTodayNear'.plural(n),
                  style: Theme.of(context).textTheme.labelLarge,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// "Your store": the store serving this area, open/closed with hours,
/// rating and when fresh stock last arrived. Hidden when the area has no
/// public store.
class YourStoreCard extends ConsumerWidget {
  const YourStoreCard({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final area = ref.watch(homeServiceAreaIdProvider);
    if (area == null) return const SizedBox.shrink();
    final store = ref.watch(areaStoreProvider(area)).value;
    if (store == null || store.name.isEmpty) return const SizedBox.shrink();
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final now = DateTime.now();
    final open = storeOpenAt(store, now);

    final details = <String>[
      if (store.ratingAvg != null && store.ratingCount > 0)
        '★ ${store.ratingAvg!.toStringAsFixed(1)}',
      if (store.openTime != null && store.closeTime != null)
        open
            ? 'openTill'.tr(args: [store.closeTime!])
            : 'opensAt'.tr(args: [store.openTime!])
      else
        'openAllDay'.tr(),
    ];
    final restock = store.lastRestockAt;
    final freshToday =
        restock != null &&
        istDay(restock) == istDay(now) &&
        restock.isBefore(now.add(const Duration(minutes: 1)));

    return ZEntrance(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          ZSpace.screen,
          0,
          ZSpace.screen,
          ZSpace.x4,
        ),
        child: Semantics(
          container: true,
          child: Container(
            padding: const EdgeInsets.all(ZSpace.x4),
            decoration: z.card(),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  width: 48,
                  height: 48,
                  decoration: BoxDecoration(
                    color: z.brandSoft,
                    borderRadius: ZRadius.all(14),
                  ),
                  child: Icon(Icons.storefront_rounded, color: z.brandText),
                ),
                const SizedBox(width: ZSpace.x3),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'yourStore'.tr().toUpperCase(),
                        style: t.labelSmall!.copyWith(
                          color: z.ink3,
                          letterSpacing: 1,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(store.name, style: t.titleSmall),
                      const SizedBox(height: 4),
                      Text(
                        details.join(' · '),
                        style: t.bodySmall!.copyWith(color: z.ink2),
                      ),
                      if (freshToday) ...[
                        const SizedBox(height: ZSpace.x2),
                        Row(
                          children: [
                            Icon(Icons.eco_rounded, size: 15, color: z.ok),
                            const SizedBox(width: 4),
                            Flexible(
                              child: Text(
                                'freshStockAt'.tr(
                                  args: [_hhmm(restock.toLocal())],
                                ),
                                style: t.labelSmall!.copyWith(
                                  color: z.ok,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(width: ZSpace.x2),
                _OpenPill(open: open),
              ],
            ),
          ),
        ),
      ),
    );
  }

  static String _hhmm(DateTime d) =>
      '${d.hour.toString().padLeft(2, '0')}:${d.minute.toString().padLeft(2, '0')}';
}

class _OpenPill extends StatelessWidget {
  const _OpenPill({required this.open});

  final bool open;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: ZSpace.x2, vertical: 4),
      decoration: BoxDecoration(
        color: open ? z.okSoft : z.dangerSoft,
        borderRadius: ZRadius.all(999),
      ),
      child: Text(
        (open ? 'storeOpen' : 'storeClosed').tr(),
        style: Theme.of(context).textTheme.labelSmall!.copyWith(
          color: open ? z.ok : z.danger,
          fontWeight: FontWeight.w800,
        ),
      ),
    );
  }
}

/// "How was your order on Fri, 4 Dec?": the latest delivered order from
/// the last 3 days that hasn't been rated. Hidden otherwise.
class RateLastOrderCard extends ConsumerWidget {
  const RateLastOrderCard({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final orders = ref.watch(ordersProvider).value ?? const [];
    final cutoff = DateTime.now().subtract(const Duration(days: 3));
    final order = orders
        .where(
          (o) =>
              o.status == OrderStatus.delivered &&
              o.ratingStars == null &&
              (o.deliveredAt ?? o.placedAt).isAfter(cutoff),
        )
        .firstOrNull;
    if (order == null) return const SizedBox.shrink();
    final day = DateFormat(
      'EEE, d MMM',
      context.locale.toString(),
    ).format((order.deliveredAt ?? order.placedAt).toLocal());
    return ZEntrance(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          ZSpace.screen,
          0,
          ZSpace.screen,
          ZSpace.x4,
        ),
        child: RateOrderCard(
          key: ValueKey(order.id),
          order: order,
          title: 'howWasOrderOn'.tr(args: [day]),
        ),
      ),
    );
  }
}
