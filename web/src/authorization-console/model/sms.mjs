const REGION_NAMES = typeof Intl.DisplayNames === "function"
  ? new Intl.DisplayNames(["zh-CN"], { type: "region" })
  : null;

export function formatSmsCountryName(option) {
  if (option?.iso && REGION_NAMES) {
    try {
      return REGION_NAMES.of(option.iso) || option.title;
    } catch {}
  }
  return option?.title || `国家 ${option?.country}`;
}

export function formatSmsPriceOption(option) {
  return `${formatSmsCountryName(option)} | 价格 ${option?.price} | 库存 ${option?.count}`;
}
