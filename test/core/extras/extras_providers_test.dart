import 'package:flutter_test/flutter_test.dart';
import 'package:zippy/core/extras/application/extras_providers.dart';
import 'package:zippy/core/extras/domain/extras_repository.dart';

void main() {
  test('istDay is the India-time date', () {
    // 20:00 UTC = 01:30 next day in India.
    expect(istDay(DateTime.utc(2026, 12, 6, 20)), '2026-12-07');
    expect(istDay(DateTime.utc(2026, 12, 6, 10)), '2026-12-06');
  });

  group('storeOpenAt (India time)', () {
    const day = PublicStore(
      id: 's',
      name: 'S',
      openTime: '08:00',
      closeTime: '23:00',
    );
    const night = PublicStore(
      id: 'n',
      name: 'N',
      openTime: '18:00',
      closeTime: '02:00',
    );
    // IST = UTC + 5:30.
    DateTime ist(int h, int m) => DateTime.utc(
      2026,
      12,
      6,
      h,
      m,
    ).subtract(const Duration(hours: 5, minutes: 30));

    test('same-day hours', () {
      expect(storeOpenAt(day, ist(7, 59)), isFalse);
      expect(storeOpenAt(day, ist(8, 0)), isTrue);
      expect(storeOpenAt(day, ist(22, 59)), isTrue);
      expect(storeOpenAt(day, ist(23, 0)), isFalse);
    });

    test('hours past midnight', () {
      expect(storeOpenAt(night, ist(19, 0)), isTrue);
      expect(storeOpenAt(night, ist(1, 30)), isTrue);
      expect(storeOpenAt(night, ist(12, 0)), isFalse);
    });

    test('no hours = always open', () {
      expect(
        storeOpenAt(const PublicStore(id: 'a', name: 'A'), ist(3, 0)),
        isTrue,
      );
    });
  });
}
