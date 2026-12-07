# Shopee Seller Export — Field Reference

The worker writes a per-shop Shopee workbook that mirrors the column layout of the Seller Centre order export. This page documents where each of the 25 financially relevant columns comes from. The numbers match the `Field ref` comments in `src/platforms/shopeeSellerExport.js`.

API sources:

- **detail** — `get_order_detail` (`item_list[]` is per line item)
- **escrow** — `get_escrow_detail` (`order_income`, `order_income.items[]`, `buyer_payment_info`)

| # | Column | Source |
|---|---|---|
| 1 | Original Price | detail `item_list[].model_original_price` (unit price); fallback escrow `items[].original_price / quantity` |
| 2 | Deal Price | detail `model_discounted_price` when positive; when it is a literal `0`, escrow `items[].discounted_price / quantity` (rounded unit price) |
| 3 | Total Buyer Payment | `model_discounted_price × quantity`; when the detail price is a literal `0`, the escrow line total verbatim |
| 4 | Discount Voucher Amount Sponsored by Seller | escrow `order_income.voucher_from_seller` (order-level, repeated on every line) |
| 5 | Discount Voucher Amount Sponsored by Shopee | escrow `order_income.voucher_from_shopee` (order-level, repeated on every line) |
| 6 | Coin Cashback Voucher Amount Sponsored by Shopee | escrow `order_income.coins × 100` (integer coin units) |
| 7 | Total Amount | `sum(resolved line subtotals) + order_income.buyer_paid_shipping_fee` |
| 8 | Grand Total | escrow `order_income.buyer_total_amount` |
| 9 | Order ID | detail `order_sn` |
| 10 | Product Name | escrow `items[].item_name`; fallback detail `item_list[].item_name` |
| 11 | SKU Reference No. | `model_sku`; fallback `item_sku` for products without variations |
| 12 | Quantity | escrow `items[].quantity_purchased`; fallback detail `model_quantity_purchased` |
| 13 | Seller Rebate | same source as Seller Discount (the two columns are identical in Seller Centre exports) |
| 14 | Seller Discount | escrow `items[].seller_discount`; fallback `order_income.seller_discount` |
| 15 | Buyer Paid Shipping Fee | escrow `order_income.buyer_paid_shipping_fee` |
| 16 | Shipping Rebate Estimate | escrow `order_income.shopee_shipping_rebate` |
| 17 | Transaction Fee | escrow `order_income.credit_card_transaction_fee`; fallback `seller_transaction_fee` |
| 18 | Commission Fee | escrow `order_income.commission_fee` |
| 19 | Service Fee | escrow `order_income.service_fee` |
| 20 | Estimated Shipping Fee | escrow `order_income.estimated_shipping_fee` |
| 21 | Coin Cashback Voucher Amount Sponsored by Seller | escrow `order_income.seller_coin_cash_back` |
| 22 | Shopee Bundle Discount | escrow `order_income.shopee_bundle_discount` |
| 23 | Seller Bundle Discount | escrow `order_income.seller_bundle_discount` |
| 24 | Credit Card Discount Total | escrow `order_income.credit_card_promotion` |
| 25 | Reverse Shipping Fee | escrow `order_income.reverse_shipping_fee` |

## Notes

- **Escrow item prices are line totals, not unit prices.** `original_price`, `selling_price` and `discounted_price` under `order_income.items[]` already include the quantity.
- **Bundle deals.** Line items with `promotion_type: "bundle_deal"` have been observed to return `model_discounted_price: 0` in `get_order_detail`, while the matched escrow item carries the real line total. The resolver keys off the literal zero rather than the promotion type, so a positive detail price always stays authoritative.
- **Do not rebuild a line total from the displayed unit price.** `128.25 / 2` displays as `64.13`, but `64.13 × 2 = 128.26`. Deal Price is a rounded unit price; Total Buyer Payment is the line total.
- **Legitimate zero-price rows exist** (gifts with purchase, free items). When both the detail price and the escrow line total are zero, Deal Price stays zero.
- **Coin sign convention.** `order_income.coins` is positive; `buyer_payment_info.shopee_coins_redeemed` is the same redemption with a negative sign. Use only one of them.
- **Order Status** intentionally maps `PROCESSED` to `completed`; every other status passes through unchanged.

## Order-level reconciliation

```text
sum(line subtotals)
  + order_income.buyer_paid_shipping_fee
  + buyer_payment_info.shipping_fee_sst_amount
  - order_income.voucher_from_seller
  - order_income.voucher_from_shopee
  - order_income.coins
  = order_income.buyer_total_amount
```

## Known gaps

- Fully returned orders keep their original Total Amount / Grand Total, while Seller Centre zeroes them.
- Bundle Deal Indicator and Seller Bundle Discount can stay blank when the API payload does not populate the fields the resolver reads.
