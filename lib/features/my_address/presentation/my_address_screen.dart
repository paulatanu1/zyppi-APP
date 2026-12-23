import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:zippy/core/widgets/z_hero.dart';
import 'package:zippy/core/theme/zyppi_theme.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:zippy/core/data/provider/addresses_provider.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/features/my_address/widgets/address_actions.dart';
import 'package:zippy/features/my_address/widgets/saved_address_row.dart';

/// docs/mockups/Location.dc.html's "SAVED ADDRESSES" section; "Add new
/// address" opens the map-pin picker (search_address_screen.dart). Saved
/// addresses sit in one card with dividers; the default one is marked by
/// its badge and purple tile (UI review 2026-12-23).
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
            const _AddAddressCard(),
            const SizedBox(height: ZSpace.x5),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: ZSpace.x1),
              child: Text(
                'savedAddressesCount'
                    .tr(args: ['${addresses.length}'])
                    .toUpperCase(),
                style: Theme.of(context).textTheme.labelSmall!.copyWith(
                  color: z.ink3,
                  fontWeight: FontWeight.w800,
                  letterSpacing: .8,
                ),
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
              ZEntrance(
                index: 0,
                child: Container(
                  padding: const EdgeInsets.symmetric(vertical: ZSpace.x1),
                  decoration: z.card(),
                  child: Column(
                    children: [
                      for (final (i, address) in addresses.indexed) ...[
                        if (i > 0)
                          Divider(
                            height: 1,
                            indent: ZSpace.x3 + 40 + ZSpace.x3,
                            color: z.line,
                          ),
                        Padding(
                          padding: const EdgeInsetsDirectional.only(
                            start: ZSpace.x3,
                            end: ZSpace.x1,
                            top: ZSpace.x1,
                            bottom: ZSpace.x1,
                          ),
                          child: SavedAddressRow(
                            address: address,
                            emphasiseDefault: true,
                            trailing: AddressActions(address: address),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// "Add new address" as one clean card: + tile, hint, chevron.
class _AddAddressCard extends StatelessWidget {
  const _AddAddressCard();

  @override
  Widget build(BuildContext context) {
    final z = context.z;
    final t = Theme.of(context).textTheme;
    return Semantics(
      button: true,
      child: ZPressable(
        onTap: () => context.pushNamed('SearchAddressScreen', extra: true),
        child: Container(
          padding: const EdgeInsets.all(ZSpace.x3),
          decoration: z.card(),
          child: Row(
            children: [
              Container(
                width: ZSize.touch,
                height: ZSize.touch,
                decoration: BoxDecoration(
                  color: z.brandSoft,
                  borderRadius: ZRadius.all(ZRadius.control),
                ),
                child: Icon(Icons.add_rounded, color: z.brandText),
              ),
              const SizedBox(width: ZSpace.x3),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'addNewAddress'.tr(),
                      style: t.bodyLarge!.copyWith(
                        color: z.brandText,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                    Text(
                      'pickSpotOnMap'.tr(),
                      style: t.bodySmall!.copyWith(color: z.ink3),
                    ),
                  ],
                ),
              ),
              Icon(Icons.chevron_right_rounded, color: z.brandText),
            ],
          ),
        ),
      ),
    );
  }
}
