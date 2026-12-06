import 'package:flutter_test/flutter_test.dart';
import 'package:velora_club/src/screens/club_page.dart';

void main() {
  final now = DateTime.utc(2026, 12, 6, 12, 0, 0);
  String ago(int minutes) =>
      now.subtract(Duration(minutes: minutes)).toIso8601String();

  final resources = {
    't1': {
      'id': 't1',
      'tariffs': {'price_per_hour': 60000},
    },
    't2': {
      'id': 't2',
      'tariffs': {'price_per_hour': 30000},
    },
  };

  test('the running tables are added up: time as on the cards plus the bar',
      () {
    final sessions = [
      {
        'resource_id': 't1',
        'status': 'ACTIVE',
        'started_at': ago(60),
        'paused_seconds': 0,
        'orders': [
          {'items_amount': 15000, 'discount_amount': 0},
        ],
      },
      {
        'resource_id': 't2',
        'status': 'ACTIVE',
        'started_at': ago(30),
        'paused_seconds': 0,
        'orders': {'items_amount': 0, 'discount_amount': 5000},
      },
    ];
    final p = hallExpectedPayment(sessions, resources, now);
    expect(p.time, 60000 + 15000);
    expect(p.bar, 15000);
    expect(p.discount, 5000);
    expect(p.total, 60000 + 15000 + 15000 - 5000);
    expect(p.tables, 2);
  });

  test('a prepaid table never counts more than it was started for', () {
    final sessions = [
      {
        'resource_id': 't1',
        'status': 'ACTIVE',
        'started_at': ago(90),
        'planned_end_at': ago(60),
        'paused_seconds': 0,
        'prepaid_amount': 30000,
      },
    ];
    expect(hallExpectedPayment(sessions, resources, now).total, 30000);
  });

  test('no tables, nothing expected', () {
    final p = hallExpectedPayment(const [], resources, now);
    expect(p.total, 0);
    expect(p.tables, 0);
  });
}
