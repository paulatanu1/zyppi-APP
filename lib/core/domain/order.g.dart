// GENERATED CODE - DO NOT MODIFY BY HAND

part of 'order.dart';

// **************************************************************************
// JsonSerializableGenerator
// **************************************************************************

_Order _$OrderFromJson(Map<String, dynamic> json) => _Order(
  id: json['id'] as String,
  items: (json['items'] as List<dynamic>)
      .map((e) => OrderItem.fromJson(e as Map<String, dynamic>))
      .toList(),
  status: $enumDecode(_$OrderStatusEnumMap, json['status']),
  placedAt: DateTime.parse(json['placedAt'] as String),
  itemTotalPaise: (json['itemTotalPaise'] as num).toInt(),
  deliveryFeePaise: (json['deliveryFeePaise'] as num).toInt(),
  handlingFeePaise: (json['handlingFeePaise'] as num).toInt(),
  tipPaise: (json['tipPaise'] as num).toInt(),
  discountPaise: (json['discountPaise'] as num).toInt(),
  totalPaise: (json['totalPaise'] as num).toInt(),
  addressId: json['addressId'] as String?,
  paymentMethod: json['paymentMethod'] as String,
  addressLabel: json['addressLabel'] as String?,
  addressText: json['addressText'] as String?,
  riderName: json['riderName'] as String?,
  riderPhone: json['riderPhone'] as String?,
  etaMinutes: (json['etaMinutes'] as num?)?.toInt(),
  walletPaise: (json['walletPaise'] as num?)?.toInt() ?? 0,
  payablePaise: (json['payablePaise'] as num?)?.toInt(),
  deliveredAt: json['deliveredAt'] == null
      ? null
      : DateTime.parse(json['deliveredAt'] as String),
  openIssueId: json['openIssueId'] as String?,
  claimedQty:
      (json['claimedQty'] as Map<String, dynamic>?)?.map(
        (k, e) => MapEntry(k, (e as num).toInt()),
      ) ??
      const <String, int>{},
  replacementOf: json['replacementOf'] as String?,
  refundStatus: json['refundStatus'] as String?,
  refundedPaise: (json['refundedPaise'] as num?)?.toInt(),
  removedItemNames:
      (json['removedItemNames'] as List<dynamic>?)
          ?.map((e) => e as String)
          .toList() ??
      const <String>[],
  removedValuePaise: (json['removedValuePaise'] as num?)?.toInt() ?? 0,
  deliveryInstructions:
      (json['deliveryInstructions'] as List<dynamic>?)
          ?.map((e) => e as String)
          .toList() ??
      const <String>[],
  ratingStars: (json['ratingStars'] as num?)?.toInt(),
);

Map<String, dynamic> _$OrderToJson(_Order instance) => <String, dynamic>{
  'id': instance.id,
  'items': instance.items,
  'status': _$OrderStatusEnumMap[instance.status]!,
  'placedAt': instance.placedAt.toIso8601String(),
  'itemTotalPaise': instance.itemTotalPaise,
  'deliveryFeePaise': instance.deliveryFeePaise,
  'handlingFeePaise': instance.handlingFeePaise,
  'tipPaise': instance.tipPaise,
  'discountPaise': instance.discountPaise,
  'totalPaise': instance.totalPaise,
  'addressId': instance.addressId,
  'paymentMethod': instance.paymentMethod,
  'addressLabel': instance.addressLabel,
  'addressText': instance.addressText,
  'riderName': instance.riderName,
  'riderPhone': instance.riderPhone,
  'etaMinutes': instance.etaMinutes,
  'walletPaise': instance.walletPaise,
  'payablePaise': instance.payablePaise,
  'deliveredAt': instance.deliveredAt?.toIso8601String(),
  'openIssueId': instance.openIssueId,
  'claimedQty': instance.claimedQty,
  'replacementOf': instance.replacementOf,
  'refundStatus': instance.refundStatus,
  'refundedPaise': instance.refundedPaise,
  'removedItemNames': instance.removedItemNames,
  'removedValuePaise': instance.removedValuePaise,
  'deliveryInstructions': instance.deliveryInstructions,
  'ratingStars': instance.ratingStars,
};

const _$OrderStatusEnumMap = {
  OrderStatus.placed: 'placed',
  OrderStatus.packed: 'packed',
  OrderStatus.outForDelivery: 'outForDelivery',
  OrderStatus.delivered: 'delivered',
  OrderStatus.cancelled: 'cancelled',
};
