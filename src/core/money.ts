/** Formats integer paise as rupees, e.g. 749900 → "₹7,499.00". Money is never a float in storage. */
export function formatInr(paise: number): string {
  const rupees = Math.trunc(paise / 100);
  const rest = Math.abs(paise % 100)
    .toString()
    .padStart(2, '0');
  return `₹${rupees.toLocaleString('en-IN')}.${rest}`;
}
