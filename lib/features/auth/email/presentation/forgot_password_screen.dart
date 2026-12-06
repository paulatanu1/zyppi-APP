import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/phone.dart';
import 'package:zippy/core/utils/snack_bar.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/auth/email/data/email_auth_repository_impl.dart';
import 'package:zippy/features/auth/email/domain/email_auth_repository.dart';
import 'package:zippy/features/auth/widgets/auth_widgets.dart';

/// "Reset password": sends Firebase's reset email.
class ForgotPasswordScreen extends ConsumerStatefulWidget {
  const ForgotPasswordScreen({super.key, this.initialEmail});

  final String? initialEmail;

  @override
  ConsumerState<ForgotPasswordScreen> createState() =>
      _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends ConsumerState<ForgotPasswordScreen> {
  late final _email = TextEditingController(text: widget.initialEmail);
  String? _error;
  bool _busy = false, _sent = false;

  @override
  void dispose() {
    _email.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    if (!isValidEmail(_email.text)) {
      setState(() => _error = 'invalidEmail'.tr());
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _error = null;
      _busy = true;
    });
    try {
      await ref
          .read(emailAuthRepositoryProvider)
          .sendPasswordReset(_email.text);
      if (mounted) setState(() => _sent = true);
    } on EmailAuthFailure catch (e) {
      if (mounted) setState(() => _error = e.messageKey.tr());
    } catch (e) {
      showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final back = Wrap(
      alignment: WrapAlignment.center,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text('rememberedIt'.tr(), style: t.bodyMedium!.copyWith(color: z.ink2)),
        AuthLink(label: 'logIn'.tr(), onTap: () => context.pop()),
      ],
    );
    if (_sent) {
      return ZThemePage(
        hero: ZHero(
          title: 'checkInboxTitle'.tr(),
          subtitle: 'checkInboxBody'.tr(args: [_email.text.trim()]),
          art: const ZHeroArt(icon: Icons.mark_email_read_rounded),
        ),
        children: [
          ZPageCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    ZLoop(
                      kind: ZLoopKind.bob,
                      repeats: 4,
                      child: Container(
                        width: 44,
                        height: 44,
                        decoration: BoxDecoration(
                          color: z.okSoft,
                          borderRadius: ZRadius.all(ZRadius.control + 1),
                        ),
                        child: Icon(Icons.mail_rounded, color: z.ok),
                      ),
                    ),
                    const SizedBox(width: ZSpace.x3),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text('resetLinkSent'.tr(), style: t.labelLarge),
                          const SizedBox(height: ZSpace.x1),
                          Text(
                            'checkSpamHint'.tr(),
                            style: t.bodySmall!.copyWith(color: z.ink2),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: ZSpace.x4),
                FilledButton(
                  style: FilledButton.styleFrom(
                    minimumSize: const Size(0, ZSize.button),
                  ),
                  onPressed: () => context.pop(),
                  child: Text('backToLogin'.tr()),
                ),
                const SizedBox(height: ZSpace.x2),
                TextButton(
                  onPressed: _busy ? null : _send,
                  child: Text('resendLink'.tr()),
                ),
              ],
            ),
          ),
        ],
      );
    }
    return ZThemePage(
      hero: ZHero(
        title: 'resetPasswordTitle'.tr(),
        subtitle: 'forgotBody'.tr(),
        art: const ZHeroArt(icon: Icons.lock_reset_rounded),
      ),
      children: [
        ZPageCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              AuthField(
                label: 'emailAddress'.tr(),
                controller: _email,
                error: _error,
                keyboardType: TextInputType.emailAddress,
                textInputAction: TextInputAction.send,
                autofillHints: const [AutofillHints.email],
                onSubmitted: (_) => _send(),
              ),
              const SizedBox(height: ZSpace.x4),
              BusyButton(
                label: 'sendResetLink'.tr(),
                busy: _busy,
                onPressed: _send,
              ),
            ],
          ),
        ),
        // Phone sign-ups have no password to reset.
        ZPageCard(
          padding: const EdgeInsets.symmetric(
            horizontal: ZSpace.x4,
            vertical: ZSpace.x2,
          ),
          child: Row(
            children: [
              Icon(Icons.phone_iphone_rounded, color: z.brandText),
              const SizedBox(width: ZSpace.x3),
              Expanded(
                child: Text(
                  'signedUpWithMobile'.tr(),
                  style: t.bodyMedium!.copyWith(color: z.ink2),
                ),
              ),
              AuthLink(label: 'useOtp'.tr(), onTap: () => context.pop()),
            ],
          ),
        ),
        back,
      ],
    );
  }
}
