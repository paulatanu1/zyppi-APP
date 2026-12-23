import 'dart:async';

import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/cart/application/cart_provider.dart';
import 'package:zippy/core/push/push_destination.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/launch.dart';
import 'package:zippy/core/utils/snack_bar.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/account/widgets/settings_scaffold.dart';
import 'package:zippy/features/notifications/application/notifications_providers.dart';
import 'package:zippy/features/notifications/domain/app_notification.dart';

/// Account → Notifications: order updates, offers and messages from
/// Zyppi, newest first, grouped by day in white cards (UI review
/// 2026-12-23). Order updates get an icon and colour per status. Tap opens
/// what it's about; swipe removes it.
class NotificationsScreen extends ConsumerWidget {
  const NotificationsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final async = ref.watch(notificationsProvider);
    final unread = (async.value ?? const <AppNotification>[])
        .where((n) => !n.read)
        .map((n) => n.id)
        .toList();

    final z = context.z;
    return SettingsScaffold<List<AppNotification>>(
      title: 'notifications'.tr(),
      subtitle: unread.isEmpty
          ? null
          : 'newCount'.tr(args: ['${unread.length}']),
      icon: Icons.notifications_none_rounded,
      async: async,
      onRetry: () => ref.invalidate(notificationsProvider),
      trailing: unread.isEmpty
          ? null
          : TextButton.icon(
              style: TextButton.styleFrom(
                foregroundColor: z.headerInk,
                backgroundColor: z.headerInk.withValues(alpha: .16),
                shape: const StadiumBorder(),
                padding: const EdgeInsets.symmetric(horizontal: ZSpace.x3),
              ),
              onPressed: () => ref
                  .read(notificationsRepositoryProvider)
                  .markAllRead(unread)
                  .catchError(showError),
              icon: const Icon(Icons.check_rounded, size: 18),
              label: Text('markAllRead'.tr()),
            ),
      builder: (items) => items.isEmpty ? const _Empty() : _List(items: items),
    );
  }
}

class _List extends ConsumerWidget {
  const _List({required this.items});

  final List<AppNotification> items;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final now = DateTime.now();
    final locale = context.locale;

    // Consecutive entries of the same day share a label and a card (the
    // list is already newest first). Entries without a time go last.
    final groups = <(String, List<AppNotification>)>[];
    for (final n in items) {
      final day = n.at == null ? '' : notificationDay(n.at!, now, locale);
      if (groups.isEmpty || groups.last.$1 != day) {
        groups.add((day, [n]));
      } else {
        groups.last.$2.add(n);
      }
    }

