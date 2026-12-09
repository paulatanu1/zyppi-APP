import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';

/// The instructions the server accepts (functions/src/customer/model.ts
/// DELIVERY_INSTRUCTIONS), with their icon and label key.
const deliveryInstructionOptions = [
  ('no_doorbell', Icons.notifications_off_outlined, 'instrNoDoorbell'),
  ('leave_at_door', Icons.door_front_door_outlined, 'instrLeaveAtDoor'),
  ('call_on_arrival', Icons.call_outlined, 'instrCallOnArrival'),
  ('pet_at_home', Icons.pets_outlined, 'instrPetAtHome'),
];

/// Translated label for a server instruction key (unknown keys: the key).
String deliveryInstructionLabel(String key) {
  for (final (k, _, label) in deliveryInstructionOptions) {
    if (k == key) return label.tr();
  }
  return key;
}

/// Checkout → "Delivery instructions": tap to switch each one on or off.
class DeliveryInstructionsCard extends StatelessWidget {
  const DeliveryInstructionsCard({
    super.key,
    required this.selected,
    required this.onToggle,
  });

  final List<String> selected;
  final ValueChanged<String> onToggle;

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    return Container(
      padding: const EdgeInsets.all(ZSpace.x4),
      decoration: z.card(),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('deliveryInstructions'.tr(), style: t.titleSmall),
          const SizedBox(height: ZSpace.x1),
          Text(
            'deliveryInstructionsHint'.tr(),
            style: t.bodySmall!.copyWith(color: z.ink2),
          ),
          const SizedBox(height: ZSpace.x3),
          Wrap(
            spacing: ZSpace.x2,
            runSpacing: ZSpace.x2,
            children: [
              for (final (key, icon, label) in deliveryInstructionOptions)
                FilterChip(
                  avatar: Icon(
                    icon,
                    size: 18,
                    color: selected.contains(key) ? z.brandText : z.ink2,
                  ),
                  label: Text(label.tr()),
                  selected: selected.contains(key),
                  showCheckmark: false,
                  selectedColor: z.brandSoft,
                  side: BorderSide(
                    color: selected.contains(key) ? z.brand : z.line2,
                  ),
                  onSelected: (_) => onToggle(key),
                ),
            ],
          ),
        ],
      ),
    );
  }
}
