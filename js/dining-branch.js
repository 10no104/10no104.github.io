// Production pages are bound to their location. Query strings cannot change it.
const QR_STORE = document.documentElement.dataset.branch;
if (!["downtown", "uptown"].includes(QR_STORE)) throw new Error("Missing EHWA location");
const QR_STORE_LABEL = QR_STORE === "uptown" ? "Uptown" : "Downtown";
const DINING_QR_COUNT = 40;
const DINING_STAFF_KEY = "ehwa_staff_supabase_auth:" + QR_STORE;

function matchesDiningLocation(params) {
  return ["store", "branch"].every(key => params.getAll(key)
    .every(value => value.trim().toLowerCase() === QR_STORE));
}

function normalizeQrNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= DINING_QR_COUNT ? number : null;
}
