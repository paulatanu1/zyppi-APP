import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/data/profile_repository_impl.dart';
import 'package:zippy/core/data/provider/profile_provider.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/phone.dart';
import 'package:zippy/core/utils/snack_bar.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/features/auth/session/auth_session.dart';
import 'package:zippy/features/auth/widgets/auth_widgets.dart';

/// "One last step": the mobile number for an account that has none yet
/// (after a first Google sign-in, or an older account at checkout). Riders
/// call it, so ordering needs it. No OTP; checked as typed.
class AddPhoneScreen extends ConsumerStatefulWidget {
  const AddPhoneScreen({super.key});

  @override
  ConsumerState<AddPhoneScreen> createState() => _AddPhoneScreenState();
}

class _AddPhoneScreenState extends ConsumerState<AddPhoneScreen> {
  final _phone = TextEditingController();
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _phone.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final phone = toIndianE164(_phone.text);
    if (phone == null) {
      setState(() => _error = 'invalidPhone'.tr());
      return;
    }
    FocusScope.of(context).unfocus();
    final session = ref.read(authSessionProvider);
    final uid = ref.read(currentAccountProvider)?.uid;
    setState(() {
      _error = null;
      _busy = true;
    });
    try {
      await ref.read(profileRepositoryProvider).savePhone(phone);
      ref.invalidate(profileProvider);
      if (uid != null) await session.markSignedIn(uid);
      if (!mounted) return;
      if (context.canPop()) {
        context.pop(true);
      } else {
        context.go('/navBar');
      }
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
    final account = ref.watch(currentAccountProvider);
    final user = (name: account?.name ?? '', email: account?.email ?? '');
    final initial = (user.name.isNotEmpty ? user.name : user.email).characters
        .take(1)
        .toString()
        .toUpperCase();

    return ZThemePage(
      hero: ZHero(
        overline: 'stepOfTotal'.tr(args: ['2', '2']),
        title: 'addPhoneTitle'.tr(),
        subtitle: 'addPhoneBody'.tr(),
        art: const ZHeroArt(icon: Icons.phone_iphone_rounded),
        bottom: const _StepBar(done: 1, total: 2),
      ),
      children: [
        if (user.email.isNotEmpty || user.name.isNotEmpty)
          ZPageCard(
            padding: const EdgeInsets.all(ZSpace.x3),
            child: Row(
              children: [
                CircleAvatar(
                  radius: 22,
                  backgroundColor: z.brandSoft,
                  child: Text(
                    initial,
                    style: t.titleMedium!.copyWith(color: z.brandText),
                  ),
                ),
                const SizedBox(width: ZSpace.x3),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (user.name.isNotEmpty)
                        Text(user.name, style: t.labelLarge),
                      Text(
                        user.email,
                        style: t.bodySmall!.copyWith(color: z.ink3),
                      ),
                    ],
                  ),
                ),
                Icon(Icons.check_circle_rounded, color: z.ok, size: 22),
              ],
            ),
          ),
        ZPageCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              PhoneField(
                controller: _phone,
                autofocus: true,
                error: _error,
                helper: 'addPhoneHint'.tr(),
                onSubmitted: (_) => _save(),
                onChanged: (_) {
                  if (_error != null) setState(() => _error = null);
                },
              ),
              const SizedBox(height: ZSpace.x2),
              AuthReassurance(
                icon: Icons.bolt_rounded,
                title: 'riderCallsTitle'.tr(),
                body: 'riderCallsBody'.tr(),
              ),
              Divider(height: 1, color: z.line),
              AuthReassurance(
                icon: Icons.lock_outline_rounded,
                title: 'neverSharedTitle'.tr(),
                body: 'neverSharedBody'.tr(),
              ),
              const SizedBox(height: ZSpace.x4),
              BusyButton(
                label: 'continueLabel'.tr(),
                busy: _busy,
                onPressed: _save,
              ),
            ],
          ),
        ),
      ],
    );
  }
}

/// Two white segments in the hero: sign-in done, number next.
class _StepBar extends StatelessWidget {
  const _StepBar({required this.done, required this.total});

  final int done, total;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return ExcludeSemantics(
      child: Row(
        children: [
          for (var i = 0; i < total; i++) ...[
            if (i > 0) const SizedBox(width: 6),
            Expanded(
              child: Container(
                height: 6,
                decoration: BoxDecoration(
                  color: z.headerInk.withValues(
                    alpha: i < done ? 1 : (i == done ? .6 : .25),
                  ),
                  borderRadius: ZRadius.all(3),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
