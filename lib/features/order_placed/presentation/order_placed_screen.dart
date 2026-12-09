import 'dart:ui' as ui;

import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/order/application/order_by_id_provider.dart';
import 'package:zippy/core/payments/presentation/payment_options.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/address_label.dart';
import 'package:zippy/core/utils/order_id.dart';
import 'package:zippy/core/widgets/z_commerce.dart';
import 'package:zippy/core/widgets/z_motion.dart';

/// docs/screens/light/11-order-placed.png: green check, "Order placed!",
/// illustration, order ID / payment / address card, Track order and
/// Continue shopping.
class OrderPlacedScreen extends ConsumerWidget {
  final String orderId;

  const OrderPlacedScreen({super.key, required this.orderId});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final orderAsync = ref.watch(orderByIdProvider(orderId));
    final order = orderAsync.value;

    final still = MediaQuery.disableAnimationsOf(context);
    return Scaffold(
      body: AnnotatedRegion<SystemUiOverlayStyle>(
        value: SystemUiOverlayStyle.light.copyWith(
          statusBarColor: Colors.transparent,
        ),
        child: DecoratedBox(
          decoration: BoxDecoration(gradient: z.heroGradient),
          child: SafeArea(
            child: Column(
              children: [
                Expanded(
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.fromLTRB(
                      ZSpace.x5,
                      ZSpace.x6,
                      ZSpace.x5,
                      ZSpace.x4,
                    ),
                    child: Column(
                      children: [
                        ZEntrance(
                          index: 0,
                          child: TweenAnimationBuilder<double>(
                            tween: Tween(begin: still ? 1 : 0, end: 1),
                            duration: still
                                ? Duration.zero
                                : const Duration(milliseconds: 700),
                            curve: Curves.elasticOut,
                            builder: (context, v, child) => Transform.scale(
                              scale: .4 + .6 * v,
                              child: child,
                            ),
                            child: Container(
                              width: 128,
                              height: 128,
                              alignment: Alignment.center,
                              decoration: BoxDecoration(
                                color: z.surface,
                                shape: BoxShape.circle,
                                boxShadow: [
                                  BoxShadow(
                                    color: z.headerInk.withValues(alpha: .25),
                                    blurRadius: 0,
                                    spreadRadius: 10,
                                  ),
                                ],
                              ),
                              child: Container(
                                width: 88,
                                height: 88,
                                decoration: BoxDecoration(
                                  color: z.ok,
                                  shape: BoxShape.circle,
                                ),
                                child: Icon(
                                  Icons.check_rounded,
                                  color: z.onBrand,
                                  size: 48,
                                ),
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(height: ZSpace.x4),
                        ZEntrance(
                          index: 1,
                          child: Column(
                            children: [
                              Text(
                                'orderPlaced'.tr(),
                                textAlign: TextAlign.center,
                                style: t.headlineMedium!.copyWith(
                                  color: z.headerInk,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                              const SizedBox(height: ZSpace.x2),
                              Text(
                                order?.etaMinutes == null
                                    ? 'orderPlacedDescription'.tr()
                                    : 'orderPlacedArriving'.tr(
                                        args: ['${order!.etaMinutes}'],
                                      ),
                                textAlign: TextAlign.center,
                                style: t.bodyLarge!.copyWith(
                                  color: z.headerInk2,
                                ),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(height: ZSpace.x5),
                        ZEntrance(
                          index: 2,
                          child: Container(
                            width: double.infinity,
                            padding: const EdgeInsets.all(ZSpace.x4),
                            decoration: BoxDecoration(
                              color: z.headerInk.withValues(alpha: .12),
                              borderRadius: ZRadius.all(ZRadius.sheet),
                              border: Border.all(
                                color: z.headerInk.withValues(alpha: .2),
                              ),
                            ),
                            // A themed scooter carrying the Zyppi Z tile
                            // (white tile, brand-purple Z, as in the launch
                            // animation) instead of an off-palette picture.
                            child: ZLoop(
                              kind: ZLoopKind.bob,
                              repeats: 4,
                              child: ExcludeSemantics(
                                child: CustomPaint(
                                  size: const Size(220, 136),
                                  painter: _ScooterPainter(
                                    line: z.headerInk,
                                    tile: z.headerInk,
                                    mark: z.brand,
                                    wheel: z.header,
                                    markStyle: t.titleMedium!.copyWith(
                                      fontWeight: FontWeight.w800,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(height: ZSpace.x4),
                        ZEntrance(
                          index: 3,
                          child: _Details(
                            orderId: orderId,
                            loading: orderAsync.isLoading && order == null,
                            rows: order == null
                                ? null
                                : [
                                    (
                                      'orderId'.tr(),
                                      '#${shortOrderId(order.id)}',
                                    ),
                                    (
                                      order.paymentMethod == codPaymentMethod
                                          ? 'payOnDelivery'.tr()
                                          : 'paidVia'.tr(
                                              args: [
                                                paymentMethodTitle(
                                                  order.paymentMethod,
                                                ),
                                              ],
                                            ),
                                      rupees(order.totalPaise),
                                    ),
                                    (
                                      'deliverTo'.tr(),
                                      order.addressLabel != null
                                          ? addressLabelText(
                                              order.addressLabel!,
                                            )
                                          : (order.addressText ?? ''),
                                    ),
                                  ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(
                    ZSpace.x5,
                    0,
                    ZSpace.x5,
                    ZSpace.x4,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      FilledButton(
                        style: FilledButton.styleFrom(
                          minimumSize: const Size(0, ZSize.button),
                          backgroundColor: z.surface,
                          foregroundColor: z.brandText,
                        ),
                        onPressed: () =>
                            context.go('/orderTrackingScreen?orderId=$orderId'),
                        child: Text('trackOrder'.tr()),
                      ),
                      const SizedBox(height: ZSpace.x3),
                      OutlinedButton(
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, ZSize.button),
                          // The theme's outlined buttons are white; on the
                          // purple page this one is see-through.
                          backgroundColor: Colors.transparent,
                          foregroundColor: z.headerInk,
                          side: BorderSide(
                            color: z.headerInk.withValues(alpha: .5),
                            width: 1.5,
                          ),
                        ),
                        onPressed: () => context.go('/navBar'),
                        child: Text('continueShopping'.tr()),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Order ID · payment · address card. While loading: skeleton rows; if the
/// details failed to load: a retry (the order itself was placed).
class _Details extends ConsumerWidget {
  const _Details({
    required this.orderId,
    required this.loading,
    required this.rows,
  });

  final String orderId;
  final bool loading;
  final List<(String, String)>? rows;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    final rows = this.rows;

    Widget child;
    if (loading) {
      child = const Column(
        children: [
          ZSkeleton(height: 18),
          SizedBox(height: ZSpace.x4),
          ZSkeleton(height: 18),
          SizedBox(height: ZSpace.x4),
          ZSkeleton(height: 18),
        ],
      );
    } else if (rows == null) {
      child = Center(
        child: TextButton(
          onPressed: () => ref.invalidate(orderByIdProvider(orderId)),
          child: Text('loadOrderDetails'.tr()),
        ),
      );
    } else {
      child = Column(
        children: [
          for (var i = 0; i < rows.length; i++) ...[
            if (i > 0) Divider(height: ZSpace.x6, color: z.line),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Flexible(
                  child: Text(
                    rows[i].$1,
                    style: t.bodyMedium!.copyWith(color: z.ink2),
                  ),
                ),
                const SizedBox(width: ZSpace.x3),
                Expanded(
                  child: Text(
                    rows[i].$2,
                    textAlign: TextAlign.end,
                    style: t.labelLarge,
                  ),
                ),
              ],
            ),
          ],
        ],
      );
    }

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(ZSpace.x4),
      decoration: BoxDecoration(
        color: z.surface,
        borderRadius: ZRadius.all(ZRadius.card),
        boxShadow: z.cardShadow,
      ),
      child: child,
    );
  }
}

/// The delivery scooter of the redesign (review page, 2026-12) drawn in
/// theme colours: a rounded tile with the Z on the rack, frame and wheels
/// in [line], speed lines and a dashed road. Drawn on a 100×62 grid.
class _ScooterPainter extends CustomPainter {
  const _ScooterPainter({
    required this.line,
    required this.tile,
    required this.mark,
    required this.wheel,
    required this.markStyle,
  });

  final Color line, tile, mark, wheel;
  final TextStyle markStyle;

  @override
  void paint(Canvas canvas, Size size) {
    final k = size.height / 68;
    canvas
      ..save()
      ..translate((size.width - 100 * k) / 2 + 8 * k, 0)
      ..scale(k);

    final stroke = Paint()
      ..color = line
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;

    // Speed lines.
    final soft = Paint()
      ..color = line.withValues(alpha: .5)
      ..strokeWidth = 3
      ..strokeCap = StrokeCap.round;
    canvas
      ..drawLine(const Offset(-14, 22), const Offset(-2, 22), soft)
      ..drawLine(const Offset(-20, 32), const Offset(-6, 32), soft);

    // The Z tile on the rack.
    final box = RRect.fromRectAndRadius(
      const Rect.fromLTWH(4, 4, 34, 30),
      const Radius.circular(8),
    );
    canvas.drawRRect(box, Paint()..color = tile);
    final z = TextPainter(
      text: TextSpan(
        text: 'Z',
        style: markStyle.copyWith(color: mark, height: 1),
      ),
      textDirection: ui.TextDirection.ltr,
    )..layout();
    final zk = 18 / z.height;
    canvas
      ..save()
      ..translate(21, 19)
      ..scale(zk)
      ..translate(-z.width / 2, -z.height / 2);
    z.paint(canvas, Offset.zero);
    canvas.restore();
    z.dispose();

    // Frame and handlebar.
    canvas
      ..drawPath(
        Path()
          ..moveTo(22, 38)
          ..lineTo(66, 38)
          ..lineTo(74, 22)
          ..lineTo(84, 22),
        stroke,
      )
      ..drawPath(
        Path()
          ..moveTo(84, 22)
          ..lineTo(84, 12)
          ..lineTo(90, 12),
        stroke,
      );

    // Wheels.
    for (final c in const [Offset(22, 50), Offset(80, 50)]) {
      canvas
        ..drawCircle(c, 9, Paint()..color = wheel)
        ..drawCircle(c, 9, stroke);
    }

    // Dashed road under the wheels.
    final road = Paint()
      ..color = line.withValues(alpha: .35)
      ..strokeWidth = 2.5
      ..strokeCap = StrokeCap.round;
    for (var x = -16.0; x < 108; x += 14) {
      canvas.drawLine(Offset(x, 64), Offset(x + 7, 64), road);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_ScooterPainter old) =>
      old.line != line ||
      old.tile != tile ||
      old.mark != mark ||
      old.wheel != wheel ||
      old.markStyle != markStyle;
}
