import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/features/your_order/widgets/order_extras.dart';
import 'package:zippy/features/your_order/widgets/rate_sellers_card.dart';
import 'package:zippy/core/marketplace/domain/offer.dart';
import 'package:zippy/core/marketplace/presentation/sold_by.dart';
import 'package:zippy/core/common_widgets/catalog_image.dart';
import 'package:zippy/core/common_widgets/help_sheet.dart';
import 'package:zippy/core/common_widgets/price_tag.dart';
import 'package:zippy/core/common_widgets/section_card.dart';
import 'package:zippy/core/domain/order.dart';
import 'package:zippy/core/domain/order_status.dart';
import 'package:zippy/core/order/application/order_by_id_provider.dart';
import 'package:zippy/core/payments/presentation/payment_options.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:zippy/core/utils/address_label.dart';
import 'package:zippy/core/utils/order_id.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/your_order/application/reorder_action.dart';
import 'package:zippy/features/report_problem/presentation/claim_status_card.dart';

String orderStatusLabel(OrderStatus status) => switch (status) {
  OrderStatus.placed => 'orderStatusPlaced'.tr(),
  OrderStatus.packed => 'orderStatusPacked'.tr(),
  OrderStatus.outForDelivery => 'orderStatusOutForDelivery'.tr(),
  OrderStatus.delivered => 'orderStatusDelivered'.tr(),
  OrderStatus.cancelled => 'orderStatusCancelled'.tr(),
};

/// "Order info": items, bill, address and payment for one past order,
/// with Reorder / Track / Help.
class OrderDetailsScreen extends ConsumerWidget {
  final String orderId;

  const OrderDetailsScreen({super.key, required this.orderId});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final orderAsync = ref.watch(orderByIdProvider(orderId));
    final z = context.z;

    final order = orderAsync.value;
    return ZHeroScaffold(
      title: 'orderDetails'.tr(),
      overline: order == null ? null : '#${order.id}',
      art: order?.status == OrderStatus.delivered
          ? ZHeroArt(
              size: 56,
              background: z.surface,
              child: Container(
                width: 38,
                height: 38,
                decoration: BoxDecoration(color: z.ok, shape: BoxShape.circle),
                child: Icon(Icons.check_rounded, color: z.onBrand, size: 24),
              ),
            )
          : const ZHeroArt(icon: Icons.receipt_long_rounded, size: 56),
      trailing: TextButton.icon(
        style: TextButton.styleFrom(
          foregroundColor: z.headerInk,
          backgroundColor: z.headerInk.withValues(alpha: .16),
          shape: const StadiumBorder(),
        ),
        onPressed: () => showHelpSheet(context, orderId: order?.id),
        icon: const Icon(Icons.help_outline_rounded, size: 18),
        label: Text('help'.tr()),
      ),
      body: orderAsync.when(
        loading: () => ListView(
          padding: const EdgeInsets.all(ZSpace.screen),
          children: const [
            ZSkeleton(height: 72, radius: ZRadius.card),
            SizedBox(height: ZSpace.x3),
            ZSkeleton(height: 200, radius: ZRadius.card),
            SizedBox(height: ZSpace.x3),
            ZSkeleton(height: 160, radius: ZRadius.card),
          ],
        ),
        error: (_, _) => Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text('somethingWentWrong'.tr()),
              TextButton(
                onPressed: () => ref.invalidate(orderByIdProvider(orderId)),
                child: Text('retry'.tr()),
              ),
            ],
          ),
        ),
        data: (order) => order == null
            ? Center(child: Text('orderNotFound'.tr()))
            : _OrderDetailsBody(order: order),
      ),
    );
  }
}

class _OrderDetailsBody extends ConsumerWidget {
  final Order order;

  const _OrderDetailsBody({required this.order});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final z = context.z;
    final text = Theme.of(context).textTheme;
    final isActive =
        order.status == OrderStatus.placed ||
        order.status == OrderStatus.packed ||
        order.status == OrderStatus.outForDelivery;

