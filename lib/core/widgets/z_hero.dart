import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../theme/zyppi_theme.dart';
import 'z_motion.dart';

/// The purple hero band of the redesign (2026-12): a 170° purple gradient
/// with two slowly drifting soft blobs, rounded 28 at the bottom. Holds a
/// back button (+ optional [trailing]), an optional [overline], the
/// [title], an optional [subtitle] and an optional [art] tile on the right,
/// then an optional [bottom] (chips, a savings banner, a search bar…).
///
/// Use inside [ZThemePage], which lays the page's cards over the band's
/// lower edge on the lilac [ZColors.themeBg].
class ZHero extends StatelessWidget {
  const ZHero({
    super.key,
    required this.title,
    this.subtitle,
    this.overline,
    this.art,
    this.trailing,
    this.bottom,
    this.showBack = true,
    this.onBack,
    this.bottomPadding = 44,
    this.compact = false,
  });

  /// [bottomPadding] of the compact band.
  static const double compactBottomPadding = 22;

  final String title;
  final String? subtitle, overline;

  /// Usually a [ZHeroArt].
  final Widget? art;

  /// Right side of the top row (e.g. a [ZHeroPill] or icon button).
  final Widget? trailing;

  /// Below the title block, inside the band.
  final Widget? bottom;

  /// Back button; shown only when the route can pop (or [onBack] is set).
  final bool showBack;
  final VoidCallback? onBack;

  /// Space under the content; [ZThemePage] overlaps the first card by 22.
  final double bottomPadding;

  /// The shorter band of [ZHeroScaffold] and SettingsScaffold (list
  /// screens): smaller blobs, so they stay clear of the art tile, and the
  /// art centred on the title block.
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final canBack =
        showBack && (onBack != null || Navigator.of(context).canPop());
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light.copyWith(
        statusBarColor: Colors.transparent,
      ),
      child: Container(
        decoration: BoxDecoration(
          gradient: z.heroGradient,
          borderRadius: const BorderRadius.vertical(
            bottom: Radius.circular(28),
          ),
        ),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          children: [
            Positioned.fill(child: _HeroBlobs(compact: compact)),
            Padding(
              padding: EdgeInsets.fromLTRB(
                ZSpace.screen,
                MediaQuery.paddingOf(context).top + ZSpace.x2,
                ZSpace.screen,
                bottomPadding,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (canBack || trailing != null)
                    Row(
                      children: [
                        if (canBack)
                          ZHeroIconButton(
                            icon: Icons.chevron_left_rounded,
                            semanticLabel: MaterialLocalizations.of(context)
                                .backButtonTooltip,
                            onTap:
                                onBack ??
                                () => Navigator.of(context).maybePop(),
                          ),
                        const Spacer(),
                        ?trailing,
                      ],
                    ),
                  const SizedBox(height: ZSpace.x3),
                  Row(
                    crossAxisAlignment: compact
                        ? CrossAxisAlignment.center
                        : CrossAxisAlignment.end,
                    children: [
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            if (overline != null) ...[
                              Text(
                                overline!.toUpperCase(),
                                style: t.labelSmall!.copyWith(
                                  color: z.headerInk2,
                                  fontWeight: FontWeight.w800,
                                  letterSpacing: 1.1,
                                ),
                              ),
                              const SizedBox(height: 6),
                            ],
                            Semantics(
                              header: true,
                              child: Text(
                                title,
                                style: t.headlineSmall!.copyWith(
                                  color: z.headerInk,
                                  fontWeight: FontWeight.w800,
                                  fontSize: 26,
                                  height: 1.15,
                                  letterSpacing: -.5,
                                ),
                              ),
                            ),
                            if (subtitle != null) ...[
                              const SizedBox(height: 6),
                              Text(
                                subtitle!,
                                style: t.bodyMedium!.copyWith(
                                  color: z.headerInk2,
                                  fontWeight: FontWeight.w600,
                                  height: 1.45,
                                ),
                              ),
                            ],
                          ],
                        ),
                      ),
                      if (art != null) ...[
                        const SizedBox(width: ZSpace.x3),
                        art!,
                      ],
                    ],
                  ),
                  if (bottom != null) ...[
                    const SizedBox(height: ZSpace.x3),
                    bottom!,
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Two soft circles drifting inside the hero (still when animations are
/// off).
class _HeroBlobs extends StatefulWidget {
  const _HeroBlobs({this.compact = false});

  final bool compact;

  @override
  State<_HeroBlobs> createState() => _HeroBlobsState();
}

class _HeroBlobsState extends State<_HeroBlobs>
    with SingleTickerProviderStateMixin {
  bool _finished = false;

  late final AnimationController _c = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 10),
  );

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _c.stop();
    } else if (!_c.isAnimating && !_finished) {
      // A few slow drifts, then rest: an endless loop keeps the GPU busy
      // on screens people sit on (forms, checkout).
      _c.repeat(reverse: true, count: 4).whenComplete(() => _finished = true);
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final blob = context.z.heroBlob;
    return IgnorePointer(
      child: RepaintBoundary(
        child: AnimatedBuilder(
          animation: _c,
          builder: (context, _) {
            final v = Curves.easeInOut.transform(_c.value);
            // Compact: up in the corner, clear of the art tile and pill.
            final big = widget.compact ? 170.0 : 200.0;
            final small = widget.compact ? 120.0 : 140.0;
            return Stack(
              clipBehavior: Clip.none,
              children: [
                Positioned(
                  right: (widget.compact ? -80 : -70) + 18 * v,
                  top: (widget.compact ? -95 : -60) + 14 * v,
                  child: _circle(big, blob),
                ),
                Positioned(
                  left: (widget.compact ? -60 : -50) + 12 * (1 - v),
                  bottom: (widget.compact ? -75 : -60) + 10 * (1 - v),
                  child: _circle(small, blob.withValues(alpha: blob.a * .75)),
                ),
              ],
            );
          },
        ),
      ),
    );
  }

  Widget _circle(double size, Color color) => SizedBox.square(
    dimension: size,
    child: DecoratedBox(
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    ),
  );
}

/// 76×76 (or [size]) translucent tile with a white icon (or [child]),
/// bobbing gently.
class ZHeroArt extends StatelessWidget {
  const ZHeroArt({
    super.key,
    this.icon,
    this.child,
    this.background,
    this.size = 76,
  });

