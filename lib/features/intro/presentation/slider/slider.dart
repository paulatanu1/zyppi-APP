import 'dart:math' as math;

import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';

/// One onboarding step: illustration, headline (prefix + brand-coloured
/// highlight), subtext and two floating chips. All strings are keys.
class _Step {
  const _Step({
    required this.image,
    required this.headlinePrefix,
    required this.headlineHighlight,
    required this.subtext,
    required this.topChip,
    required this.bottomChip,
  });

  final String image;
  final String headlinePrefix, headlineHighlight, subtext;
  final _ChipData topChip, bottomChip;
}

class _ChipData {
  const _ChipData(this.icon, this.label, {this.success = false});
  final IconData icon;
  final String label;

  /// Green tick-in-a-circle style (as "Fresh, quality checked" in the PNG).
  final bool success;
}

const _steps = [
  _Step(
    image: 'assets/images/Splash-1.png',
    headlinePrefix: 'onboardingHeadlinePrefix',
    headlineHighlight: 'onboardingHeadlineHighlight',
    subtext: 'onboardingSubtext',
    topChip: _ChipData(Icons.bolt_rounded, 'deliveryChipLabel'),
    bottomChip: _ChipData(
      Icons.check_rounded,
      'qualityChipLabel',
      success: true,
    ),
  ),
  _Step(
    image: 'assets/images/Splash-2.png',
    headlinePrefix: 'onboarding2HeadlinePrefix',
    headlineHighlight: 'onboarding2HeadlineHighlight',
    subtext: 'onboarding2Subtext',
    topChip: _ChipData(Icons.route_rounded, 'onboarding2Chip1'),
    bottomChip: _ChipData(
      Icons.support_agent_rounded,
      'onboarding2Chip2',
      success: true,
    ),
  ),
  _Step(
    image: 'assets/images/Splash-3.png',
    headlinePrefix: 'onboarding3HeadlinePrefix',
    headlineHighlight: 'onboarding3HeadlineHighlight',
    subtext: 'onboarding3Subtext',
    topChip: _ChipData(Icons.storefront_rounded, 'onboarding3Chip1'),
    bottomChip: _ChipData(Icons.payments_rounded, 'payCod', success: true),
  ),
];

/// docs/screens/light/01-onboarding.png, as a three-step carousel: logo +
/// Skip, a swipeable hero (the illustration and its chips move at different
/// speeds for depth), a headline + subtext that cross-fade per step, an
/// animated step indicator, "Get started" and a "Log in" link.
class SliderScreen extends StatefulWidget {
  const SliderScreen({super.key});

  @override
  State<SliderScreen> createState() => _SliderScreenState();
}

class _SliderScreenState extends State<SliderScreen> {
  final _pageController = PageController();
  int _currentPage = 0;

