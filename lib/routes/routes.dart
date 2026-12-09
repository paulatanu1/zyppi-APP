import 'package:zippy/features/notifications/presentation/notifications_screen.dart';
import 'package:zippy/features/report_problem/presentation/report_problem_screen.dart';
import 'package:zippy/features/wallet/presentation/wallet_screen.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/config/env.dart';
import 'package:zippy/core/legal/domain/legal_doc.dart';
import 'package:zippy/core/legal/presentation/legal_doc_screen.dart';
import 'package:zippy/core/legal/presentation/legal_gate.dart';
import 'package:zippy/core/marketplace/presentation/seller_screen.dart';
import 'package:zippy/core/data/provider/shared_preference_provider.dart';
import 'package:zippy/routes/home_fallback_scope.dart';
import 'package:zippy/routes/router_refresh_listenable.dart';
import 'package:zippy/features/edit_profile/presentation/edit_profile_screen.dart';
import 'package:zippy/features/my_address/presentation/my_address_screen.dart';
import 'package:zippy/features/your_order/presentation/order_details_screen.dart';
import 'package:zippy/features/your_order/presentation/your_order_screen.dart';
import 'package:zippy/features/account/presentation/account_privacy_screen.dart';
import 'package:zippy/features/account/presentation/account_screen.dart';
import 'package:zippy/features/account/presentation/notification_settings_screen.dart';
import 'package:zippy/features/account/presentation/payment_settings_screen.dart';
import 'package:zippy/features/auth/guest/presentation/guest_upgrade_screen.dart';
import 'package:zippy/features/auth/login/presentation/login_screen.dart';
import 'package:zippy/features/auth/add_phone/presentation/add_phone_screen.dart';
import 'package:zippy/features/auth/email/presentation/forgot_password_screen.dart';
import 'package:zippy/features/auth/email/presentation/register_screen.dart';
import 'package:zippy/features/category_details/presentation/category_details_screen.dart';
import 'package:zippy/core/common_widgets/nav_bar/presentation/nav_bar.dart';
import 'package:zippy/design_v2/home_v2_screen.dart';
import 'package:zippy/features/checkout/presentation/checkout_screen.dart';
import 'package:zippy/features/explore/presentation/explore_screen.dart';
import 'package:zippy/features/favourite/presentation/favourite_screen.dart';
import 'package:zippy/features/filter/presentation/filter_screen.dart';
import 'package:zippy/features/home_screen/presentation/price_store_screen.dart';
import 'package:zippy/features/home_screen/presentation/home_screen.dart';
import 'package:zippy/features/intro/presentation/slider/slider.dart';
import 'package:zippy/features/splash/presentation/zyppi_splash_screen.dart';
import 'package:zippy/core/theme/zyppi_tokens.dart';
import 'package:zippy/features/my_cart/presentation/my_cart_screen.dart';
import 'package:zippy/features/order_placed/presentation/order_placed_screen.dart';
import 'package:zippy/features/order_tracking/presentation/order_tracking_screen.dart';
import 'package:zippy/features/product_details/presentation/product_details_screen.dart';
import 'package:zippy/features/search/presentation/search_screen.dart';
import 'package:zippy/features/search_address/presentation/search_address_screen.dart';
import 'package:zippy/features/support_chat/presentation/support_chat_screen.dart';

/// Open whether signed in or not (e.g. the terms from the login screen).
/// `/addPhone` is shown both right after a first Google sign-in (not yet
/// marked signed in) and to a guest saving their account (already in).
const _publicRoutes = {'/legal', '/addPhone'};

const _unauthenticatedRoutes = {
  '/slider',
  '/loginScreen',
  '/register',
  '/forgotPassword',
};

class Routes {
  final ProviderContainer container;

  Routes(this.container);

  late final GoRouterRefreshListenable _refreshListenable =
      GoRouterRefreshListenable(container);

  String? _redirect(GoRouterState state) {
    // The splash picks Home or Onboarding itself when it ends.
    if (state.matchedLocation == '/launch') return null;

    if (_publicRoutes.contains(state.matchedLocation)) return null;

    // Design playground: dev builds only, never an auth bypass elsewhere.
    if (state.matchedLocation == '/design-v2' && Env.flavor == 'dev') {
      return null;
    }

    final token = container.read(sharedPreferenceProvider).authToken;
    final isLoggedIn = token != null && token.isNotEmpty;
    final isUnauthenticatedRoute = _unauthenticatedRoutes.contains(
      state.matchedLocation,
    );

    if (!isLoggedIn && !isUnauthenticatedRoute) return '/slider';
    if (isLoggedIn && isUnauthenticatedRoute) return '/navBar';

    return null;
  }

