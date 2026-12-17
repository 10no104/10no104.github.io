const posters = document.getElementById("posters");
const template = document.getElementById("posterTemplate");

function createPoster(number) {
  const figure = document.importNode(template.content.firstElementChild, true);
  figure.dataset.printQr = number;
  const paper = renderPosterFront(figure.querySelector(".poster"), QR_STORE_LABEL);
  renderQrToCanvas(paper, buildMenuUrl(number), number);

  const label = `QR ${String(number).padStart(2, "0")}`;
  figure.querySelector("strong").textContent = label;
  const button = figure.querySelector("button");
  button.setAttribute("aria-label", `${QR_STORE_LABEL} ${label} 포스터 인쇄`);
  button.addEventListener("click", () => printQrs([String(number)]));
  return figure;
}

try {
  const sheet = document.createDocumentFragment();
  for (let number = 1; number <= DINING_QR_COUNT; number++) {
    sheet.append(createPoster(number));
  }
  posters.replaceChildren(sheet);
  setupQrPrinting();
} catch (error) {
  console.error(error);
  posters.textContent = "QR 포스터를 만들 수 없습니다. 페이지를 새로고침해 주세요.";
}
