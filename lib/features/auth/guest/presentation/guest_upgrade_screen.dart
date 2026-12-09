import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/common_widgets/google_sign_in_button.dart';
import 'package:zippy/core/data/profile_repository_impl.dart';
import 'package:zippy/core/data/provider/profile_provider.dart';
import 'package:zippy/core/data/provider/shared_preference_provider.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/phone.dart';
import 'package:zippy/core/utils/snack_bar.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/features/auth/guest/data/guest_upgrade_repository_impl.dart';
import 'package:zippy/features/auth/guest/domain/guest_upgrade_repository.dart';
import 'package:zippy/features/auth/widgets/auth_widgets.dart';

/// "Save your account": links Google or an email to the current guest,
/// keeping their orders, addresses and favourites. Then asks for the
/// mobile number if the account has none (it's needed to order).
class GuestUpgradeScreen extends ConsumerStatefulWidget {
  const GuestUpgradeScreen({super.key});

  @override
  ConsumerState<GuestUpgradeScreen> createState() => _GuestUpgradeScreenState();
}

class _GuestUpgradeScreenState extends ConsumerState<GuestUpgradeScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();
  bool _emailForm = false, _busy = false;
  String? _emailError, _passwordError;

  GuestUpgradeRepository get _repo => ref.read(guestUpgradeRepositoryProvider);

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  /// Runs [action], showing progress; maps the "already has an account"
  /// case to its own prompt.
  Future<bool> _run(Future<void> Function() action) async {
    setState(() => _busy = true);
    try {
      await action();
      return true;
    } on AccountAlreadyExists {
      if (mounted) await _offerSignIn();
      return false;
    } catch (error) {
      showError(error);
      return false;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _linkGoogle() async {
    var linked = false;
    await _run(() async => linked = await _repo.linkGoogle());
    if (linked && mounted) await _done();
  }

  Future<void> _linkEmail() async {
    setState(() {
      _emailError = isValidEmail(_email.text) ? null : 'invalidEmail'.tr();
      _passwordError = _password.text.length < minPasswordLength
          ? 'passwordTooShort'.tr()
          : null;
    });
    if (_emailError != null || _passwordError != null) return;
    FocusScope.of(context).unfocus();
    if (await _run(
          () => _repo.linkEmail(email: _email.text, password: _password.text),
        ) &&
        mounted) {
      await _done();
    }
  }

  Future<void> _done() async {
    final profile = await ref.read(profileRepositoryProvider).fetchProfile();
    if (!mounted) return;
    ref.invalidate(profileProvider); // isGuest → false
    // Ordering needs a number the rider can call.
    if ((profile.phone ?? '').isEmpty) await context.push('/addPhone');
    if (!mounted) return;
    showSuccessToast(message: 'accountSaved'.tr());
    context.pop();
  }

  /// The email/Google account already has its own Zyppi account. The
  /// guest's data can't be merged into it, so be clear before switching.
  Future<void> _offerSignIn() async {
    final switchAccount = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('accountExistsTitle'.tr()),
        content: Text('accountExistsBody'.tr()),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text('cancel'.tr()),
          ),
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, true),
            child: Text('signInInstead'.tr()),
          ),
        ],
      ),
    );
    if (switchAccount == true) {
      // Back to the login screen to sign in to that account.
      await ref.read(sharedPreferenceProvider.notifier).logOut();
    }
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final text = Theme.of(context).textTheme;

    return AutofillGroup(
      child: ZThemePage(
        hero: ZHero(
          title: 'saveAccount'.tr(),
          subtitle: 'saveAccountBody'.tr(),
          art: const ZHeroArt(icon: Icons.shield_outlined),
        ),
        children: [
          Container(
            padding: const EdgeInsets.all(ZSpace.x3),
            decoration: BoxDecoration(
              color: z.warnSoft,
              borderRadius: ZRadius.all(14),
              boxShadow: z.cardShadow,
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.person_outline_rounded, size: 20, color: z.warn),
                const SizedBox(width: ZSpace.x3),
                Expanded(
                  child: Text(
                    'guestHint'.tr(),
                    style: text.bodyMedium?.copyWith(
                      color: z.warn,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ],
            ),
          ),
          ZPageCard(
            title: 'saveAccountTitle'.tr(),
            padding: const EdgeInsets.fromLTRB(
              ZSpace.x4,
              ZSpace.x4,
              ZSpace.x4,
              ZSpace.x2,
            ),
            child: Column(
              children: [
                for (final (icon, key) in const [
                  (Icons.receipt_long_rounded, 'guestKeepsOrders'),
                  (Icons.location_on_outlined, 'guestKeepsAddresses'),
                  (Icons.favorite_border_rounded, 'guestKeepsFavourites'),
                  (Icons.local_offer_outlined, 'guestKeepsOffers'),
                ])
                  Padding(
                    padding: const EdgeInsets.only(bottom: ZSpace.x2),
                    child: Row(
                      children: [
                        Container(
                          width: 36,
                          height: 36,
                          decoration: BoxDecoration(
                            color: z.brandSoft,
                            borderRadius: ZRadius.all(ZRadius.control),
                          ),
                          child: Icon(icon, size: 19, color: z.brandText),
                        ),
                        const SizedBox(width: ZSpace.x3),
                        Expanded(child: Text(key.tr(), style: text.labelLarge)),
                        Icon(Icons.check_rounded, size: 20, color: z.ok),
                      ],
                    ),
                  ),
              ],
            ),
          ),
          ZPageCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                GoogleSignInButton(action: _busy ? () {} : _linkGoogle),
                const SizedBox(height: ZSpace.x3),
                if (!_emailForm)
                  OutlinedButton.icon(
                    style: OutlinedButton.styleFrom(
                      minimumSize: const Size(0, ZSize.button),
                    ),
                    onPressed: _busy
                        ? null
                        : () => setState(() => _emailForm = true),
                    icon: const Icon(Icons.mail_outline_rounded),
                    label: Text('useEmailInstead'.tr()),
                  )
                else ...[
                  AuthField(
                    label: 'emailAddress'.tr(),
                    controller: _email,
                    error: _emailError,
                    autofocus: true,
                    keyboardType: TextInputType.emailAddress,
                    textInputAction: TextInputAction.next,
                    autofillHints: const [AutofillHints.email],
                  ),
                  const SizedBox(height: ZSpace.x3),
                  PasswordField(
                    controller: _password,
                    newPassword: true,
                    error: _passwordError,
                    onChanged: (_) => setState(() {}),
                    onSubmitted: (_) => _linkEmail(),
                    trailingLabel: Text(
                      'passwordRule'.tr(),
                      style: text.labelSmall!.copyWith(color: z.ink3),
                    ),
                  ),
                  const SizedBox(height: ZSpace.x2),
                  PasswordStrengthMeter(password: _password.text),
                  const SizedBox(height: ZSpace.x4),
                  BusyButton(
                    label: 'saveAccount'.tr(),
                    busy: _busy,
                    onPressed: _linkEmail,
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}
