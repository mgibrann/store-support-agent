// Amounts are whole numbers of 1e-10 units, so that no rounding happens on the way.
const PLACES = 10

export function parseAmount(value: string | number): bigint {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value))
  if (!match) throw new Error(`Not an amount: ${value}`)
  const [, sign, whole, fraction = ''] = match
  const units = BigInt(whole! + fraction.slice(0, PLACES).padEnd(PLACES, '0'))
  const rounded = units + (Number(fraction[PLACES] ?? 0) >= 5 ? 1n : 0n)
  return sign ? -rounded : rounded
}

const decimals = (currency: string) => new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits!

// The part of a line's total that belongs to some of its units, rounded down to the currency's smallest unit.
export function shareOf(total: bigint, units: number, of: number, currency: string): bigint {
  const smallest = 10n ** BigInt(PLACES - decimals(currency))
  return ((total * BigInt(units)) / BigInt(of) / smallest) * smallest
}

// "12.00", for the database and for Medusa.
export function toDecimal(amount: bigint, currency: string): string {
  const digits = decimals(currency)
  const smallest = String(amount / 10n ** BigInt(PLACES - digits)).padStart(digits + 1, '0')
  return digits === 0 ? smallest : `${smallest.slice(0, -digits)}.${smallest.slice(-digits)}`
}

// "12.00 USD", for people.
export const showAmount = (amount: bigint, currency: string) => `${toDecimal(amount, currency)} ${currency.toUpperCase()}`