    // Same look as the cart's BillDetails: muted label, bold value.
    Widget billRow(
      String label,
      int paise, {
      bool negative = false,
      bool freeWhenZero = false,
    }) {
      final free = freeWhenZero && paise == 0;
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: ZSpace.x1),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Text(
                label,
                style: text.bodyMedium!.copyWith(color: z.ink2),
              ),
            ),
            const SizedBox(width: ZSpace.x3),
            Text(
              free
                  ? 'free'.tr()
                  : '${negative ? '−' : ''}${PriceTag.format(paise)}',
              style: text.labelLarge!.copyWith(
                color: negative || free ? z.ok : null,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
      );
    }

    return ListView(
      padding: const EdgeInsets.all(ZSpace.screen),
      children: [
        SectionCard(
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('#${shortOrderId(order.id)}', style: text.titleMedium),
                    Text(
                      DateFormat.yMMMd(context.locale.toLanguageTag())
                          .add_jm()
                          .format(order.placedAt.toLocal()),
                      style: text.bodySmall,
                    ),
                  ],
                ),
              ),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: ZSpace.x3,
                  vertical: ZSpace.x1,
                ),
                decoration: BoxDecoration(
                  color: order.status == OrderStatus.cancelled
                      ? z.dangerSoft
                      : z.brandSoft,
                  borderRadius: ZRadius.all(ZRadius.badge),
                ),
                child: Text(
                  orderStatusLabel(order.status),
                  style: text.labelSmall?.copyWith(
                    color: order.status == OrderStatus.cancelled
                        ? z.danger
                        : z.brandText,
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: ZSpace.x3),
        SectionCard(
          title: 'itemCount'.plural(
            order.items.fold<int>(0, (sum, i) => sum + i.quantity),
          ),
          child: Column(
            children: [
              for (final item in order.items)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: ZSpace.x2),
                  child: Row(
                    children: [
                      Container(
                        width: 44,
                        height: 44,
                        clipBehavior: Clip.antiAlias,
                        decoration: BoxDecoration(
                          color: z.surface2,
                          borderRadius: ZRadius.all(ZRadius.control),
                        ),
                        child: item.image == null
                            ? Icon(
                                Icons.shopping_basket_outlined,
                                color: z.ink3,
                              )
                            : CatalogImage(
                                image: item.image,
                                fit: BoxFit.contain,
                              ),
                      ),
                      const SizedBox(width: ZSpace.x3),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(item.name, style: text.labelLarge),
                            Text(
                              '${item.unit} × ${item.quantity}',
                              style: text.bodySmall,
                            ),
                            // Outside sellers only: legacy and Zyppi lines
                            // have no seller to show.
                            if (item.sellerId case final sellerId?
                                when sellerId != zyppiSellerId)
                              SoldByLink(
                                sellerId: sellerId,
                                sellerName: item.sellerName ?? '',
                              ),
                          ],
                        ),
                      ),
                      Text(
                        PriceTag.format(item.pricePaise * item.quantity),
                        style: text.labelLarge,
                      ),
                    ],
                  ),
                ),
            ],
          ),
        ),
        if (order.status == OrderStatus.delivered) ...[
          const SizedBox(height: ZSpace.x3),
          RateOrderCard(order: order),
          const SizedBox(height: ZSpace.x3),
          InvoiceButton(orderId: order.id),
          const SizedBox(height: ZSpace.x3),
          ClaimStatusCard(order: order),
          const SizedBox(height: ZSpace.x3),
          RateSellersCard(orderId: order.id, items: order.items),
        ],
        const SizedBox(height: ZSpace.x3),
        SectionCard(
          title: 'billDetails'.tr(),
          child: Column(
            children: [
              billRow('itemTotal'.tr(), order.itemTotalPaise),
              billRow(
                'deliveryFee'.tr(),
                order.deliveryFeePaise,
                freeWhenZero: true,
              ),
              billRow(
                'handlingFee'.tr(),
                order.handlingFeePaise,
                freeWhenZero: true,
              ),
              if (order.tipPaise > 0) billRow('tipLabel'.tr(), order.tipPaise),
              if (order.discountPaise > 0)
                billRow('discount'.tr(), order.discountPaise, negative: true),
              const SizedBox(height: ZSpace.x2),
              Divider(color: z.line, height: 1),
              const SizedBox(height: ZSpace.x3),
              Row(
                children: [
                  Expanded(
                    child: Text('orderTotal'.tr(), style: text.titleMedium),
                  ),
                  Text(
                    PriceTag.format(order.totalPaise),
                    style: text.titleMedium,
                  ),
                ],
              ),
              if (order.walletPaise > 0) ...[
                billRow('paidFromWallet'.tr(), order.walletPaise),
                if (order.payablePaise case final rest? when rest > 0)
                  billRow(
                    order.paymentMethod == codPaymentMethod
                        ? 'cashOnDelivery'.tr()
                        : paymentMethodTitle(order.paymentMethod),
                    rest,
                  ),
              ],
              const SizedBox(height: ZSpace.x3),
              Align(
                alignment: Alignment.centerLeft,
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: ZSpace.x3,
                    vertical: ZSpace.x2,
                  ),
                  decoration: BoxDecoration(
                    color: z.surface2,
                    borderRadius: ZRadius.all(ZRadius.control),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(
                        order.paymentMethod == codPaymentMethod
                            ? Icons.payments_outlined
                            : Icons.check_circle_rounded,
                        size: 16,
                        color: order.paymentMethod == codPaymentMethod
                            ? z.ink2
                            : z.ok,
                      ),
                      const SizedBox(width: ZSpace.x2),
                      Flexible(
                        child: Text(
                          order.paymentMethod == codPaymentMethod
                              ? 'payOnDelivery'.tr()
                              : 'paidVia'.tr(
                                  args: [
                                    paymentMethodTitle(order.paymentMethod),
                                  ],
                                ),
                          style: text.labelMedium!.copyWith(color: z.ink2),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              if (order.removedItemNames.isNotEmpty) ...[
                const SizedBox(height: ZSpace.x2),
                RemovedItemsLine(
                  names: order.removedItemNames,
                  valuePaise: order.removedValuePaise,
                ),
              ],
              if (order.refundStatus case final status?) ...[
                const SizedBox(height: ZSpace.x2),
                RefundStatusLine(
                  status: status,
                  amountPaise: order.refundedPaise ?? 0,
                ),
              ],
            ],
          ),
        ),
        if (order.addressText != null) ...[
          const SizedBox(height: ZSpace.x3),
          SectionCard(
            title: 'deliverTo'.tr(),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (order.addressLabel != null)
                  Text(
                    addressLabelText(order.addressLabel!),
                    style: text.labelLarge,
                  ),
                Text(order.addressText!, style: text.bodyMedium),
              ],
            ),
          ),
        ],
        const SizedBox(height: ZSpace.x4),
        if (isActive)
          FilledButton(
            onPressed: () =>
                context.push('/orderTrackingScreen?orderId=${order.id}'),
            child: Text('trackOrder'.tr()),
          )
        else
          FilledButton(
            onPressed: () => reorder(context, ref, order),
            child: Text('reOrder'.tr()),
          ),
      ],
    );
  }
}

