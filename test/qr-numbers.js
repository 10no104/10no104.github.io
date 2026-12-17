// Keep the menu, cashier, staff assignment and print pages on the same pool.
const DINING_QR_COUNT = 40;

function normalizeQrNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= DINING_QR_COUNT ? number : null;
}
