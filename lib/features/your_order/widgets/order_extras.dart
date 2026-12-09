import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/core/domain/order.dart';
import 'package:zippy/core/extras/application/extras_providers.dart';
import 'package:zippy/core/order/application/order_by_id_provider.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/launch.dart';
import 'package:zippy/core/utils/snack_bar.dart';
import 'package:zippy/features/your_order/application/orders_provider.dart';

/// "How was your order?": 1–5 stars for a delivered order, sent once
/// (rateOrder); afterwards "Thanks! You rated it 4/5". [title] overrides
/// the heading (Home shows the order's date).
class RateOrderCard extends ConsumerStatefulWidget {
  const RateOrderCard({super.key, required this.order, this.title});

  final Order order;
  final String? title;

  @override
  ConsumerState<RateOrderCard> createState() => _RateOrderCardState();
}

class _RateOrderCardState extends ConsumerState<RateOrderCard> {
  int _stars = 0;
  int? _sent;
  bool _busy = false;

  Future<void> _send(int stars) async {
    setState(() {
      _stars = stars;
      _busy = true;
    });
    try {
      await ref
          .read(extrasRepositoryProvider)
          .rateOrder(widget.order.id, stars);
      if (!mounted) return;
      setState(() => _sent = stars);
      ref.invalidate(orderByIdProvider(widget.order.id));
      ref.invalidate(ordersProvider);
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
    final done = _sent ?? widget.order.ratingStars;
    return Container(
      padding: const EdgeInsets.all(ZSpace.x4),
      decoration: z.card(),
      child: Column(
        children: [
          Text(
            done != null
                ? 'ratedOrderThanks'.tr(args: ['$done'])
                : (widget.title ?? 'howWasYourOrder'.tr()),
            textAlign: TextAlign.center,
            style: t.titleSmall,
          ),
          const SizedBox(height: ZSpace.x2),
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              for (var i = 1; i <= 5; i++)
                Semantics(
                  button: done == null,
                  label: 'rateStars'.plural(i),
                  excludeSemantics: true,
                  child: IconButton(
                    onPressed: done != null || _busy ? null : () => _send(i),
                    iconSize: 34,
                    icon: Icon(
                      i <= (done ?? _stars)
                          ? Icons.star_rounded
                          : Icons.star_outline_rounded,
                      color: i <= (done ?? _stars) ? z.deal : z.line2,
                    ),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

/// Order details → "Invoice": opens the PDF (made by getInvoice).
class InvoiceButton extends ConsumerStatefulWidget {
  const InvoiceButton({super.key, required this.orderId});

  final String orderId;

  @override
  ConsumerState<InvoiceButton> createState() => _InvoiceButtonState();
}

class _InvoiceButtonState extends ConsumerState<InvoiceButton> {
  bool _busy = false;

  Future<void> _open() async {
    setState(() => _busy = true);
    try {
      final url = await ref
          .read(extrasRepositoryProvider)
          .invoiceUrl(widget.orderId);
      await openExternal(Uri.parse(url));
    } catch (e) {
      showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => OutlinedButton.icon(
    style: OutlinedButton.styleFrom(
      minimumSize: const Size.fromHeight(ZSize.button),
    ),
    onPressed: _busy ? null : _open,
    icon: _busy
        ? const SizedBox.square(
            dimension: 18,
            child: CircularProgressIndicator(strokeWidth: 2),
          )
        : const Icon(Icons.receipt_long_outlined),
    label: Text('downloadInvoice'.tr()),
  );
}
