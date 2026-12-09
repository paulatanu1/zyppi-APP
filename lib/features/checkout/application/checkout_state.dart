import 'package:freezed_annotation/freezed_annotation.dart';
import 'package:zippy/core/domain/address.dart';
import 'package:zippy/core/domain/delivery_slot.dart';

part 'checkout_state.freezed.dart';

@freezed
abstract class CheckoutState with _$CheckoutState {
  factory CheckoutState({
    @Default([]) List<Address> addresses,
    Address? selectedAddress,
    @Default([]) List<DeliverySlot> slots,
    DeliverySlot? selectedSlot,
    @Default('UPI') String paymentMethod,

    /// Spend the wallet balance on this order (on by default when there is
    /// one; docs/WALLET.md).
    @Default(true) bool useWallet,

    /// "No doorbell", "Leave at door"… (server keys; see
    /// DeliveryInstructionsCard).
    @Default(<String>[]) List<String> deliveryInstructions,
    @Default(true) bool loading,
    @Default(false) bool placingOrder,
    String? placedOrderId,
    String? error,
    String? paymentError,
  }) = _CheckoutState;
}
