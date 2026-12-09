import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:zippy/features/home_screen/widgets/add_new_address_row.dart';
import 'package:zippy/core/data/provider/addresses_provider.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/my_address/widgets/address_actions.dart';
import 'package:zippy/features/my_address/widgets/saved_address_row.dart';

/// docs/mockups/Location.dc.html's "SAVED ADDRESSES" section; "Add new
/// address" opens the map-pin picker (search_address_screen.dart).
class MyAddressScreen extends ConsumerWidget {
  const MyAddressScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final addressesAsync = ref.watch(addressesProvider);

    final z = context.z;
    return ZHeroScaffold(
      title: 'myAddress'.tr(),
      icon: Icons.location_on_outlined,
      trailing: addressesAsync.value == null
          ? null
          : ZHeroPill(
              icon: Icons.bookmark_outline_rounded,
              label: 'savedCount'.tr(args: ['${addressesAsync.value!.length}']),
            ),
      body: addressesAsync.when(
        // Keep the list on screen while an edit refreshes it.
        skipLoadingOnRefresh: true,
        skipLoadingOnReload: true,
        loading: () => ListView(
          padding: const EdgeInsets.all(ZSpace.screen),
          children: [
            for (var i = 0; i < 3; i++)
              const Padding(
                padding: EdgeInsets.only(bottom: ZSpace.x3),
                child: ZSkeleton(height: 76, radius: ZRadius.card),
              ),
          ],
        ),
        error: (error, stackTrace) => ListView(
          padding: const EdgeInsets.all(ZSpace.screen),
          children: [
            ZPageCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'somethingWentWrong'.tr(),
                    style: Theme.of(context).textTheme.bodyMedium!,
                  ),
                  TextButton(
                    onPressed: () => ref.invalidate(addressesProvider),
                    child: Text('retry'.tr()),
                  ),
                ],
              ),
            ),
          ],
        ),
        data: (addresses) => ListView(
          padding: const EdgeInsets.fromLTRB(
            ZSpace.screen,
            ZSpace.screen,
            ZSpace.screen,
            ZSpace.x8,
          ),
          children: [
            const ZPageCard(
              padding: EdgeInsets.symmetric(horizontal: ZSpace.x3),
              child: AddNewAddressRow(),
            ),
            const SizedBox(height: ZSpace.x4),
            Text(
              'yourSavedAddress'.tr(),
              style: Theme.of(context).textTheme.labelSmall!.copyWith(
                color: z.ink2,
                fontWeight: FontWeight.w800,
                letterSpacing: .8,
              ),
            ),
            const SizedBox(height: ZSpace.x3),
            if (addresses.isEmpty)
              ZPageCard(
                child: Text(
                  'noSavedAddresses'.tr(),
                  style: Theme.of(context).textTheme.bodyMedium!
                      .copyWith(color: z.ink2),
                ),
              )
            else
              for (final (i, address) in addresses.indexed) ...[
                if (i > 0) const SizedBox(height: ZSpace.x3),
                ZEntrance(
                  index: i,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: ZSpace.x3,
                      vertical: ZSpace.x1,
                    ),
                    decoration: z.card().copyWith(
                      border: address.isDefault
                          ? Border.all(color: z.brand, width: 1.5)
                          : null,
                    ),
                    child: SavedAddressRow(
                      address: address,
                      trailing: AddressActions(address: address),
                    ),
                  ),
                ),
              ],
          ],
        ),
      ),
    );
  }
}