  /// 56 in the compact band.
  final double size;

  final IconData? icon;
  final Widget? child;

  /// Defaults to translucent white; pass a solid colour for a badge.
  final Color? background;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return ExcludeSemantics(
      child: ZLoop(
        kind: ZLoopKind.bob,
        repeats: 3,
        child: Container(
          width: size,
          height: size,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: background ?? z.headerInk.withValues(alpha: .14),
            borderRadius: ZRadius.all(size * 24 / 76),
            border: background == null
                ? Border.all(color: z.headerInk.withValues(alpha: .24))
                : null,
          ),
          child: child ?? Icon(icon, size: size * .45, color: z.headerInk),
        ),
      ),
    );
  }
}

/// 44×44 translucent icon button for the hero's top row.
class ZHeroIconButton extends StatelessWidget {
  const ZHeroIconButton({
    super.key,
    required this.icon,
    required this.onTap,
    this.semanticLabel,
  });

  final IconData icon;
  final VoidCallback onTap;
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Semantics(
      button: true,
      label: semanticLabel,
      excludeSemantics: true,
      child: ZPressable(
        onTap: onTap,
        child: Container(
          width: ZSize.touch,
          height: ZSize.touch,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: z.headerInk.withValues(alpha: .16),
            borderRadius: ZRadius.all(14),
          ),
          child: Icon(icon, color: z.headerInk, size: 26),
        ),
      ),
    );
  }
}

/// Small translucent pill on the hero ("3 saved", "12 min").
class ZHeroPill extends StatelessWidget {
  const ZHeroPill({super.key, required this.label, this.icon});

  final String label;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      height: 32,
      padding: const EdgeInsets.symmetric(horizontal: ZSpace.x3),
      decoration: BoxDecoration(
        color: z.headerInk.withValues(alpha: .16),
        borderRadius: ZRadius.all(999),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (icon != null) ...[
            Icon(icon, size: 16, color: z.headerInk),
            const SizedBox(width: 6),
          ],
          Text(
            label,
            maxLines: 1,
            style: Theme.of(context).textTheme.labelMedium!
                .copyWith(color: z.headerInk, fontWeight: FontWeight.w800),
          ),
        ],
      ),
    );
  }
}

