import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/core/widgets/z_motion.dart';

/// Purple hero + loading (skeleton) / error-with-retry / data for the
/// Account sub-screens, so each one gets all the async states CLAUDE.md
/// requires. The body sits on the lilac page and rides 22 pt up over the
/// hero's rounded edge (approved redesign, 2026-12).
class SettingsScaffold<T> extends StatelessWidget {
  final String title;
  final AsyncValue<T> async;
  final VoidCallback onRetry;
  final Widget Function(T data) builder;

  /// Hero art tile icon and the line under the title.
  final IconData? icon;
  final String? subtitle;

  /// Right side of the hero's top row (e.g. "Mark all read").
  final Widget? trailing;

  const SettingsScaffold({
    super.key,
    required this.title,
    required this.async,
    required this.onRetry,
    required this.builder,
    this.icon,
    this.subtitle,
    this.trailing,
  });

  @override
  Widget build(BuildContext context) {
    final z = context.z;

    final body = async.when(
      // Keep showing the last data while a save refreshes it.
      skipLoadingOnRefresh: true,
      skipLoadingOnReload: true,
      data: builder,
      loading: () => ListView(
        padding: const EdgeInsets.all(ZSpace.screen),
        children: const [
          ZSkeleton(height: 16, width: 220, radius: ZRadius.badge),
          SizedBox(height: ZSpace.x4),
          ZSkeleton(height: 72, radius: ZRadius.card),
          SizedBox(height: ZSpace.x3),
          ZSkeleton(height: 72, radius: ZRadius.card),
          SizedBox(height: ZSpace.x3),
          ZSkeleton(height: 72, radius: ZRadius.card),
        ],
      ),
      error: (_, _) => Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              'somethingWentWrong'.tr(),
              style: Theme.of(context).textTheme.bodyMedium,
            ),
            TextButton(onPressed: onRetry, child: Text('retry'.tr())),
          ],
        ),
      ),
    );
    return Scaffold(
      backgroundColor: z.themeBg,
      body: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          // Same compact band as ZHeroScaffold; the body starts under it
          // (no overlap, so scrolled rows can't slide into the band).
          ZHero(
            title: title,
            subtitle: subtitle,
            trailing: trailing,
            compact: true,
            bottomPadding: ZHero.compactBottomPadding,
            art: icon == null ? null : ZHeroArt(icon: icon, size: 56),
          ),
          Expanded(
            child: MediaQuery.removePadding(
              context: context,
              removeTop: true,
              child: body,
            ),
          ),
        ],
      ),
    );
  }
}
