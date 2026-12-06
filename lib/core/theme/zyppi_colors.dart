import 'package:flutter/material.dart';
import 'package:zippy/core/theme/zyppi_tokens.dart';

/// Zyppi colour tokens (design v2). Read them with `context.z`.
///
/// Every value here maps 1:1 to a CSS variable in docs/mockups/zyppi.css
/// (`--brand` → [brand], `--t-veg` → [tileVeg], …).
@immutable
class ZColors extends ThemeExtension<ZColors> {
  const ZColors({
    required this.bg,
    required this.surface,
    required this.surface2,
    required this.surface3,
    required this.line,
    required this.line2,
    required this.ink,
    required this.ink2,
    required this.ink3,
    required this.onBrand,
    required this.brand,
    required this.brandPress,
    required this.brandText,
    required this.brandSoft,
    required this.brandSoft2,
    required this.header,
    required this.headerInk,
    required this.headerInk2,
    required this.blue,
    required this.blueText,
    required this.blueSoft,
    required this.ok,
    required this.okSoft,
    required this.warn,
    required this.warnSoft,
    required this.danger,
    required this.dangerSoft,
    required this.deal,
    required this.dealInk,
    required this.tileFruit,
    required this.tileVeg,
    required this.tileDairy,
    required this.tileBakery,
    required this.tileMeat,
    required this.tileDrink,
    required this.tileOil,
    required this.tileAll,
    required this.mapBg,
    required this.mapRoad,
    required this.mapBlock,
    required this.mapPark,
    required this.mapWater,
    required this.shadow,
    required this.logo,
    required this.splashBg,
  });

  final Color bg, surface, surface2, surface3, line, line2;
  final Color ink, ink2, ink3, onBrand;
  final Color brand, brandPress, brandText, brandSoft, brandSoft2;
  final Color header, headerInk, headerInk2;
  final Color blue, blueText, blueSoft;
  final Color ok, okSoft, warn, warnSoft, danger, dangerSoft;
  final Color deal, dealInk;
  final Color tileFruit,
      tileVeg,
      tileDairy,
      tileBakery,
      tileMeat,
      tileDrink,
      tileOil,
      tileAll;
  final Color mapBg, mapRoad, mapBlock, mapPark, mapWater;
  final Color shadow;

  /// The Z mark's purple (#673AB7) and the launch screen's background.
  /// Since the purple redesign (2026-12) [brand] is the same purple.
  /// `splashBg` must match `flutter_native_splash` in pubspec.yaml.
  final Color logo, splashBg;

  /// Parses a data-driven colour such as a category's `colorHex`
  /// (ARGB hex, e.g. `FFF2E6D9`). Pass it through `zTileTint` for dark mode.
  /// Unset or malformed values (categories may have no colour) give
  /// [fallback], a neutral tile.
  static Color fromHex(
    String? argbHex, {
    Color fallback = const Color(0xFFF0EEE9),
  }) {
    final value = argbHex == null ? null : int.tryParse(argbHex, radix: 16);
    return value == null ? fallback : Color(value);
  }

  static const light = ZColors(
    bg: Color(0xFFF6F5F2),
    surface: Color(0xFFFFFFFF),
    surface2: Color(0xFFF0EEE9),
    surface3: Color(0xFFE8E5DF),
    line: Color(0xFFE4E1DA),
    line2: Color(0xFFD6D2C9),
    ink: Color(0xFF141519),
    ink2: Color(0xFF55585F),
    ink3: Color(0xFF83868D),
    onBrand: Color(0xFFFFFFFF),
    brand: Color(0xFF673AB7),
    brandPress: Color(0xFF5B33A8),
    brandText: Color(0xFF5E35B1),
    brandSoft: Color(0xFFEDE7F6),
    brandSoft2: Color(0xFFDCCFF1),
    header: Color(0xFF673AB7),
    headerInk: Color(0xFFFFFFFF),
    headerInk2: Color(0xFFE6DCF7),
    blue: Color(0xFF2443D6),
    blueText: Color(0xFF2443D6),
    blueSoft: Color(0xFFE7EBFD),
    ok: Color(0xFF138A4A),
    okSoft: Color(0xFFE2F4E9),
    warn: Color(0xFF9A5B00),
    warnSoft: Color(0xFFFFF1CF),
    danger: Color(0xFFC2263A),
    dangerSoft: Color(0xFFFDE8EA),
    deal: Color(0xFFFFC83D),
    dealInk: Color(0xFF3B2A00),
    tileFruit: Color(0xFFFFF0E6),
    tileVeg: Color(0xFFEAF6E4),
    tileDairy: Color(0xFFEAF1FC),
    tileBakery: Color(0xFFFBF0E2),
    tileMeat: Color(0xFFFDEBEA),
    tileDrink: Color(0xFFF1ECFB),
    tileOil: Color(0xFFFFF6D9),
    tileAll: Color(0xFFEEF0EA),
    mapBg: Color(0xFFECEAE4),
    mapRoad: Color(0xFFFFFFFF),
    mapBlock: Color(0xFFE2DFD8),
    mapPark: Color(0xFFD9EDD2),
    mapWater: Color(0xFFCFE3F5),
    shadow: Color(0x14141519),
    logo: Color(0xFF673AB7),
    splashBg: Color(0xFF673AB7),
  );

