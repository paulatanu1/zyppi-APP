import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/common_widgets/google_sign_in_button.dart';
import 'package:zippy/core/legal/application/legal_providers.dart';
import 'package:zippy/core/legal/presentation/legal_consent_notice.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/core/utils/phone.dart';
import 'package:zippy/core/utils/snack_bar.dart';
import 'package:zippy/features/auth/email/data/email_auth_repository_impl.dart';
import 'package:zippy/features/auth/email/domain/email_auth_repository.dart';
import 'package:zippy/features/auth/google_sign_in/application/google_provider.dart';
import 'package:zippy/features/auth/guest/application/guest_provider.dart';
import 'package:zippy/features/auth/session/auth_session.dart';
import 'package:zippy/features/auth/widgets/auth_widgets.dart';

/// "Log in or sign up": Google first, then email and password, then
/// guest browsing. There is no phone-number sign-in; the number is
/// collected at sign-up (or right after a first Google sign-in).
class LoginScreen extends ConsumerStatefulWidget {
  const LoginScreen({super.key});

  @override
  ConsumerState<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends ConsumerState<LoginScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();
  String? _emailError, _passwordError, _formError;
  bool _busy = false;

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  /// Continuing past this screen accepts the terms, privacy and refund
  /// policy (the notice under the buttons says so). The legal gate
  /// records the acceptance right after sign-in.
  void _consent() => ref.read(legalAgreedAtLoginProvider.notifier).set(true);

  void _next(SignInResult? result) {
    if (result == SignInResult.needsPhone && mounted) {
      context.push('/addPhone');
    }
    // signedIn: the router's redirect goes to Home.
  }

