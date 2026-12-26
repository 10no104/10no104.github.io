// Keep the menu, cashier, staff assignment and print pages on the same pool.
const DINING_QR_COUNT = 40;

// Old codes without a store parameter belong to the original Downtown set.
const QR_STORE = (() => {
  const params = new URLSearchParams(window.location.search);
  const value = (params.get("store") || params.get("branch") || "").trim().toLowerCase();
  return value === "uptown" ? "uptown" : "downtown";
})();
const QR_STORE_LABEL = QR_STORE === "uptown" ? "Uptown" : "Downtown";

function normalizeQrNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= DINING_QR_COUNT ? number : null;
}