  static const dark = ZColors(
    bg: Color(0xFF0D0E11),
    // Dark B ("depth"): cards a step lighter than the page.
    surface: Color(0xFF1A1B21),
    surface2: Color(0xFF1E2026),
    surface3: Color(0xFF272930),
    line: Color(0xFF2A2C33),
    line2: Color(0xFF383B43),
    ink: Color(0xFFF2F2F4),
    ink2: Color(0xFFA8AAB2),
    ink3: Color(0xFF787B84),
    onBrand: Color(0xFFFFFFFF),
    brand: Color(0xFF7E57C2),
    brandPress: Color(0xFF6A46AE),
    brandText: Color(0xFFB39DDB),
    brandSoft: Color(0xFF2A1F3D),
    brandSoft2: Color(0xFF3A2B55),
    header: Color(0xFF1A1226),
    headerInk: Color(0xFFF2F2F4),
    headerInk2: Color(0xFFC9B8EA),
    blue: Color(0xFF4865F0),
    blueText: Color(0xFF97A9FF),
    blueSoft: Color(0xFF1A2150),
    ok: Color(0xFF3FD27F),
    okSoft: Color(0xFF0F2E1D),
    warn: Color(0xFFF6B73C),
    warnSoft: Color(0xFF33270A),
    danger: Color(0xFFFF6B7D),
    dangerSoft: Color(0xFF3A1218),
    deal: Color(0xFFFFC83D),
    dealInk: Color(0xFF3B2A00),
    tileFruit: Color(0xFF2A1E17),
    tileVeg: Color(0xFF18261A),
    tileDairy: Color(0xFF17202E),
    tileBakery: Color(0xFF2A2216),
    tileMeat: Color(0xFF2C1A1B),
    tileDrink: Color(0xFF211B2E),
    tileOil: Color(0xFF2B2612),
    tileAll: Color(0xFF1E2026),
    mapBg: Color(0xFF15171C),
    mapRoad: Color(0xFF2A2D35),
    mapBlock: Color(0xFF1C1E24),
    mapPark: Color(0xFF16261B),
    mapWater: Color(0xFF14243A),
    shadow: Color(0x8C000000),
    // Lighter tint so the tagline reads on near-black.
    logo: Color(0xFFB39DDB),
    splashBg: Color(0xFF673AB7),
  );

  /// Card/sheet shadow used by floating elements (cart bar, map buttons).
  List<BoxShadow> get elevation => [
    BoxShadow(color: shadow, blurRadius: 24, offset: const Offset(0, 8)),
  ];

  /// The dark set (its page colour is near-black).
  bool get isDark => bg.computeLuminance() < 0.1;

  /// Floating Cards: what lifts a borderless card off the page.
  List<BoxShadow> get cardShadow => [
    BoxShadow(
      color: shadow,
      blurRadius: isDark ? 26 : 18,
      offset: Offset(0, isDark ? 10 : 6),
    ),
    BoxShadow(color: shadow, blurRadius: 2, offset: const Offset(0, 1)),
  ];

  /// The upward shadow of bars pinned to the bottom (nav bar, checkout
  /// bars, chat composer) instead of a divider line.
  List<BoxShadow> get barShadow => [
    BoxShadow(
      color: shadow,
      blurRadius: isDark ? 24 : 18,
      offset: const Offset(0, -6),
    ),
  ];

  /// A smaller lift for chips, tiles and other small floating controls.
  List<BoxShadow> get softShadow => [
    BoxShadow(color: shadow, blurRadius: 8, offset: const Offset(0, 2)),
  ];

  /// The standard card: surface, radius 22, no border, [cardShadow].
  BoxDecoration card({Color? color, double radius = ZRadius.card}) =>
      BoxDecoration(
        color: color ?? surface,
        borderRadius: ZRadius.all(radius),
        boxShadow: cardShadow,
      );