  @override
  void dispose() {
    _pageController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final text = Theme.of(context).textTheme;
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final step = _steps[_currentPage];

    return Scaffold(
      backgroundColor: z.themeBg,
      body: SafeArea(
        // Fills the screen normally; scrolls when large text doesn't fit.
        child: LayoutBuilder(
          builder: (context, constraints) => SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(
              ZSpace.x4,
              ZSpace.x4,
              ZSpace.x4,
              ZSpace.x6,
            ),
            child: ConstrainedBox(
              constraints: BoxConstraints(
                minHeight: constraints.maxHeight - ZSpace.x4 - ZSpace.x6,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      ZEntrance(
                        child: Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            const _Logo(),
                            TextButton(
                              onPressed: () => context.push('/loginScreen'),
                              child: Text(
                                'skip'.tr(),
                                style: text.labelLarge!.copyWith(color: z.ink2),
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: ZSpace.x3),
                      ZEntrance(
                        index: 1,
                        child: SizedBox(
                          // About half the screen, as in 01-onboarding.png.
                          height: (constraints.maxHeight * .5).clamp(
                            220.0,
                            440.0,
                          ),
                          child: PageView.builder(
                            controller: _pageController,
                            itemCount: _steps.length,
                            onPageChanged: (index) =>
                                setState(() => _currentPage = index),
                            itemBuilder: (context, index) => _Hero(
                              step: _steps[index],
                              index: index,
                              controller: _pageController,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(height: ZSpace.x6),
                      ZEntrance(
                        index: 2,
                        child: AnimatedSwitcher(
                          duration: reduceMotion ? Duration.zero : ZMotion.ui,
                          switchInCurve: ZMotion.standard,
                          switchOutCurve: ZMotion.standard,
                          layoutBuilder: (current, previous) => Stack(
                            alignment: Alignment.topLeft,
                            children: [...previous, ?current],
                          ),
                          transitionBuilder: (child, animation) =>
                              FadeTransition(
                                opacity: animation,
                                child: SlideTransition(
                                  position: Tween(
                                    begin: const Offset(0, .08),
                                    end: Offset.zero,
                                  ).animate(animation),
                                  child: child,
                                ),
                              ),
                          child: Column(
                            key: ValueKey(_currentPage),
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              // Text.rich follows the system text size
                              // (RichText doesn't); the 31 pt headline stops
                              // growing at 1.3× so the page fits.
                              MediaQuery.withClampedTextScaling(
                                maxScaleFactor: 1.3,
                                child: reduceMotion
                                    ? _headline(step, text, z)
                                    : _RisingHeadline(
                                        key: ValueKey('h$_currentPage'),
                                        prefix: step.headlinePrefix.tr(),
                                        highlight: step.headlineHighlight.tr(),
                                        style: text.displaySmall!.copyWith(
                                          color: z.ink,
                                        ),
                                        highlightColor: z.brandText,
                                      ),
                              ),
                              const SizedBox(height: ZSpace.x2),
                              Text(
                                step.subtext.tr(),
                                style: text.bodyLarge!.copyWith(color: z.ink2),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                  ZEntrance(
                    index: 3,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const SizedBox(height: ZSpace.x6),
                        Semantics(
                          label: '${_currentPage + 1} / ${_steps.length}',
                          child: Row(
                            children: [
                              for (var i = 0; i < _steps.length; i++) ...[
                                if (i > 0) const SizedBox(width: ZSpace.x1),
                                _ProgressDot(
                                  key: ValueKey('dot$i-${i == _currentPage}'),
                                  active: i == _currentPage,
                                  done: i < _currentPage,
                                ),
                              ],
                            ],
                          ),
                        ),
                        const SizedBox(height: ZSpace.x4),
                        SizedBox(
                          width: double.infinity,
                          height: ZSize.button,
                          child: ElevatedButton(
                            onPressed: _currentPage < _steps.length - 1
                                ? () => _pageController.nextPage(
                                    duration: reduceMotion
                                        ? const Duration(milliseconds: 1)
                                        : ZMotion.page,
                                    curve: ZMotion.standard,
                                  )
                                : () => context.push('/loginScreen'),
                            child: Text(
                              _currentPage < _steps.length - 1
                                  ? 'nextStep'.tr()
                                  : 'getStart'.tr(),
                            ),
                          ),
                        ),
                        const SizedBox(height: ZSpace.x2),
                        Center(
                          child: TextButton(
                            onPressed: () => context.push('/loginScreen'),
                            child: Text.rich(
                              TextSpan(
                                text: '${'alreadyHaveAccount'.tr()} ',
                                style: text.labelLarge!.copyWith(color: z.ink2),
                                children: [
                                  TextSpan(
                                    text: 'login'.tr(),
                                    style: TextStyle(color: z.brandText),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// The headline as one rich text (no motion, and what screen readers read).
Widget _headline(_Step step, TextTheme text, ZColors z) => Text.rich(
  TextSpan(
    children: [
      TextSpan(text: '${step.headlinePrefix.tr()} '),
      TextSpan(
        text: step.headlineHighlight.tr(),
        style: TextStyle(color: z.brandText),
      ),
    ],
  ),
  style: text.displaySmall!.copyWith(color: z.ink),
);

/// The headline rising word by word (the highlight as one piece).
class _RisingHeadline extends StatefulWidget {
  const _RisingHeadline({
    super.key,
    required this.prefix,
    required this.highlight,
    required this.style,
    required this.highlightColor,
  });

  final String prefix, highlight;
  final TextStyle style;
  final Color highlightColor;

  @override
  State<_RisingHeadline> createState() => _RisingHeadlineState();
}

class _RisingHeadlineState extends State<_RisingHeadline>
    with SingleTickerProviderStateMixin {
  late final List<String> _words = [
    ...widget.prefix.split(' ').where((w) => w.isNotEmpty),
  ];
  late final AnimationController _c = AnimationController(
    vsync: this,
    duration: Duration(milliseconds: 360 + 70 * (_words.length + 1)),
  )..forward();

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final n = _words.length + 1;
    final total = _c.duration!.inMilliseconds;
    Widget word(int i, String w, {Color? color}) {
      final start = (70 * i) / total, end = (70 * i + 360) / total;
      final a = CurvedAnimation(
        parent: _c,
        curve: Interval(start, end.clamp(0, 1), curve: ZMotion.emphasized),
      );
      return FadeTransition(
        opacity: a,
        child: SlideTransition(
          position: Tween(
            begin: const Offset(0, .6),
            end: Offset.zero,
          ).animate(a),
          child: Text(
            w,
            style: color == null
                ? widget.style
                : widget.style.copyWith(color: color),
          ),
        ),
      );
    }

    return Semantics(
      label: '${widget.prefix} ${widget.highlight}',
      excludeSemantics: true,
      child: Wrap(
        spacing: widget.style.fontSize! * .28,
        children: [
          for (var i = 0; i < _words.length; i++) word(i, _words[i]),
          word(n - 1, widget.highlight, color: widget.highlightColor),
        ],
      ),
    );
  }
}

/// Step dot: the current one stretches and fills left to right; earlier
/// ones stay filled.
class _ProgressDot extends StatelessWidget {
  const _ProgressDot({super.key, required this.active, required this.done});

  final bool active, done;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final reduce = MediaQuery.disableAnimationsOf(context);
    return AnimatedContainer(
      duration: reduce ? Duration.zero : ZMotion.ui,
      curve: ZMotion.emphasized,
      width: active ? 30 : 8,
      height: 8,
      decoration: BoxDecoration(
        color: done ? z.brand : z.brandSoft2,
        borderRadius: ZRadius.all(ZRadius.chip),
      ),
      clipBehavior: Clip.antiAlias,
      alignment: Alignment.centerLeft,
      child: active
          ? TweenAnimationBuilder<double>(
              tween: Tween(begin: reduce ? 1 : 0, end: 1),
              duration: reduce
                  ? Duration.zero
                  : const Duration(milliseconds: 900),
              curve: ZMotion.standard,
              builder: (context, v, _) => FractionallySizedBox(
                widthFactor: v,
                heightFactor: 1,
                child: ColoredBox(color: z.brand),
              ),
            )
          : null,
    );
  }
}

/// The illustration stage: a morphing lilac blob, a dashed orbit carrying
/// produce photos, twinkling sparkles, the illustration in a white circle
/// and one motion per step — a 12-minute ring (1), a rider travelling a
/// route to the pin (2), a "Quality checked" stamp (3). Still when
/// animations are off; loops stop after a few turns.
class _Stage extends StatefulWidget {
  const _Stage({required this.step, required this.index});

  final _Step step;
  final int index;

  @override
  State<_Stage> createState() => _StageState();
}

class _StageState extends State<_Stage> with TickerProviderStateMixin {
  /// Orbit + blob + sparkles (one slow loop).
  late final AnimationController _loop = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 18),
  );

  /// The step's own motion (plays once).
  late final AnimationController _once = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1400),
  );

  static const _orbit = [
    'assets/images/products/apple.png',
    'assets/images/products/dairy.png',
    'assets/images/products/veg.png',
    'assets/images/products/bread.png',
    'assets/images/products/juice.png',
    'assets/images/products/oil.png',
  ];

  bool get _still => MediaQuery.disableAnimationsOf(context);

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_still) {
      _loop.stop();
      _once.value = 1;
    } else {
      if (!_loop.isAnimating && _loop.value == 0) _loop.repeat(count: 3);
      if (_once.value == 0 && !_once.isAnimating) _once.forward();
    }
  }

  @override
  void dispose() {
    _loop.dispose();
    _once.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return LayoutBuilder(
      builder: (context, box) {
        final s = box.biggest.shortestSide;
        final c = Offset(box.maxWidth / 2, box.maxHeight / 2);
        final circle = s * .56, r = s * .44, bubble = s * .13;
        return AnimatedBuilder(
          animation: Listenable.merge([_loop, _once]),
          builder: (context, _) {
            final v = _loop.value, o = _once.value;
            final turn = v * 2 * math.pi;
            return Stack(
              clipBehavior: Clip.none,
              children: [
                // Morphing blob.
                Positioned(
                  left: c.dx - s * .48,
                  top: c.dy - s * .48,
                  child: Transform.rotate(
                    angle: turn / 3,
                    child: Container(
                      width: s * .96,
                      height: s * .96,
                      decoration: BoxDecoration(
                        color: z.brandSoft,
                        borderRadius: BorderRadius.only(
                          topLeft: Radius.circular(
                            s * (.42 + .08 * math.sin(turn)),
                          ),
                          topRight: Radius.circular(
                            s * (.30 + .08 * math.cos(turn)),
                          ),
                          bottomLeft: Radius.circular(
                            s * (.34 - .06 * math.cos(turn)),
                          ),
                          bottomRight: Radius.circular(
                            s * (.46 - .06 * math.sin(turn)),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                // Dashed orbit ring.
                Positioned.fill(
                  child: CustomPaint(
                    painter: _OrbitPainter(
                      centre: c,
                      radius: r,
                      color: z.brandText.withValues(alpha: .28),
                    ),
                  ),
                ),
                // Produce on the orbit (upright while it turns).
                for (var i = 0; i < _orbit.length; i++)
                  () {
                    final a = turn + i * 2 * math.pi / _orbit.length;
                    return Positioned(
                      left: c.dx + r * math.cos(a) - bubble / 2,
                      top: c.dy + r * math.sin(a) - bubble / 2,
                      child: _OrbitBubble(image: _orbit[i], size: bubble),
                    );
                  }(),
                // Sparkles.
                for (final (dx, dy, ph) in const [
                  (-.40, -.36, 0.0),
                  (.38, -.30, .33),
                  (.34, .40, .66),
                ])
                  Positioned(
                    left: c.dx + dx * s - 8,
                    top: c.dy + dy * s - 8,
                    child: Opacity(
                      opacity: _still
                          ? .8
                          : (.25 +
                                .75 *
                                    (.5 +
                                        .5 *
                                            math.sin(
                                              (v * 6 + ph) * 2 * math.pi,
                                            ))),
                      child: Icon(
                        Icons.auto_awesome_rounded,
                        size: 16,
                        color: z.brandText,
                      ),
                    ),
                  ),
                // Illustration in a white circle.
                Positioned(
                  left: c.dx - circle / 2,
                  top: c.dy - circle / 2,
                  child: Container(
                    width: circle,
                    height: circle,
                    padding: EdgeInsets.all(circle * .14),
                    decoration: BoxDecoration(
                      color: z.surface,
                      shape: BoxShape.circle,
                      boxShadow: z.cardShadow,
                    ),
                    child: ZLoop(
                      kind: ZLoopKind.bob,
                      repeats: 3,
                      child: Image.asset(
                        widget.step.image,
                        fit: BoxFit.contain,
                        excludeFromSemantics: true,
                      ),
                    ),
                  ),
                ),
                ..._extra(z, c, circle, o),
              ],
            );
          },
        );
      },
    );
  }

  /// The step's own motion, around the white circle.
  List<Widget> _extra(ZColors z, Offset c, double circle, double o) {
    final t = Theme.of(context).textTheme;
    switch (widget.index) {
      case 0:
        // A ring that draws itself around the circle, then "12 min".
        final d = circle + 14;
        return [
          Positioned(
            left: c.dx - d / 2,
            top: c.dy - d / 2,
            child: SizedBox.square(
              dimension: d,
              child: CircularProgressIndicator(
                value: Curves.easeOut.transform(o),
                strokeWidth: 4,
                strokeCap: StrokeCap.round,
                color: z.brand,
                backgroundColor: Colors.transparent,
              ),
            ),
          ),
        ];
      case 1:
        // A rider dot travelling a dashed route to the pin.
        final from = Offset(c.dx - circle * .62, c.dy + circle * .52);
        final to = Offset(c.dx + circle * .55, c.dy + circle * .40);
        final p = Offset.lerp(from, to, Curves.easeInOut.transform(o))!;
        return [
          Positioned.fill(
            child: CustomPaint(
              painter: _DashPainter(from: from, to: to, color: z.brandText),
            ),
          ),
          Positioned(
            left: to.dx - 12,
            top: to.dy - 26,
            child: Icon(Icons.location_on_rounded, size: 26, color: z.danger),
          ),
          Positioned(
            left: p.dx - 14,
            top: p.dy - 14,
            child: Container(
              width: 28,
              height: 28,
              decoration: BoxDecoration(
                color: z.brand,
                shape: BoxShape.circle,
                border: Border.all(color: z.surface, width: 3),
                boxShadow: z.softShadow,
              ),
              child: Icon(Icons.moped_rounded, size: 14, color: z.onBrand),
            ),
          ),
        ];
      default:
        // "Quality checked" stamp lands on the circle.
        final k = Curves.elasticOut.transform(o.clamp(0, 1));
        return [
          Positioned(
            left: c.dx + circle * .14,
            top: c.dy - circle * .62,
            child: Opacity(
              opacity: o.clamp(0, 1),
              child: Transform.rotate(
                angle: -.18,
                child: Transform.scale(
                  scale: 1.6 - .6 * k,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: ZSpace.x3,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: z.okSoft,
                      borderRadius: ZRadius.all(10),
                      border: Border.all(color: z.ok, width: 2),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.verified_rounded, size: 16, color: z.ok),
                        const SizedBox(width: 4),
                        Text(
                          'qualityChecked'.tr(),
                          style: t.labelSmall!.copyWith(
                            color: z.ok,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ];
    }
  }
}

class _OrbitBubble extends StatelessWidget {
  const _OrbitBubble({required this.image, required this.size});

  final String image;
  final double size;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      width: size,
      height: size,
      padding: EdgeInsets.all(size * .18),
      decoration: BoxDecoration(
        color: z.surface,
        shape: BoxShape.circle,
        boxShadow: z.softShadow,
      ),
      child: Image.asset(
        image,
        fit: BoxFit.contain,
        excludeFromSemantics: true,
      ),
    );
  }
}

class _OrbitPainter extends CustomPainter {
  _OrbitPainter({
    required this.centre,
    required this.radius,
    required this.color,
  });

  final Offset centre;
  final double radius;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6;
    const dashes = 48;
    for (var i = 0; i < dashes; i++) {
      final a = i * 2 * math.pi / dashes;
      canvas.drawArc(
        Rect.fromCircle(center: centre, radius: radius),
        a,
        math.pi / dashes,
        false,
        paint,
      );
    }
  }

  @override
  bool shouldRepaint(_OrbitPainter old) =>
      old.centre != centre || old.radius != radius || old.color != color;
}

class _DashPainter extends CustomPainter {
  _DashPainter({required this.from, required this.to, required this.color});

  final Offset from, to;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color.withValues(alpha: .5)
      ..strokeWidth = 2.5
      ..strokeCap = StrokeCap.round;
    final d = to - from;
    final len = d.distance;
    const dash = 7.0, gap = 6.0;
    for (var x = 0.0; x < len; x += dash + gap) {
      final a = from + d * (x / len);
      final b = from + d * (math.min(x + dash, len) / len);
      canvas.drawLine(a, b, paint);
    }
  }

  @override
  bool shouldRepaint(_DashPainter old) =>
      old.from != from || old.to != to || old.color != color;
}

/// The Z mark + "Zyppi" wordmark (the onboarding header).
class _Logo extends StatelessWidget {
  const _Logo();

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: 'Zyppi',
      excludeSemantics: true,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Image.asset('assets/brand/zyppi_mark.png', height: 28),
          const SizedBox(width: ZSpace.x2),
          Text(
            'Zyppi',
            style: Theme.of(context).textTheme.titleLarge!
                .copyWith(color: context.z.ink),
          ),
        ],
      ),
    );
  }
}

/// One page of the hero. While swiping, the illustration drifts slower than
/// the page and the chips faster, so the card reads as layered. Driven by
/// the user's finger, so it stays on with reduced motion.
class _Hero extends StatelessWidget {
  const _Hero({
    required this.step,
    required this.index,
    required this.controller,
  });

  final _Step step;
  final int index;
  final PageController controller;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        final page = controller.hasClients && controller.position.haveDimensions
            ? controller.page ?? index.toDouble()
            : index.toDouble();
        // -1 … 1: how far this page is from the centre.
        final delta = (page - index).clamp(-1.0, 1.0);
        final chipScale = 1 - .12 * delta.abs();

        return Stack(
          children: [
            Positioned.fill(
              child: Transform.translate(
                offset: Offset(delta * 90, 0),
                child: _Stage(step: step, index: index),
              ),
            ),
            Positioned(
              left: 14,
              top: 20,
              child: Transform.translate(
                offset: Offset(delta * -60, 0),
                child: Transform.scale(
                  scale: chipScale,
                  child: _FloatChip(data: step.topChip),
                ),
              ),
            ),
            Positioned(
              right: 14,
              bottom: 24,
              child: Transform.translate(
                offset: Offset(delta * -110, 0),
                child: Transform.scale(
                  scale: chipScale,
                  child: _FloatChip(data: step.bottomChip),
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}

class _FloatChip extends StatelessWidget {
  const _FloatChip({required this.data});

  final _ChipData data;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: ZSpace.x3,
        vertical: ZSpace.x2,
      ),
      decoration: BoxDecoration(
        color: z.surface,
        borderRadius: ZRadius.all(ZRadius.input),
        boxShadow: [
          BoxShadow(
            color: z.shadow,
            blurRadius: 16,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (data.success)
            Container(
              padding: const EdgeInsets.all(ZSpace.x1),
              decoration: BoxDecoration(
                color: z.okSoft,
                shape: BoxShape.circle,
              ),
              child: Icon(data.icon, size: 14, color: z.ok),
            )
          else
            Icon(data.icon, size: 18, color: z.brandText),
          const SizedBox(width: ZSpace.x1),
          Text(
            data.label.tr(),
            style: Theme.of(context).textTheme.labelLarge!
                .copyWith(color: z.ink),
          ),
        ],
      ),
    );
  }
}
