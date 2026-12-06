import 'package:flutter/material.dart';
import 'package:zippy/core/cart/presentation/catalog_product_card.dart';
import 'package:zippy/core/domain/product.dart';
import 'package:zippy/core/theme/zyppi_tokens.dart';
import 'package:zippy/core/widgets/z_chrome.dart';
import 'package:zippy/core/widgets/z_motion.dart';
import 'package:zippy/core/widgets/z_product_card.dart';

/// A titled horizontal row of product cards ("Often bought together",
/// "Often added with your items"). Nothing when [products] is empty.
class ProductRail extends StatelessWidget {
  const ProductRail({
    super.key,
    required this.title,
    required this.products,
    this.padding = ZSpace.screen,
  });

  final String title;
  final List<Product> products;
  final double padding;

  static const double cardWidth = 150;

  @override
  Widget build(BuildContext context) {
    if (products.isEmpty) return const SizedBox.shrink();
    return ZEntrance(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: EdgeInsets.symmetric(horizontal: padding),
            child: ZSectionHeader(title),
          ),
          SizedBox(
            height: ZProductCard.height(context),
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              padding: EdgeInsets.symmetric(horizontal: padding),
              itemCount: products.length,
              separatorBuilder: (context, index) =>
                  const SizedBox(width: ZSpace.x3),
              itemBuilder: (context, index) => CatalogProductCard(
                product: products[index],
                width: cardWidth,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
