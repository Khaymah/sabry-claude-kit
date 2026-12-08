# Flutter app architecture

- **Situation:** starting or reviewing a Flutter app (the client chose Flutter, or an existing Flutter codebase), folder structure, Riverpod or Bloc, go_router, dio, where business logic goes, "everything is in one widget", tokens in SharedPreferences, flavors for dev / staging / production, secrets passed with `--dart-define`, Arabic RTL in Flutter.
- **Skip when:** the app is React Native / Expo (`mobile/expo-project-structure.md`, `mobile/navigation.md`, `mobile/api-client-mobile.md`); the topic-specific rules (offline sync, deep links, push, background work) live in their own `mobile/` files and apply to Flutter unchanged.
- **Decision:** feature-first folders (`lib/features/<feature>/{data,application,presentation}`, shared code in `lib/core/`), one state library per app (Riverpod by default; keep Bloc if the codebase already uses it), `go_router` with a `redirect` driven by the session, one `dio` client with a queued auth interceptor (single-flight refresh, idempotency keys on creates), typed models parsed and validated at the edge, tokens only in `flutter_secure_storage`, and three flavors whose config holds no secret. Widgets draw state and send intents; they never call `dio` or hold business rules. The project's existing libraries win; secure token storage, no secrets in the binary and server-side validation are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One app, few screens: feature folders, one HTTP client, secure token storage, no logic in widgets |
| Standard | Production app: flavors, Riverpod providers per feature, go_router guards, typed models with codegen, localisation, tests per layer |
| Advanced | Several apps or teams: shared packages in a melos monorepo, offline database (drift), white-label flavors, golden tests |

## Rules

### Minimum — always, never cut

- Layers per feature: `data` (API calls, DTOs, local storage), `application` (providers or blocs, business rules of the screen), `presentation` (widgets). Widgets never import `dio` or storage directly.
- One `Dio` instance from `lib/core/api/`, with base URL from the flavor config, `https` only, connect and receive timeouts (default 15 s), and the project's error shape parsed into one `ApiException(code, message, details)` (`backend/api/error-format.md`).
- Access token in memory, refresh token only in `flutter_secure_storage` (Keychain / Keystore), never in `SharedPreferences`; sign-out deletes it and disposes every user-scoped provider (`mobile/token-storage-auth.md`).
- `--dart-define` and `.env` assets ship inside the binary and are readable: they hold public config only (API URL, flavor name, public DSN), never API keys or signing secrets.
- JSON is parsed into typed models (`freezed` + `json_serializable` or hand-written `fromJson`) that check required fields; an unknown enum maps to an explicit `unknown` value, never a crash.
- Money stays integer minor units (`int` is 64-bit on Android and iOS; on Flutter web it is a JS number, so amounts above 2^53 travel as strings) and is formatted with `intl` `NumberFormat` only for display (`backend/data/money.md`).
- The app sends ids and choices; prices, permissions and tenant come from the server, which re-validates everything.

### Standard — adds

- Flavors `development`, `staging`, `production` with separate application ids, icons and API URLs (`flutter run --flavor staging --dart-define-from-file=config/staging.json`); a release build fails if the config file is missing a key.
- Riverpod: one provider per use case; user-scoped providers depend on the session provider, so switching user or tenant rebuilds them from scratch; `autoDispose` for screen data.
- `go_router` with `redirect` reading the session and `refreshListenable` bound to it; route parameters validated (UUID format, length) in the route before any request; deep links go through the allow-list of `mobile/push-deep-links.md`.
- Auth refresh in a `QueuedInterceptorsWrapper`: concurrent `401`s wait for one refresh; refresh runs on a separate `Dio` without the interceptor; only a rejected refresh signs out, a network error keeps the session.
- Creates and payments send `Idempotency-Key` generated once per user action and reused on retry (`backend/reliability/idempotency.md`).
- Localisation with `flutter gen-l10n` and ARB files (Arabic plurals in ICU), `EdgeInsetsDirectional` and `AlignmentDirectional` instead of left/right (`mobile/rtl-localisation-mobile.md`).
- Lists use `ListView.builder` with server pagination; JSON over ~1 MB is decoded with `compute` / `Isolate.run` so the UI thread does not stall.
- Release builds use `--obfuscate --split-debug-info`, with the symbols uploaded for crash reports (`mobile/crash-reporting.md`).
- Dart code follows Dart naming (`lowerCamelCase` members, `UpperCamelCase` types) and `flutter_lints`; JSON keys stay as the API sends them.

### Advanced — adds

