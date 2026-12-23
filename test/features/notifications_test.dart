import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/features/notifications/application/notifications_providers.dart';
import 'package:zippy/features/notifications/data/firebase_notifications_repository.dart';
import 'package:zippy/features/notifications/data/mock_notifications_repository.dart';
import 'package:zippy/features/notifications/domain/app_notification.dart';
import 'package:zippy/features/notifications/presentation/notifications_screen.dart';

import '../helpers/localized_app.dart';

void main() {
  group('FirebaseNotificationsRepository.fromDoc', () {
    test('reads the entry functions write', () {
      final n = FirebaseNotificationsRepository.fromDoc('o_1_delivered', {
        'kind': 'order',
        'title': 'Delivered',
        'body': 'Your order has been delivered.',
        'at': Timestamp.fromMillisecondsSinceEpoch(1000),
        'read': false,
        'data': {'orderId': 'o1', 'status': 'delivered', 'n': 3},
      });
      expect(n.kind, AppNotificationKind.order);
      expect(n.at, DateTime.fromMillisecondsSinceEpoch(1000));
      expect(n.data, {'orderId': 'o1', 'status': 'delivered'});
      expect(n.read, isFalse);
    });

    test('falls back safely on unknown or missing fields', () {
      final n = FirebaseNotificationsRepository.fromDoc('x', {'kind': 'new'});
      expect(n.kind, AppNotificationKind.account);
      expect(n.title, '');
      expect(n.data, isEmpty);
      expect(n.at, isNull);
    });
  });

  group('NotificationsScreen', () {
    final items = [
      AppNotification(
        id: 'a',
        kind: AppNotificationKind.order,
        title: 'Out for delivery',
        body: 'Your order is on its way.',
        at: DateTime.now().subtract(const Duration(minutes: 5)),
        data: const {'orderId': 'o1'},
      ),
      AppNotification(
        id: 'b',
        kind: AppNotificationKind.offer,
        title: 'Fresh mangoes',
        body: '20% off till Sunday',
        at: DateTime.now().subtract(const Duration(days: 3)),
        read: true,
      ),
    ];

    Future<MockNotificationsRepository> pump(
      WidgetTester tester,
      List<AppNotification> seed, {
      ThemeData? theme,
    }) async {
      final repo = MockNotificationsRepository(seed);
      final container = ProviderContainer(
        overrides: [notificationsRepositoryProvider.overrideWithValue(repo)],
      );
      addTearDown(container.dispose);
      await pumpLocalizedApp(
        tester,
        container: container,
        home: const NotificationsScreen(),
        theme: theme,
        disableAnimations: true,
      );
      return repo;
    }

    testWidgets('shows the empty state', (tester) async {
      await pump(tester, const []);
      expect(find.text('No notifications yet'), findsOneWidget);
      expect(find.text('Mark all read'), findsNothing);
    });

    testWidgets('lists entries newest first with their times', (tester) async {
      await pump(tester, items);
      expect(find.text('Out for delivery'), findsOneWidget);
      expect(find.text('Fresh mangoes'), findsOneWidget);
      expect(find.text('5 min ago'), findsOneWidget);
      // Grouped under day labels; the header counts the unread one.
      expect(find.text('TODAY'), findsOneWidget);
      expect(find.text('1 new'), findsOneWidget);
    });

    testWidgets('order updates get an icon per status', (tester) async {
      await pump(tester, [
        for (final s in ['delivered', 'cancelled', 'out_for_delivery'])
          AppNotification(
            id: s,
            kind: AppNotificationKind.order,
            title: s,
            body: 'b',
            at: DateTime.now(),
            data: {'orderId': 'o1', 'status': s},
          ),
      ]);
      expect(find.byIcon(Icons.check_rounded), findsWidgets);
      expect(find.byIcon(Icons.close_rounded), findsOneWidget);
      expect(find.byIcon(Icons.pedal_bike_rounded), findsOneWidget);
    });

    testWidgets('marks everything read', (tester) async {
      await pump(tester, items);
      await tester.tap(find.text('Mark all read'));
      await tester.pumpAndSettle();
      expect(find.text('Mark all read'), findsNothing);
    });

    testWidgets('swipe removes an entry', (tester) async {
      await pump(tester, items);
      await tester.drag(find.text('Fresh mangoes'), const Offset(-500, 0));
      await tester.pumpAndSettle();
      expect(find.text('Fresh mangoes'), findsNothing);
    });

    testWidgets('renders in dark theme', (tester) async {
      await pump(tester, items, theme: ZyppiTheme.dark);
      expect(find.text('Out for delivery'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });

  group('notification times', () {
    const en = Locale('en', 'UK');
    final now = DateTime(2026, 12, 23, 22, 0);

    test('rows show the clock time after the first hour', () {
      // intl puts a narrow no-break space before AM/PM.
      expect(
        notificationClock(
          DateTime(2026, 12, 23, 10, 42),
          now,
          en,
        ).replaceAll('\u202F', ' '),
        '10:42 AM',
      );
    });

    test('older days are labelled by date, with the year if not this one', () {
      expect(notificationDay(DateTime(2026, 12, 20, 9), now, en), '20 Dec');
      expect(notificationDay(DateTime(2025, 11, 2, 9), now, en), '2 Nov 2025');
    });
  });
}
