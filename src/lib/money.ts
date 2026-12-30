export function formatMinorCurrency(
  amountMinor: number,
  currency: string,
  minorUnit?: number,
  locale?: string,
): string {
  const displayUnit = minorUnit ??
    (new Intl.NumberFormat(locale, { style: "currency", currency })
      .resolvedOptions().maximumFractionDigits ?? 2);
  const amount = amountMinor / (10 ** displayUnit);
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: displayUnit,
    maximumFractionDigits: displayUnit,
  }).format(amount);
}