    var index = 0;
    return RefreshIndicator(
      onRefresh: () async => ref.invalidate(notificationsProvider),
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(
          ZSpace.screen,
          ZSpace.x2,
          ZSpace.screen,
          ZSpace.x8,
        ),
        children: [
          for (final (day, entries) in groups) ...[
            Padding(
              padding: const EdgeInsets.fromLTRB(
                ZSpace.x1,
                ZSpace.x3,
                ZSpace.x1,
                ZSpace.x2,
              ),
              child: Text(
                day.toUpperCase(),
                style: t.labelSmall!.copyWith(
                  color: z.ink3,
                  fontWeight: FontWeight.w800,
                  letterSpacing: .8,
                ),
              ),
            ),
            ZEntrance(
              index: index < 10 ? index++ : 10,
              child: Container(
                decoration: z.card(),
                clipBehavior: Clip.antiAlias,
                child: Column(
                  children: [
                    for (final (i, n) in entries.indexed) ...[
                      if (i > 0)
                        Divider(
                          height: 1,
                          indent: ZSpace.x4 + ZSize.touch - 4 + ZSpace.x3,
                          color: z.line,
                        ),
                      Dismissible(
                        key: ValueKey(n.id),
                        direction: DismissDirection.endToStart,
                        background: Container(
                          color: z.dangerSoft,
                          alignment: AlignmentDirectional.centerEnd,
                          padding: const EdgeInsets.symmetric(
                            horizontal: ZSpace.x5,
                          ),
                          child: Icon(
                            Icons.delete_outline_rounded,
                            color: z.danger,
                          ),
                        ),
                        onDismissed: (_) => ref
                            .read(notificationsRepositoryProvider)
                            .remove(n.id)
                            .catchError(showError),
                        child: _Tile(n: n, onTap: () => _open(context, ref, n)),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  void _open(BuildContext context, WidgetRef ref, AppNotification n) {
    if (!n.read) {
      unawaited(
        ref
            .read(notificationsRepositoryProvider)
            .markRead(n.id)
            .catchError((Object _) {}),
      );
    }
    switch (pushDestination(n.data)) {
      case OpenRoute(:final location):
        context.push(location);
      case OpenUrl(:final url):
        unawaited(openExternal(url));
      case ApplyCoupon(:final code):
        context.push('/myCartScreen');
        unawaited(ref.read(cartProvider.notifier).applyCoupon(code));
      case null:
        break;
    }
  }
}

class _Tile extends StatelessWidget {
  const _Tile({required this.n, required this.onTap});

  final AppNotification n;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final (icon, bg, fg) = switch (n.kind) {
      // data.status comes from functions/src/push.ts (pushOrderStatus).
      AppNotificationKind.order => switch (n.data['status']) {
        'delivered' => (Icons.check_rounded, z.okSoft, z.ok),
        'out_for_delivery' => (Icons.pedal_bike_rounded, z.warnSoft, z.warn),
        'packed' => (Icons.inventory_2_outlined, z.brandSoft, z.brandText),
        'cancelled' => (Icons.close_rounded, z.dangerSoft, z.danger),
        _ => (Icons.shopping_bag_outlined, z.brandSoft, z.brandText),
      },
      AppNotificationKind.offer => (Icons.local_offer_outlined, z.okSoft, z.ok),
      AppNotificationKind.support => (
        Icons.support_agent_rounded,
        z.blueSoft,
        z.blue,
      ),
      AppNotificationKind.account => (
        Icons.notifications_none_rounded,
        z.surface2,
        z.ink2,
      ),
    };
    final when = n.at == null
        ? ''
        : notificationClock(n.at!, DateTime.now(), context.locale);

    return Semantics(
      button: true,
      label: n.read ? null : 'unread'.tr(),
      child: InkWell(
        onTap: onTap,
        child: Container(
          color: z.surface,
          padding: const EdgeInsets.symmetric(
            horizontal: ZSpace.x4,
            vertical: ZSpace.x3,
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: ZSize.touch - 4,
                height: ZSize.touch - 4,
                decoration: BoxDecoration(
                  color: bg,
                  borderRadius: ZRadius.all(ZRadius.control),
                ),
                child: Icon(icon, size: 20, color: fg),
              ),
              const SizedBox(width: ZSpace.x3),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            n.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: t.labelLarge!.copyWith(
                              color: n.read ? z.ink2 : z.ink,
                              fontWeight: n.read
                                  ? FontWeight.w600
                                  : FontWeight.w800,
                            ),
                          ),
                        ),
                        const SizedBox(width: ZSpace.x2),
                        Text(when, style: t.bodySmall),
                      ],
                    ),
                    const SizedBox(height: ZSpace.x1),
                    Text(
                      n.body,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: t.bodyMedium!.copyWith(color: z.ink2),
                    ),
                  ],
                ),
              ),
              if (!n.read) ...[
                const SizedBox(width: ZSpace.x2),
                Padding(
                  padding: const EdgeInsets.only(top: ZSpace.x2),
                  child: Container(
                    width: ZSpace.x2,
                    height: ZSpace.x2,
                    decoration: BoxDecoration(
                      color: z.brand,
                      shape: BoxShape.circle,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _Empty extends StatelessWidget {
  const _Empty();

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(ZSpace.x6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: ZSize.touch * 2,
              height: ZSize.touch * 2,
              decoration: BoxDecoration(
                color: z.surface2,
                shape: BoxShape.circle,
              ),
              child: Icon(
                Icons.notifications_none_rounded,
                size: ZSize.touch,
                color: z.ink3,
              ),
            ),
            const SizedBox(height: ZSpace.x4),
            Text('noNotifications'.tr(), style: t.titleMedium),
            const SizedBox(height: ZSpace.x2),
            Text(
              'noNotificationsHint'.tr(),
              textAlign: TextAlign.center,
              style: t.bodyMedium!.copyWith(color: z.ink2),
            ),
          ],
        ),
      ),
    );
  }
}

/// A row's time: "Just now", "5 min ago" within the hour, else the
/// clock time ("10:42 PM"); the day is the group label above.
String notificationClock(DateTime at, DateTime now, Locale locale) {
  final diff = now.difference(at);
  if (diff.inMinutes < 1) return 'justNow'.tr();
  if (diff.inHours < 1) {
    return 'minutesAgo'.tr(args: ['${diff.inMinutes}']);
  }
  return DateFormat.jm(locale.toLanguageTag()).format(at);
}

/// A group label: "Today", "Yesterday", or the date ("20 Dec").
String notificationDay(DateTime at, DateTime now, Locale locale) {
  bool same(DateTime a, DateTime b) =>
      a.year == b.year && a.month == b.month && a.day == b.day;
  if (same(at, now)) return 'today'.tr();
  if (same(at, DateTime(now.year, now.month, now.day - 1))) {
    return 'yesterday'.tr();
  }
  final sameYear = at.year == now.year;
  return DateFormat(
    sameYear ? 'd MMM' : 'd MMM y',
    locale.toLanguageTag(),
  ).format(at);
}
