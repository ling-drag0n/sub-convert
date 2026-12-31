const REGION_NAMES = typeof Intl.DisplayNames === "function"
  ? new Intl.DisplayNames(["zh-CN"], { type: "region" })
  : null;

export function formatSmsCountryName(option) {
  if (option?.countryLabel) return option.countryLabel;
  if (option?.iso && REGION_NAMES) {
    try {
      return REGION_NAMES.of(option.iso) || option.title;
    } catch {}
  }
  return option?.title || `国家 ${option?.country}`;
}

export function formatSmsPriceOption(option) {
  const minPrice = option?.minPrice ?? "";
  const maxPrice = option?.maxPrice ?? option?.price;
  const priceText = minPrice && String(minPrice) !== String(maxPrice)
    ? `${minPrice}–${maxPrice}`
    : maxPrice;
  return `${formatSmsCountryName(option)} | 价格 ${priceText} | 库存 ${option?.count}`;
}
