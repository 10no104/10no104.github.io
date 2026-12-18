const SUPABASE_CONFIG = {
  url: "https://pzhzdjsjfdzbzkhnaxmc.supabase.co",
  anonKey: "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e"
};
const STORAGE_PREFIX = "ehwa_dining_guest";
const branch = QR_STORE;
document.title = `Your Bill | EHWA ${QR_STORE_LABEL}`;
document.getElementById("cashierBrand").textContent = `EHWA ${QR_STORE_LABEL}`;
const qrNumber = normalizeQrNumber(new URLSearchParams(window.location.search).get("qr"));
let guestSupabaseClient = null;

async function getGuestSession() {
  if (!guestSupabaseClient) {
    guestSupabaseClient = window.supabase.createClient(
      SUPABASE_CONFIG.url,
      SUPABASE_CONFIG.anonKey,
      {
        auth: {
          storageKey: "ehwa_guest_supabase_auth",
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false
        }
      }
    );
  }
  const { data: existing, error: sessionError } = await guestSupabaseClient.auth.getSession();
  if (sessionError) throw sessionError;
  if (existing.session) return existing.session;
  const { data, error } = await guestSupabaseClient.auth.signInAnonymously();
  if (error) throw error;
  return data.session;
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatMoney(value) {
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "CAD"
  }).format(Number(value || 0));
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

function readGuestId() {
  try {
    const legacyKey = `${STORAGE_PREFIX}:${branch}`;
    const scopedKeys = Object.keys(window.localStorage)
      .filter((key) => key.startsWith(`${legacyKey}:qr-`))
      .sort((left, right) => {
        const leftValue = JSON.parse(window.localStorage.getItem(left) || "null");
        const rightValue = JSON.parse(window.localStorage.getItem(right) || "null");
        return String(rightValue?.expires_at || "").localeCompare(String(leftValue?.expires_at || ""));
      });
    const storageKeys = qrNumber
      ? [`${legacyKey}:qr-${qrNumber}`, legacyKey]
      : [...scopedKeys, legacyKey];
    for (const key of storageKeys) {
      const stored = JSON.parse(window.localStorage.getItem(key) || "null");
      const guestId = String(stored?.guest_id || "");
      if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(guestId)) return guestId;
    }
    return null;
  } catch {
    return null;
  }
}

async function lookupBill() {
  if (!matchesDiningLocation(new URLSearchParams(location.search))) return null;
  const guestId = readGuestId();
  const { url, anonKey } = SUPABASE_CONFIG;
  const session = await getGuestSession();
  const response = await fetch(`${url}/rest/v1/rpc/lookup_dining_guest_bill`, {
    method: "POST",
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${session.access_token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      p_branch: branch,
      p_guest_id: guestId,
      p_display_code: null
    })
  });
  if (!response.ok) {
    throw new Error(`Bill lookup failed (${response.status}): ${await response.text()}`);
  }
  return response.json();
}

function renderPaymentQr(displayCode) {
  const container = document.getElementById("paymentQr");
  if (!container || typeof window.QRCode !== "function") return;
  const paymentUrl = new URL("./queen.html", window.location.href);
  paymentUrl.searchParams.set("store", branch);
  paymentUrl.searchParams.set("guest", displayCode);
  paymentUrl.searchParams.set("view", "guest");
  new window.QRCode(container, {
    text: paymentUrl.toString(),
    width: 360,
    height: 360,
    colorDark: "#241713",
    colorLight: "#ffffff",
    correctLevel: window.QRCode.CorrectLevel.H
  });
  container.querySelectorAll("img").forEach((image) => image.remove());
}

function renderBill(bill) {
  const root = document.getElementById("billRoot");
  const guest = bill?.guest;
  if (!guest) {
    root.innerHTML = `
      <section class="empty-card">
        <h1>No current Guest found</h1>
        <p>Open the menu by scanning your table QR first, then scan the Cashier QR with the same browser.</p>
        <a href="${qrNumber ? `./order/?qr=${qrNumber}` : "./menu/"}">Return to menu</a>
      </section>
    `;
    return;
  }

  const orders = (Array.isArray(bill.orders) ? bill.orders : [])
    .filter((order) => order.kind === "order" && order.status !== "canceled");
  const tableCodes = Array.from(new Set(
    (Array.isArray(bill.tables) ? bill.tables : [])
      .map((table) => table.table_code)
      .filter(Boolean)
  ));
  const ledgerEnabled = bill.ledger_enabled === true;
  const remaining = Number(bill.remaining || 0);
  const status = ledgerEnabled && remaining <= 0
    ? "PAID"
    : String(guest.status || "ACTIVE").toUpperCase();

  root.innerHTML = `
    <section class="bill-card">
      <div class="bill-hero">
        <p>Your Guest Code</p>
        <h1>${escapeHtml(guest.display_code)}</h1>
        <div class="bill-hero-meta">
          <span>Current session · ${escapeHtml(tableCodes.join(" + ") || "Table")}</span>
          <span class="status-pill ${status === "PAID" ? "is-paid" : ""}">${escapeHtml(status)}</span>
        </div>
      </div>
      <div class="total-panel">
        <div class="total-panel-breakdown">
          <div><span>Total</span><strong>${escapeHtml(formatMoney(bill.total))}</strong></div>
          ${ledgerEnabled ? `
            <div><span>Paid</span><strong>${escapeHtml(formatMoney(bill.paid))}</strong></div>
            <div><span>Remaining</span><strong>${escapeHtml(formatMoney(bill.remaining))}</strong></div>
          ` : ""}
        </div>
        <small>${orders.length} order${orders.length === 1 ? "" : "s"}<br />Tax included</small>
      </div>
      <div class="order-list">
        ${orders.length ? orders.map((order) => {
          const items = Array.isArray(order.items) ? order.items : [];
          const summary = items.map((item) => (
            `${Number(item.quantity || 0)}× ${item.nameEn || item.nameKo || "Menu item"}`
          )).join(" · ");
          return `
            <article class="order-row">
              <div class="order-row-head">
                <strong>Table ${escapeHtml(order.table_code || "-")}</strong>
                <time>${escapeHtml(formatTime(order.created_at))}</time>
              </div>
              <div class="order-items">${escapeHtml(summary || "Order details")}</div>
              <div class="order-row-total">
                <span>${escapeHtml(String(order.status || "").toUpperCase())}</span>
                <strong>${escapeHtml(formatMoney(order.total))}</strong>
              </div>
            </article>
          `;
        }).join("") : '<div class="order-row">No orders on this bill yet.</div>'}
      </div>
      <div class="payment-panel">
        <div class="payment-qr" id="paymentQr" aria-label="Payment QR"></div>
        <div class="payment-copy">
          <h2>Show this at the cashier</h2>
          <p>The cashier can scan this payment QR or search your Guest Code <strong>${escapeHtml(guest.display_code)}</strong>. Only this Guest's bill will open.</p>
        </div>
      </div>
    </section>
  `;
  renderPaymentQr(guest.display_code);
}

async function refreshBill() {
  const root = document.getElementById("billRoot");
  try {
    const bill = await lookupBill();
    renderBill(bill);
  } catch (error) {
    window.ehwaReportError?.("bill-load", error);
    console.error(error);
    root.innerHTML = `
      <section class="empty-card">
        <h1>Bill unavailable</h1>
        <p>Please ask the cashier to search your Guest Code, or refresh this page.</p>
      </section>
    `;
  }
}

document.getElementById("refreshBill").addEventListener("click", refreshBill);
refreshBill();