- Shared packages (`core`, `design_system`, `api_client`) in a melos workspace when two apps share them; each app depends on versions, not on another app's folders.
- Offline data in `drift` (SQLite) with the sync contract of `mobile/offline-sync.md`.
- Golden tests per language and direction for key screens; widget tests with fake repositories; integration tests per `mobile/mobile-e2e-tests.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Five requests get `401` at the same moment | Queued `onError` runs them one by one: the first refreshes; the other four see their token is already replaced and retry with the new one; one refresh call |
| Refresh call fails with no network | Session kept; requests fail as network errors; the user is not signed out |
| User A signs out, user B signs in | Secure storage cleared, user-scoped providers disposed and rebuilt; no frame of A's data under B |
| Deep link `/orders/abc'--` | Route validation fails; "not available" screen; no request sent |
| API adds status `OnHold` this build does not know | Parsed as `unknown`; a neutral badge; no crash |
| Amount `"9007199254740993"` minor units on Flutter web | Kept as a string or `BigInt` in the web build; never parsed with `double` |
| Someone extracts the APK and reads `--dart-define` values | Finds only the API URL and public ids; no key grants access; the server authorises every call |
| Attacker changes a request to another tenant's order id | Server returns `404`; the app shows "not available" |
| Data at 100×: list of 20,000 orders, 3 MB JSON page from an old endpoint | The app asks `limit=50` and the server caps at 100; large payloads decode in an isolate; `ListView.builder` renders only visible rows |
| Twice / parallel: "place order" tapped twice | Button disabled while pending; both taps share one idempotency key; one order |

## Example — Standard, Flutter + dio + Riverpod

```dart
enum RefreshResult { ok, rejected, networkError }

class AuthInterceptor extends QueuedInterceptorsWrapper {
  AuthInterceptor(this._retryDio, this._session);
  final Dio _retryDio;
  final SessionStore _session;

  @override
  void onRequest(RequestOptions options, RequestInterceptorHandler handler) {
    final token = _session.accessToken;
    if (token != null) options.headers['Authorization'] = 'Bearer $token';
    handler.next(options);
  }

  @override
  Future<void> onError(DioException err, ErrorInterceptorHandler handler) async {
    final options = err.requestOptions;
    if (err.response?.statusCode != 401 || options.extra['Retried'] == true) return handler.next(err);
    if (options.headers['Authorization'] == 'Bearer ${_session.accessToken}') {
      final result = await _session.refresh();
      if (result == RefreshResult.rejected) await _session.signOut();
      if (result != RefreshResult.ok) return handler.next(err);
    }
    final token = _session.accessToken;
    if (token == null) return handler.next(err);
    options
      ..extra['Retried'] = true
      ..headers['Authorization'] = 'Bearer $token';
    try {
      handler.resolve(await _retryDio.fetch(options));
    } on DioException catch (e) {
      handler.next(e);
    }
  }
}

final ordersProvider = FutureProvider.autoDispose.family<OrdersPage, String?>((ref, cursor) async {
  ref.watch(sessionProvider.select((s) => (s.userId, s.tenantId)));
  final api = ref.watch(apiProvider);
  final res = await api.get<Map<String, dynamic>>('/orders', queryParameters: {'Limit': 50, if (cursor != null) 'Cursor': cursor});
  return OrdersPage.fromJson(res.data!);
});
```

Queued `onError` calls run one at a time, so the first `401` refreshes and the others see a token different from the one they were sent with and only retry. The retry goes through `_retryDio` (same base options, no auth interceptor): retrying through the `Dio` that owns a queued interceptor can deadlock when the retry fails, because its error waits behind the running `onError`. `SessionStore.refresh()` calls the refresh endpoint on a second `Dio` without this interceptor, rotates the refresh token in `flutter_secure_storage`, and returns `rejected` only on a `401` from that endpoint. `OrdersPage.fromJson` validates required fields. Not compiled (no Dart SDK where this was reviewed); the APIs used were checked in the published sources of `dio` 5.11 (`QueuedInterceptorsWrapper`, `handler.resolve`, `Dio.fetch`) and `riverpod` 3.5 (`FutureProvider.autoDispose.family`, `select`): compile it once against the project's versions.

Other stacks: Bloc / Cubit with the same layers (`application` holds the blocs); `auto_route` instead of `go_router` with the same guard rules.

## Verify

- [ ] `[M]` `grep -rn "SharedPreferences" lib/` shows no token, password or OTP stored.
- [ ] `[M]` `grep -rln "package:dio" lib/features/*/presentation` returns nothing.
- [ ] `[M]` The `--dart-define` / config files contain no secret (review against `devops/ci-secrets.md`).
- [ ] `[S]` Ten parallel requests with an expired token trigger exactly one refresh call (proxy log).
- [ ] `[S]` Switching user rebuilds every user-scoped provider (widget test with two fake sessions).
- [ ] `[A]` Golden tests pass in Arabic RTL and English for the main screens.

## Pitfalls

- **`setState` widgets calling `dio`** → logic untestable and duplicated → providers in `application`.
- **`InterceptorsWrapper` instead of the queued one** → N parallel refreshes, rotated tokens invalidating each other → `QueuedInterceptorsWrapper`.
- **Secrets in `--dart-define`** → extracted from the APK in minutes → keep them on the server.
- **`double` for prices** → rounding errors on totals → integer minor units.

## Related

`mobile/expo-project-structure.md` · `mobile/token-storage-auth.md` · `mobile/api-client-mobile.md` · `mobile/navigation.md` · `mobile/offline-sync.md` · `mobile/rtl-localisation-mobile.md` · `mobile/crash-reporting.md` · `mobile/mobile-e2e-tests.md`