  Future<GoRouter> getRouter() async {
    await container.read(sharedPreferenceProvider.notifier).getLocalStorage();

    return GoRouter(
      initialLocation: '/launch',
      refreshListenable: _refreshListenable,
      redirect: (context, state) => _redirect(state),
      routes: <RouteBase>[
        GoRoute(
          path: '/launch',
          name: 'Launch',
          builder: (context, state) => const SplashRoute(),
        ),
        GoRoute(
          path: '/slider',
          name: 'Slider',
          pageBuilder: (context, state) => _fade(state, SliderScreen()),
        ),
        GoRoute(
          path: '/loginScreen',
          name: 'LoginScreen',
          builder: (context, state) => LoginScreen(),
        ),
        GoRoute(
          path: '/register',
          name: 'Register',
          builder: (context, state) => const RegisterScreen(),
        ),
        GoRoute(
          path: '/forgotPassword',
          name: 'ForgotPassword',
          builder: (context, state) => ForgotPasswordScreen(
            initialEmail: state.uri.queryParameters['email'],
          ),
        ),
        GoRoute(
          path: '/addPhone',
          name: 'AddPhone',
          builder: (context, state) => const AddPhoneScreen(),
        ),
        GoRoute(
          path: '/navBar',
          name: 'NavigationBar',
          pageBuilder: (context, state) {
            final index =
                int.tryParse(state.uri.queryParameters['index'] ?? '') ?? 0;
            return _fade(state, LegalGate(child: NavBar(initialIndex: index)));
          },
        ),
        GoRoute(
          path: '/seller',
          name: 'Seller',
          builder: withHomeFallback(
            (context, state) => SellerScreen(
              sellerId: state.uri.queryParameters['sellerId'] ?? '',
            ),
          ),
        ),
        GoRoute(
          path: '/legal',
          name: 'Legal',
          builder: (context, state) => LegalDocScreen(
            type: state.uri.queryParameters['type'] ?? LegalTypes.customerTerms,
          ),
        ),
        GoRoute(
          path: '/homeScreen',
          name: 'HomeScreen',
          builder: withHomeFallback((context, state) => HomeScreen()),
        ),
        GoRoute(
          path: '/exploreScreen',
          name: 'ExploreScreen',
          builder: withHomeFallback((context, state) => ExploreScreen()),
        ),
        GoRoute(
          path: '/productDetailsScreen',
          name: 'ProductDetailsScreen',
          builder: withHomeFallback((context, state) {
            final productId = state.uri.queryParameters['productId'] ?? '';
            return ProductDetailsScreen(
              productId: productId,
              heroTag: state.uri.queryParameters['hero'],
            );
          }),
        ),
        GoRoute(
          path: '/categoryDetailsScreen',
          name: 'CategoryDetailsScreen',
          builder: withHomeFallback((context, state) {
            final categoryId = state.uri.queryParameters['categoryId'] ?? '';
            return CategoryDetailsScreen(categoryId: categoryId);
          }),
        ),
        GoRoute(
          path: '/filterScreen',
          name: 'FilterScreen',
          builder: withHomeFallback(
            (context, state) => FilterScreen(
              categoryId: state.uri.queryParameters['categoryId'] ?? '',
            ),
          ),
        ),
        GoRoute(
          path: '/priceStore',
          name: 'PriceStore',
          builder: withHomeFallback(
            (context, state) => PriceStoreScreen(
              maxPaise:
                  int.tryParse(state.uri.queryParameters['max'] ?? '') ?? 9900,
            ),
          ),
        ),
        GoRoute(
          path: '/favouriteScreen',
          name: 'FavouriteScreen',
          builder: withHomeFallback((context, state) => FavouriteScreen()),
        ),
        GoRoute(
          path: '/myCartScreen',
          name: 'MyCartScreen',
          builder: withHomeFallback((context, state) => MyCartScreen()),
        ),
        GoRoute(
          path: '/accountScreen',
          name: 'AccountScreen',
          builder: withHomeFallback((context, state) => AccountScreen()),
        ),
        GoRoute(
          path: '/searchAddressScreen',
          name: 'SearchAddressScreen',
          builder: withHomeFallback((context, state) {
            // Missing extra (e.g. a deep link or a caller that forgot it)
            // must not crash the screen; default to "save a new address".
            final addLocation = state.extra as bool? ?? true;
            return SearchAddressScreen(addLocation: addLocation);
          }),
        ),
        GoRoute(
          path: '/guestUpgradeScreen',
          name: 'GuestUpgradeScreen',
          builder: withHomeFallback(
            (context, state) => const GuestUpgradeScreen(),
          ),
        ),
        GoRoute(
          path: '/walletScreen',
          name: 'WalletScreen',
          builder: withHomeFallback((context, state) => const WalletScreen()),
        ),
        GoRoute(
          path: '/reportProblem',
          name: 'ReportProblemScreen',
          builder: withHomeFallback(
            (context, state) => ReportProblemScreen(
              orderId: state.uri.queryParameters['orderId'] ?? '',
              chatId: state.uri.queryParameters['chatId'],
            ),
          ),
        ),
        GoRoute(
          path: '/paymentSettingsScreen',
          name: 'PaymentSettingsScreen',
          builder: withHomeFallback(
            (context, state) => const PaymentSettingsScreen(),
          ),
        ),
        GoRoute(
          path: '/notificationSettingsScreen',
          name: 'NotificationSettingsScreen',
          builder: withHomeFallback(
            (context, state) => const NotificationSettingsScreen(),
          ),
        ),
        GoRoute(
          path: '/notificationsScreen',
          name: 'NotificationsScreen',
          builder: withHomeFallback(
            (context, state) => const NotificationsScreen(),
          ),
        ),
        GoRoute(
          path: '/accountPrivacyScreen',
          name: 'AccountPrivacyScreen',
          builder: withHomeFallback(
            (context, state) => const AccountPrivacyScreen(),
          ),
        ),
        GoRoute(
          path: '/myAddressScreen',
          name: 'MyAddressScreen',
          builder: withHomeFallback((context, state) => MyAddressScreen()),
        ),
        GoRoute(
          path: '/yourOrderScreen',
          name: 'YourOrderScreen',
          builder: withHomeFallback((context, state) => YourOrderScreen()),
        ),
        GoRoute(
          path: '/editProfileScreen',
          name: 'EditProfileScreen',
          builder: withHomeFallback((context, state) => EditProfileScreen()),
        ),
        GoRoute(
          path: '/searchScreen',
          name: 'SearchScreen',
          builder: withHomeFallback((context, state) => SearchScreen()),
        ),
        GoRoute(
          path: '/checkoutScreen',
          name: 'CheckoutScreen',
          builder: withHomeFallback((context, state) => const CheckoutScreen()),
        ),
        GoRoute(
          path: '/orderPlacedScreen',
          name: 'OrderPlacedScreen',
          builder: withHomeFallback((context, state) {
            final orderId = state.uri.queryParameters['orderId'] ?? '';
            return OrderPlacedScreen(orderId: orderId);
          }),
        ),
        GoRoute(
          path: '/orderDetailsScreen',
          name: 'OrderDetailsScreen',
          builder: withHomeFallback(
            (context, state) => OrderDetailsScreen(
              orderId: state.uri.queryParameters['orderId'] ?? '',
            ),
          ),
        ),
        GoRoute(
          path: '/orderTrackingScreen',
          name: 'OrderTrackingScreen',
          builder: withHomeFallback((context, state) {
            final orderId = state.uri.queryParameters['orderId'] ?? '';
            return OrderTrackingScreen(orderId: orderId);
          }),
        ),
        GoRoute(
          path: '/supportChat',
          name: 'SupportChatScreen',
          builder: withHomeFallback(
            (context, state) => SupportChatScreen(
              orderId: state.uri.queryParameters['orderId'],
              draft: state.uri.queryParameters['draft'],
            ),
          ),
        ),
        if (Env.flavor == 'dev')
          GoRoute(
            path: '/design-v2',
            name: 'DesignV2Home',
            builder: (context, state) => const HomeV2Screen(),
          ),
      ],
    );
  }
}

/// Cross-fade in (used out of the launch screen, and after sign-in), or a
/// plain cut when the user has asked for reduced motion.
CustomTransitionPage<void> _fade(GoRouterState state, Widget child) =>
    CustomTransitionPage<void>(
      key: state.pageKey,
      child: child,
      transitionDuration: ZMotion.page,
      transitionsBuilder: (context, animation, _, child) => FadeTransition(
        opacity: MediaQuery.disableAnimationsOf(context)
            ? kAlwaysCompleteAnimation
            : CurvedAnimation(parent: animation, curve: ZMotion.standard),
        child: child,
      ),
    );
