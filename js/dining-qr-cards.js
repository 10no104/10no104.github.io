function buildCashierUrl() {
  const menuUrl = new URL(MENU_BASE_URL);
  const cashierUrl = new URL("../cashier.html", menuUrl);
  cashierUrl.searchParams.set("store", QR_STORE);
  return cashierUrl.toString();
}

function createCard(qrNumber, targetUrl) {
  const article = document.createElement("article");
  article.className = "qr-card";
  article.dataset.printQr = qrNumber;
  article.innerHTML = `
    <div class="brand">
      <img src="../assets/logo-dark.webp" alt="EHWA" />
      <div><strong>EHWA</strong><span>${QR_STORE_LABEL} dining</span></div>
    </div>
    <div class="qr-heading"><span>Scan for menu</span><strong>QR ${String(qrNumber).padStart(2, "0")}</strong></div>
    <div class="qr-canvas-wrap" aria-label="Menu QR ${qrNumber}"></div>
    <p class="qr-copy">View the ${QR_STORE_LABEL} menu on your phone.</p>
    <div class="qr-url" title="${targetUrl}">${targetUrl}</div>
    <button class="download-btn" type="button">Download QR ${String(qrNumber).padStart(2, "0")}</button>
  `;
  return article;
}

function renderCashierCard() {
  const targetUrl = buildCashierUrl();
  const root = document.getElementById("cashierQrCard");
  root.innerHTML = `
    <article class="qr-card">
      <div class="brand">
        <img src="../assets/logo-dark.webp" alt="EHWA" />
        <div><strong>EHWA</strong><span>${QR_STORE_LABEL} cashier</span></div>
      </div>
      <div class="qr-heading"><span>Scan to identify your bill</span><strong>CASHIER</strong></div>
      <div class="qr-canvas-wrap" aria-label="Permanent Cashier QR"></div>
      <p class="qr-copy">Your Guest Code, current order, and total will appear on your phone.</p>
      <div class="qr-url" title="${targetUrl}">${targetUrl}</div>
      <button class="download-btn" type="button">Download Cashier QR</button>
    </article>
  `;
  const canvasWrap = root.querySelector(".qr-canvas-wrap");
  const downloadButton = root.querySelector(".download-btn");
  canvasWrap.innerHTML = "";
  new window.QRCode(canvasWrap, {
    text: targetUrl,
    width: QR_SIZE,
    height: QR_SIZE,
    colorDark: "#211713",
    colorLight: "#ffffff",
    correctLevel: window.QRCode.CorrectLevel.H
  });
  const canvas = canvasWrap.querySelector("canvas");
  canvasWrap.querySelectorAll("img").forEach((image) => image.remove());
  if (!canvas) {
    downloadButton.disabled = true;
    return;
  }
  canvas.style.display = "block";
  downloadButton.addEventListener("click", () => downloadQr(canvas, "cashier-qr"));
}

async function renderQrSheet() {
  const sheet = document.getElementById("qrSheet");
  sheet.innerHTML = "";

  if (typeof window.QRCode !== "function") {
    sheet.innerHTML = '<div class="qr-error">QR generator could not load. Check the internet connection and refresh this page.</div>';
    return;
  }

  for (let qrNumber = 1; qrNumber <= DINING_QR_COUNT; qrNumber += 1) {
    const targetUrl = buildMenuUrl(qrNumber);
    const card = createCard(qrNumber, targetUrl);
    const canvasWrap = card.querySelector(".qr-canvas-wrap");
    const downloadButton = card.querySelector(".download-btn");
    sheet.appendChild(card);

    try {
      const canvas = renderQrToCanvas(canvasWrap, targetUrl, qrNumber);
      downloadButton.addEventListener("click", () => downloadQr(canvas, `qr-${String(qrNumber).padStart(2, "0")}`));
    } catch (error) {
      console.error(`QR ${qrNumber} generation failed`, error);
      downloadButton.disabled = true;
      downloadButton.textContent = "QR generation failed";
    }
  }
  renderCashierCard();
}

document.getElementById("refreshCodes").addEventListener("click", renderQrSheet);
document.getElementById("qrRange").textContent = `1–${DINING_QR_COUNT}`;
renderQrSheet();
setupQrPrinting();
