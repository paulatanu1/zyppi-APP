import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:zippy/core/data/profile_repository.dart';
import 'package:zippy/core/data/provider/addresses_provider.dart';
import 'package:zippy/features/wallet/data/wallet_repository.dart';
import 'package:zippy/core/data/profile_repository_impl.dart';
import 'package:zippy/core/domain/order.dart';
import 'package:zippy/core/domain/order_item.dart';
import 'package:zippy/core/domain/order_status.dart';
import 'package:zippy/core/domain/profile.dart';
import 'package:zippy/features/edit_profile/presentation/edit_profile_screen.dart';
import 'package:zippy/features/your_order/application/orders_provider.dart';

import '../helpers/localized_app.dart';

class _Profiles implements ProfileRepository {
  _Profiles({this.locked = false});

  final bool locked;
  final changed = <String>[];
  var profile = Profile(id: 'u1', fullName: 'Riya Sen', phone: '+919876543210');

  @override
  Future<Profile> fetchProfile() async => profile;
  @override
  Future<void> updateProfile(Profile p) async => profile = p;
  @override
  Future<void> updatePreferences(Profile p) async {}
  @override
  Future<void> savePhone(String phone, {String? fullName}) async {}
  @override
  Future<void> changePhone(String phone) async {
    if (locked) throw const PhoneLockedException();
    changed.add(phone);
  }
}

Order _order(OrderStatus status) => Order(
  id: 'o1',
  items: [
    OrderItem(
      productId: 'p',
      variantId: 'v',
      name: 'Milk',
      unit: '1 L',
      quantity: 1,
      pricePaise: 5000,
    ),
  ],
  status: status,
  placedAt: DateTime(2026, 12, 9),
  itemTotalPaise: 5000,
  deliveryFeePaise: 0,
  handlingFeePaise: 0,
  tipPaise: 0,
  discountPaise: 0,
  totalPaise: 5000,
  paymentMethod: 'upi',
);

void main() {
  Future<_Profiles> pump(
    WidgetTester tester, {
    required List<Order> orders,
    bool serverLocked = false,
  }) async {
    final repo = _Profiles(locked: serverLocked);
    final c = ProviderContainer(
      overrides: [
        profileRepositoryProvider.overrideWithValue(repo),
        ordersProvider.overrideWith((ref) => Stream.value(orders)),
        addressesProvider.overrideWith((ref) async => const []),
        walletBalanceProvider.overrideWith((ref) => Stream.value(0)),
      ],
    );
    addTearDown(c.dispose);
    await pumpLocalizedApp(
      tester,
      container: c,
      home: const EditProfileScreen(),
      disableAnimations: true,
    );
    await tester.pumpAndSettle();
    return repo;
  }

  Finder phoneField() => find.widgetWithText(TextField, 'Phone No');

  testWidgets('the number is locked while an order is on its way', (
    tester,
  ) async {
    await pump(tester, orders: [_order(OrderStatus.outForDelivery)]);
    expect(tester.widget<TextField>(phoneField()).enabled, isFalse);
    expect(
      find.text(
        'You can change your number once your current order is delivered.',
      ),
      findsOneWidget,
    );
  });

  testWidgets('with no open order a new number is saved', (tester) async {
    final repo = await pump(tester, orders: [_order(OrderStatus.delivered)]);
    expect(tester.widget<TextField>(phoneField()).enabled, isTrue);

    await tester.enterText(phoneField(), '9123456789');
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(repo.changed, ['+919123456789']);
  });

  testWidgets('an invalid number is refused before saving', (tester) async {
    final repo = await pump(tester, orders: const []);
    await tester.enterText(phoneField(), '12345');
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(find.text('Enter a valid 10-digit mobile number'), findsOneWidget);
    expect(repo.changed, isEmpty);
  });

  testWidgets('the server refusing it shows why', (tester) async {
    await pump(tester, orders: const [], serverLocked: true);
    await tester.enterText(phoneField(), '9123456789');
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(
      find.text(
        'You can change your number once your current order is delivered.',
      ),
      findsWidgets,
    );
  });
}
