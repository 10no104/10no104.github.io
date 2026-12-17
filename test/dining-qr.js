const QR_SIZE = 480;
const MENU_BASE_URL = "https://www.ehwa.ca/test/menu/";

// Store-specific links let staff bookmark, share and print each set separately.
document.querySelector(`[data-store="${QR_STORE}"]`).setAttribute("aria-current", "page");
document.querySelectorAll("[data-store-label]").forEach(node => { node.textContent = QR_STORE_LABEL; });
document.title += ` · ${QR_STORE_LABEL}`;
const otherFormat = document.querySelector("[data-qr-format]");
otherFormat.href += `?store=${QR_STORE}`;

function buildMenuUrl(qrNumber, baseUrl = MENU_BASE_URL) {
  const url = new URL(baseUrl.trim() || MENU_BASE_URL, window.location.href);
  url.searchParams.delete("branch");
  url.searchParams.set("qr", String(qrNumber));
  url.searchParams.set("store", QR_STORE);
  return url.toString();
}

// Keep a white margin around saved codes even when placed on a dark sign.
function downloadQr(canvas, name) {
  const margin = Math.ceil(canvas.width / 8);
  const png = document.createElement("canvas");
  png.width = png.height = canvas.width + 2 * margin;
  const context = png.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, png.width, png.height);
  context.drawImage(canvas, margin, margin);
  const link = document.createElement("a");
  link.download = `ehwa-${QR_STORE}-${name}.png`;
  link.href = png.toDataURL("image/png");
  link.click();
}

function drawCenteredNumber(canvas, qrNumber) {
  const context = canvas.getContext("2d");
  const center = canvas.width / 2;
  const boxSize = Math.round(canvas.width * 0.145);
  const radius = Math.round(boxSize * 0.22);
  const left = center - (boxSize / 2);
  const top = center - (boxSize / 2);

  context.fillStyle = "#ffffff";
  context.strokeStyle = "#762436";
  context.lineWidth = Math.max(4, Math.round(canvas.width * 0.009));
  context.beginPath();
  context.roundRect(left, top, boxSize, boxSize, radius);
  context.fill();
  context.stroke();

  context.fillStyle = "#762436";
  // Keep the badge footprint fixed. Fit two digits to the same height as one.
  const label = String(qrNumber);
  context.font = `900 ${Math.round(boxSize * 0.8)}px Arial, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "alphabetic";
  const { actualBoundingBoxAscent, actualBoundingBoxDescent } = context.measureText(label);
  const baseline = center + (actualBoundingBoxAscent - actualBoundingBoxDescent) / 2;
  context.fillText(label, center, baseline, boxSize * 0.8);
}

function renderQrToCanvas(container, targetUrl, qrNumber) {
  container.innerHTML = "";
  new window.QRCode(container, {
    text: targetUrl,
    width: QR_SIZE,
    height: QR_SIZE,
    colorDark: "#211713",
    colorLight: "#ffffff",
    correctLevel: window.QRCode.CorrectLevel.H
  });
  const canvas = container.querySelector("canvas");
  if (!canvas) throw new Error("QR canvas was not created");
  canvas.setAttribute("aria-label", `${QR_STORE_LABEL} Menu QR ${qrNumber}`);
  drawCenteredNumber(canvas, qrNumber);
  container.querySelectorAll("img").forEach((image) => image.remove());
  canvas.style.display = "block";
  window.requestAnimationFrame(() => {
    canvas.style.display = "block";
  });
  return canvas;
}
