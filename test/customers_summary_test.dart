import 'package:flutter_test/flutter_test.dart';
import 'package:velora_club/src/screens/customers_page.dart';

void main() {
  final now = DateTime.utc(2026, 12, 6, 12);
  String daysAgo(int d) => now.subtract(Duration(days: d)).toIso8601String();

  test('the clients page counts what the owner looks for', () {
    final rows = [
      {
        'card_token': 'a', 'telegram_id': 1, 'created_at': daysAgo(3),
        'last_visit_at': daysAgo(1), 'bonus_points': 500, 'debt_amount': 0,
      },
      {
        'card_token': 'b', 'telegram_id': null, 'created_at': daysAgo(90),
        'last_visit_at': daysAgo(10), 'bonus_points': 1500, 'debt_amount': 20000,
      },
      {
        'card_token': null, 'telegram_id': 2, 'created_at': daysAgo(200),
        'last_visit_at': null, 'bonus_points': null, 'debt_amount': null,
      },
    ];
    final s = customersSummary(rows, now);
    expect(s.total, 3);
    expect(s.withCard, 2);
    expect(s.inBot, 2);
    expect(s.new30, 1);
    expect(s.active30, 2);
    expect(s.bonus, 2000);
    expect(s.debtors, 1);
    expect(s.debt, 20000);
  });

  test('an empty list is all zeros', () {
    final s = customersSummary(const [], now);
    expect(s.total, 0);
    expect(s.debt, 0);
  });
}
