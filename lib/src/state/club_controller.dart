import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../data/club_repository.dart';

class ClubController extends ChangeNotifier {
  ClubController(this.repository);

  final ClubRepository repository;
  ClubContextData? context;
  bool loading = true;
  Object? error;
  int page = 0;
  bool sidebarExpanded = true;
  int revision = 0;

  /// Bumped when a customer (or their coupon) changes: the cached customer
  /// lists in the pickers are thrown away, so a client who has just joined
  /// through the bot can be found within a second.
  int customersRevision = 0;
  RealtimeChannel? _channel;

  Future<void> initialize() async {
    loading = true;
    error = null;
    notifyListeners();
    try {
      context = await repository.loadContext();
      _channel = repository.subscribeClub(context!.clubId, _refreshSoon,
          onCustomers: () => customersRevision++);
    } catch (e) {
      error = e;
    } finally {
      loading = false;
      notifyListeners();
    }
  }

  void go(int value) {
    page = value;
    notifyListeners();
  }

  void toggleSidebar() {
    sidebarExpanded = !sidebarExpanded;
    notifyListeners();
  }

  void refresh() {
    _debounce?.cancel();
    _lastRefresh = DateTime.now();
    revision++;
    notifyListeners();
  }

  /// The app itself added or changed a customer.
  void customersChanged() {
    customersRevision++;
    refresh();
  }

  Timer? _debounce;
  DateTime _lastRefresh = DateTime.fromMillisecondsSinceEpoch(0);

  /// Reloads caused by realtime come at most once in this time.
  static const realtimeGap = Duration(seconds: 2);

  /// Realtime sends several events for one change (starting a table touches
  /// the session, the table and the order): they come within a fraction of a
  /// second and used to start as many full reloads. One is enough.
  ///
  /// And never more than one reload per [realtimeGap]: when the server was
  /// slow, events kept coming, every device reloaded every screen again and
  /// again, and the flood of requests finished the server off (a phone with
  /// the app sent ~600 requests a minute). Events that come while a reload
  /// is already planned are covered by it: it reads the data after them.
  void _refreshSoon() {
    if (_debounce?.isActive ?? false) return;
    final sinceLast = DateTime.now().difference(_lastRefresh);
    var wait = realtimeGap - sinceLast;
    if (wait < const Duration(milliseconds: 350)) {
      wait = const Duration(milliseconds: 350);
    }
    _debounce = Timer(wait, refresh);
  }

  /// Refetches `context.club`/`member`/`role`/`profile` from the DB — needed
  /// after any write to the `clubs` row, since `context` is otherwise only
  /// loaded once at startup and `refresh()` alone won't pick up the change.
  Future<void> reloadContext() async {
    context = await repository.loadContext();
    revision++;
    notifyListeners();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    if (_channel != null) repository.client.removeChannel(_channel!);
    super.dispose();
  }
}