  Future<void> _logIn() async {
    final email = _email.text.trim();
    setState(() {
      _emailError = isValidEmail(email) ? null : 'invalidEmail'.tr();
      _passwordError = _password.text.isEmpty ? 'passwordRequired'.tr() : null;
      _formError = null;
    });
    if (_emailError != null || _passwordError != null) return;
    _consent();
    FocusScope.of(context).unfocus();

    final session = ref.read(authSessionProvider);
    setState(() => _busy = true);
    try {
      final uid = await ref
          .read(emailAuthRepositoryProvider)
          .signIn(email: email, password: _password.text);
      _next(await session.complete(uid));
    } on EmailAuthFailure catch (e) {
      if (mounted) setState(() => _formError = e.messageKey.tr());
    } catch (e) {
      showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _google() async {
    _consent();
    _next(await ref.read(googleProvider.notifier).signIn());
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final googleLoading = ref.watch(googleProvider).loading == true;
    final guestLoading = ref.watch(guestProvider);

    return Scaffold(
      backgroundColor: z.themeBg,
      body: AutofillGroup(
        child: SingleChildScrollView(
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const AuthHeader(),
              Transform.translate(
                offset: const Offset(0, -26),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(
                    ZSpace.screen,
                    0,
                    ZSpace.screen,
                    ZSpace.x4,
                  ),
                  child: Container(
                    decoration: z.card(),
                    padding: const EdgeInsets.fromLTRB(
                      ZSpace.x5,
                      ZSpace.x5,
                      ZSpace.x5,
                      ZSpace.x4,
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Text('logInOrSignUp'.tr(), style: t.headlineSmall),
                        const SizedBox(height: ZSpace.x1),
                        Text(
                          'loginSubtitle'.tr(),
                          style: t.bodyLarge!.copyWith(color: z.ink2),
                        ),
                        const SizedBox(height: ZSpace.x5),
                        if (googleLoading)
                          const SizedBox(
                            height: ZSize.button,
                            child: Center(child: CircularProgressIndicator()),
                          )
                        else
                          GoogleSignInButton(action: _google),
                        const SizedBox(height: ZSpace.x4),
                        _OrDivider(label: 'orWithEmail'.tr()),
                        const SizedBox(height: ZSpace.x4),
                        AuthField(
                          fieldKey: const ValueKey('login-email'),
                          label: 'emailAddress'.tr(),
                          controller: _email,
                          hint: 'name@gmail.com',
                          error: _emailError,
                          keyboardType: TextInputType.emailAddress,
                          textInputAction: TextInputAction.next,
                          autofillHints: const [AutofillHints.email],
                        ),
                        const SizedBox(height: ZSpace.x3),
                        PasswordField(
                          controller: _password,
                          error: _passwordError,
                          onSubmitted: (_) => _logIn(),
                          trailingLabel: AuthLink(
                            label: 'forgotPasswordLink'.tr(),
                            onTap: () => context.push(
                              Uri(
                                path: '/forgotPassword',
                                queryParameters: {
                                  if (_email.text.trim().isNotEmpty)
                                    'email': _email.text.trim(),
                                },
                              ).toString(),
                            ),
                          ),
                        ),
                        if (_formError != null) ...[
                          const SizedBox(height: ZSpace.x2),
                          Text(
                            _formError!,
                            style: t.bodySmall!.copyWith(color: z.danger),
                          ),
                        ],
                        const SizedBox(height: ZSpace.x4),
                        BusyButton(
                          label: 'logIn'.tr(),
                          busy: _busy,
                          onPressed: _logIn,
                        ),
                        const SizedBox(height: ZSpace.x2),
                        Wrap(
                          alignment: WrapAlignment.center,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: [
                            Text(
                              'newToZyppi'.tr(),
                              style: t.bodyMedium!.copyWith(color: z.ink2),
                            ),
                            AuthLink(
                              label: 'createAccount'.tr(),
                              onTap: () => context.push('/register'),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
              ),
              Transform.translate(
                offset: const Offset(0, -26),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(
                    ZSpace.x5,
                    0,
                    ZSpace.x5,
                    ZSpace.x4,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Center(
                        child: guestLoading
                            ? const CircularProgressIndicator()
                            : TextButton(
                                onPressed: () {
                                  _consent();
                                  ref.read(guestProvider.notifier).signIn();
                                },
                                child: Text('continueAsGuest'.tr()),
                              ),
                      ),
                      const SizedBox(height: ZSpace.x2),
                      const LegalConsentNotice(),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The purple Login band (approved redesign, 2026-12): the Zyppi Z tile
/// in the middle with pulse rings, floating produce bubbles, a dashed
/// delivery route and a yellow "12 min delivery" tag. Rounded at the
/// bottom; the form card overlaps it. Loops stop after a few cycles and
/// everything is still when animations are off.
class AuthHeader extends StatefulWidget {
  const AuthHeader({super.key, this.height = 250});

  final double height;

  @override
  State<AuthHeader> createState() => _AuthHeaderState();
}

class _AuthHeaderState extends State<AuthHeader>
    with SingleTickerProviderStateMixin {
  bool _finished = false;
  late final AnimationController _c = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 2400),
  );

  /// (asset, left fraction, top fraction, size, phase)
  static const _bubbles = [
    ('assets/images/products/apple.png', .06, .18, 50.0, 0.0),
    ('assets/images/products/veg.png', .80, .14, 54.0, .3),
    ('assets/images/products/dairy.png', .02, .62, 46.0, .55),
    ('assets/images/products/bread.png', .84, .60, 46.0, .15),
    ('assets/images/products/juice.png', .22, .02, 38.0, .7),
    ('assets/images/products/oil.png', .70, .00, 38.0, .45),
    ('assets/images/products/basket.png', .24, .74, 40.0, .85),
  ];

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _c.stop();
    } else if (!_c.isAnimating && !_finished) {
      _c.repeat(count: 6).whenComplete(() => _finished = true);
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final top = MediaQuery.paddingOf(context).top;
    final canPop = Navigator.of(context).canPop();
    final still = MediaQuery.disableAnimationsOf(context);

    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light.copyWith(
        statusBarColor: Colors.transparent,
      ),
      child: Container(
        height: top + widget.height,
        padding: EdgeInsets.only(top: top),
        decoration: BoxDecoration(
          gradient: z.heroGradient,
          borderRadius: const BorderRadius.vertical(
            bottom: Radius.circular(28),
          ),
        ),
        clipBehavior: Clip.antiAlias,
        child: LayoutBuilder(
          builder: (context, box) {
            final w = box.maxWidth, h = box.maxHeight;
            final centre = Offset(w / 2, h * .52);
            return AnimatedBuilder(
              animation: _c,
              builder: (context, _) {
                final v = still || _finished ? 0.0 : _c.value;
                return Stack(
                  clipBehavior: Clip.none,
                  children: [
                    // Dashed route from the left edge to the tile.
                    Positioned.fill(
                      child: CustomPaint(
                        painter: _RoutePainter(
                          color: z.headerInk.withValues(alpha: .35),
                          to: centre,
                          phase: v,
                        ),
                      ),
                    ),
                    // Two pulse rings.
                    for (final p in const [0.0, .5])
                      _ring(centre, (v + p) % 1, z.headerInk),
                    for (final (img, x, y, s, ph) in _bubbles)
                      Positioned(
                        left: x * w,
                        top:
                            y * h +
                            (still
                                ? 0
                                : -6 *
                                      Curves.easeInOut.transform(
                                        ((v + ph) % 1) < .5
                                            ? ((v + ph) % 1) * 2
                                            : 2 - ((v + ph) % 1) * 2,
                                      )),
                        child: _Bubble(image: img, size: s),
                      ),
                    Positioned(
                      left: centre.dx - 48,
                      top: centre.dy - 48,
                      child: Container(
                        width: 96,
                        height: 96,
                        padding: const EdgeInsets.all(22),
                        decoration: BoxDecoration(
                          color: Colors.white,
                          borderRadius: ZRadius.all(27),
                          boxShadow: const [
                            BoxShadow(
                              color: Color(0x661E0050),
                              blurRadius: 40,
                              offset: Offset(0, 18),
                            ),
                          ],
                        ),
                        child: Image.asset(
                          'assets/brand/zyppi_mark.png',
                          semanticLabel: 'Zyppi',
                        ),
                      ),
                    ),
                    // "⚡ 12 min delivery" under the tile.
                    Positioned(
                      left: 0,
                      right: 0,
                      top: centre.dy + 62,
                      child: Center(
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: ZSpace.x3,
                            vertical: 6,
                          ),
                          decoration: BoxDecoration(
                            color: z.deal,
                            borderRadius: ZRadius.all(999),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                Icons.bolt_rounded,
                                size: 16,
                                color: z.dealInk,
                              ),
                              const SizedBox(width: 4),
                              Text(
                                'deliveryPromise'.tr(),
                                style: t.labelSmall!.copyWith(
                                  color: z.dealInk,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                    if (canPop)
                      Positioned(
                        left: ZSpace.screen,
                        top: ZSpace.x2,
                        child: ZHeroIconButton(
                          icon: Icons.chevron_left_rounded,
                          semanticLabel: 'back'.tr(),
                          onTap: () => Navigator.of(context).pop(),
                        ),
                      ),
                  ],
                );
              },
            );
          },
        ),
      ),
    );
  }

  Widget _ring(Offset c, double p, Color color) {
    final size = 96 + 90 * p;
    return Positioned(
      left: c.dx - size / 2,
      top: c.dy - size / 2,
      child: IgnorePointer(
        child: Container(
          width: size,
          height: size,
          decoration: BoxDecoration(
            borderRadius: ZRadius.all(27 + 20 * p),
            border: Border.all(
              color: color.withValues(alpha: .35 * (1 - p)),
              width: 2,
            ),
          ),
        ),
      ),
    );
  }
}

/// White circle holding one product photo.
class _Bubble extends StatelessWidget {
  const _Bubble({required this.image, required this.size});

  final String image;
  final double size;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      padding: EdgeInsets.all(size * .18),
      decoration: const BoxDecoration(
        color: Colors.white,
        shape: BoxShape.circle,
        boxShadow: [
          BoxShadow(
            color: Color(0x331E0050),
            blurRadius: 14,
            offset: Offset(0, 6),
          ),
        ],
      ),
      child: Image.asset(
        image,
        fit: BoxFit.contain,
        excludeFromSemantics: true,
      ),
    );
  }
}

/// Dashed curve from the band's left edge into the tile; the dashes flow
/// with [phase].
class _RoutePainter extends CustomPainter {
  _RoutePainter({required this.color, required this.to, required this.phase});

  final Color color;
  final Offset to;
  final double phase;

  @override
  void paint(Canvas canvas, Size size) {
    final path = Path()
      ..moveTo(0, size.height * .86)
      ..quadraticBezierTo(
        size.width * .18,
        size.height * .42,
        to.dx - 60,
        to.dy + 20,
      );
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.5
      ..strokeCap = StrokeCap.round;
    const dash = 8.0, gap = 7.0;
    for (final metric in path.computeMetrics()) {
      var d = -(phase * (dash + gap));
      while (d < metric.length) {
        final a = d.clamp(0.0, metric.length);
        final b = (d + dash).clamp(0.0, metric.length);
        if (b > a) canvas.drawPath(metric.extractPath(a, b), paint);
        d += dash + gap;
      }
    }
  }

  @override
  bool shouldRepaint(_RoutePainter old) =>
      old.phase != phase || old.color != color || old.to != to;
}

class _OrDivider extends StatelessWidget {
  const _OrDivider({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Row(
      children: [
        Expanded(child: Divider(color: z.line2)),
        // Flexible: at large text sizes the label wraps instead of
        // pushing the row wider than the screen.
        Flexible(
          flex: 3,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: ZSpace.x3),
            child: Text(
              label,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.labelMedium!
                  .copyWith(color: z.ink3),
            ),
          ),
        ),
        Expanded(child: Divider(color: z.line2)),
      ],
    );
  }
}