/// Yellow banner inside the hero ("You're saving ₹50 on this order").
class ZHeroBanner extends StatelessWidget {
  const ZHeroBanner({super.key, required this.text, this.icon});

  final String text;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: ZSpace.x3, vertical: 10),
      decoration: BoxDecoration(color: z.deal, borderRadius: ZRadius.all(14)),
      child: Row(
        children: [
          Icon(icon ?? Icons.local_offer_rounded, size: 18, color: z.dealInk),
          const SizedBox(width: ZSpace.x2),
          Expanded(
            child: Text(
              text,
              style: Theme.of(context).textTheme.labelLarge!
                  .copyWith(color: z.dealInk, fontWeight: FontWeight.w700),
            ),
          ),
        ],
      ),
    );
  }
}

/// A page of the redesign: lilac [ZColors.themeBg] with a [ZHero] on top
/// and the [children] (usually white cards) overlapping its lower edge by
/// 22 pt. Scrolls as one; [bottomBar] stays pinned.
class ZThemePage extends StatelessWidget {
  const ZThemePage({
    super.key,
    required this.hero,
    required this.children,
    this.bottomBar,
    this.gap = ZSpace.x3,
    this.padding = const EdgeInsets.fromLTRB(
      ZSpace.screen,
      0,
      ZSpace.screen,
      ZSpace.x8,
    ),
    this.overlap = 22,
  });

  final Widget hero;
  final List<Widget> children;
  final Widget? bottomBar;
  final double gap;
  final EdgeInsets padding;

  /// How far the first card rides up over the hero.
  final double overlap;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Scaffold(
      backgroundColor: z.themeBg,
      body: CustomScrollView(
        slivers: [
          SliverToBoxAdapter(child: hero),
          SliverToBoxAdapter(
            child: Transform.translate(
              offset: Offset(0, -overlap),
              child: Padding(
                padding: padding,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (var i = 0; i < children.length; i++) ...[
                      if (i > 0) SizedBox(height: gap),
                      ZEntrance(index: i, child: children[i]),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
      bottomNavigationBar: bottomBar,
    );
  }
}

/// White rounded card that floats on the lilac page.
class ZPageCard extends StatelessWidget {
  const ZPageCard({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(ZSpace.x4),
    this.title,
  });

  final Widget child;
  final EdgeInsets padding;

  /// Optional heading inside the card, above [child].
  final String? title;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      decoration: z.card(),
      padding: padding,
      child: title == null
          ? child
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Semantics(
                  header: true,
                  child: Text(
                    title!,
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                ),
                const SizedBox(height: ZSpace.x3),
                child,
              ],
            ),
    );
  }
}

/// Like [ZThemePage] for screens that bring their own scrolling [body]
/// (a ListView, an async `when`, a RefreshIndicator): a compact [ZHero]
/// stays put and the body starts under it on the lilac page. The body
/// never rides up over the band: scrolled rows used to slide into it and
/// get cut off. Bodies bring their own top gap (usually [ZSpace.screen]).
class ZHeroScaffold extends StatelessWidget {
  const ZHeroScaffold({
    super.key,
    required this.title,
    required this.body,
    this.subtitle,
    this.overline,
    this.icon,
    this.art,
    this.trailing,
    this.heroBottom,
    this.bottomBar,
    this.floatingActionButton,
    this.onBack,
  });

  final String title;
  final String? subtitle, overline;

  /// Shorthand for `art: ZHeroArt(icon: icon)`.
  final IconData? icon;
  final Widget? art, trailing, heroBottom;
  final Widget body;
  final Widget? bottomBar, floatingActionButton;
  final VoidCallback? onBack;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: context.z.themeBg,
      bottomNavigationBar: bottomBar,
      floatingActionButton: floatingActionButton,
      body: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ZHero(
            title: title,
            subtitle: subtitle,
            overline: overline,
            trailing: trailing,
            bottom: heroBottom,
            onBack: onBack,
            compact: true,
            bottomPadding: ZHero.compactBottomPadding,
            art: art ?? (icon == null ? null : ZHeroArt(icon: icon, size: 56)),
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