/// An online refund's progress, as the server mirrors it on the order
/// (functions/src/payments/refunds.ts): requesting / requested →
/// "on its way", succeeded → "refunded", failed → "contact support".
/// A shop couldn't supply some items: they were dropped and paid back.
class RemovedItemsLine extends StatelessWidget {
  const RemovedItemsLine({
    super.key,
    required this.names,
    required this.valuePaise,
  });

  final List<String> names;
  final int valuePaise;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(Icons.remove_shopping_cart_outlined, size: 18, color: z.warn),
        const SizedBox(width: ZSpace.x2),
        Expanded(
          child: Text(
            'itemsRemoved'.tr(
              args: [names.join(', '), PriceTag.format(valuePaise)],
            ),
            style: Theme.of(context).textTheme.bodySmall!
                .copyWith(color: z.ink2),
          ),
        ),
      ],
    );
  }
}

class RefundStatusLine extends StatelessWidget {
  const RefundStatusLine({
    super.key,
    required this.status,
    required this.amountPaise,
  });

  final String status;
  final int amountPaise;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final (key, color, icon) = switch (status) {
      'succeeded' => ('refundDone', z.ok, Icons.check_circle_outline_rounded),
      'failed' => ('refundFailed', z.danger, Icons.error_outline_rounded),
      _ => ('refundInProgress', z.ink2, Icons.schedule_rounded),
    };
    final amount = amountPaise > 0 ? PriceTag.format(amountPaise) : '';
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 18, color: color),
        const SizedBox(width: ZSpace.x2),
        Expanded(
          child: Text(
            key.tr(args: [amount]),
            style: Theme.of(context).textTheme.bodySmall!
                .copyWith(color: color),
          ),
        ),
      ],
    );
  }
}