  /// The header band's fill (home, login, account), painted by
  /// `ZHeaderFill`: light runs a left-to-right brand sheen (so stacked
  /// pieces of the band line up with no seam); dark (Dark B) is a purple
  /// glow from the top-left that fades into [headerGlowBase].
  List<Color> get headerSheen => isDark
      ? const [Color(0xFF2A1F3D), Color(0xFF1A1226)]
      : const [Color(0xFF673AB7), Color(0xFF5B33A8), Color(0xFF4A2A9A)];

  /// What the dark glow fades to; also the flat fill below it.
  Color get headerGlowBase =>
      isDark ? const Color(0xFF1A1226) : const Color(0xFF5B33A8);

  /// The glow under the header band in dark mode (none in light).
  List<BoxShadow> get headerShadow => isDark
      ? const [
          BoxShadow(
            color: Color(0x387E57C2),
            blurRadius: 34,
            offset: Offset(0, 14),
          ),
        ]
      : const [];

  /// The lilac page behind purple-header screens (sign-in, checkout,
  /// orders, account sub-screens): content cards sit on it.
  Color get themeBg =>
      isDark ? const Color(0xFF110D18) : const Color(0xFFF3EEFB);

  /// The purple hero band's fill (170°, top-left to bottom-right).
  LinearGradient get heroGradient => LinearGradient(
    begin: const Alignment(-0.17, -1),
    end: const Alignment(0.17, 1),
    colors: isDark
        ? const [Color(0xFF1A1226), Color(0xFF221838), Color(0xFF2A1F3D)]
        : const [Color(0xFF673AB7), Color(0xFF5B33A8), Color(0xFF4A2A9A)],
    stops: const [0, 0.6, 1],
  );

  /// Soft white blobs that drift inside the hero band.
  Color get heroBlob =>
      isDark ? const Color(0x1AB39DDB) : const Color(0x24FFFFFF);

  @override
  ZColors copyWith() => this;

  @override
  ZColors lerp(ThemeExtension<ZColors>? other, double t) {
    if (other is! ZColors) return this;
    Color l(Color a, Color b) => Color.lerp(a, b, t)!;
    return ZColors(
      bg: l(bg, other.bg),
      surface: l(surface, other.surface),
      surface2: l(surface2, other.surface2),
      surface3: l(surface3, other.surface3),
      line: l(line, other.line),
      line2: l(line2, other.line2),
      ink: l(ink, other.ink),
      ink2: l(ink2, other.ink2),
      ink3: l(ink3, other.ink3),
      onBrand: l(onBrand, other.onBrand),
      brand: l(brand, other.brand),
      brandPress: l(brandPress, other.brandPress),
      brandText: l(brandText, other.brandText),
      brandSoft: l(brandSoft, other.brandSoft),
      brandSoft2: l(brandSoft2, other.brandSoft2),
      header: l(header, other.header),
      headerInk: l(headerInk, other.headerInk),
      headerInk2: l(headerInk2, other.headerInk2),
      blue: l(blue, other.blue),
      blueText: l(blueText, other.blueText),
      blueSoft: l(blueSoft, other.blueSoft),
      ok: l(ok, other.ok),
      okSoft: l(okSoft, other.okSoft),
      warn: l(warn, other.warn),
      warnSoft: l(warnSoft, other.warnSoft),
      danger: l(danger, other.danger),
      dangerSoft: l(dangerSoft, other.dangerSoft),
      deal: l(deal, other.deal),
      dealInk: l(dealInk, other.dealInk),
      tileFruit: l(tileFruit, other.tileFruit),
      tileVeg: l(tileVeg, other.tileVeg),
      tileDairy: l(tileDairy, other.tileDairy),
      tileBakery: l(tileBakery, other.tileBakery),
      tileMeat: l(tileMeat, other.tileMeat),
      tileDrink: l(tileDrink, other.tileDrink),
      tileOil: l(tileOil, other.tileOil),
      tileAll: l(tileAll, other.tileAll),
      mapBg: l(mapBg, other.mapBg),
      mapRoad: l(mapRoad, other.mapRoad),
      mapBlock: l(mapBlock, other.mapBlock),
      mapPark: l(mapPark, other.mapPark),
      mapWater: l(mapWater, other.mapWater),
      shadow: l(shadow, other.shadow),
      logo: l(logo, other.logo),
      splashBg: l(splashBg, other.splashBg),
    );
  }
}

extension ZColorsX on BuildContext {
  /// Zyppi colour tokens for the current theme (light or dark).
  ZColors get z => Theme.of(this).extension<ZColors>()!;
}
