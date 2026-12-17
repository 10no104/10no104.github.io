const posterAssets = new URL("../assets/", document.currentScript.src);

function renderPosterFront(poster, storeLabel = "Downtown") {
  poster.innerHTML = `
    <div class="poster-shadow" aria-hidden="true"></div>
    <div class="petal-drift" aria-hidden="true">
      <span class="petal-one"></span>
      <span class="petal-two"></span>
      <span class="petal-three"></span>
      <span class="petal-six"></span>
      <span class="petal-ten"></span>
      <span class="petal-eleven"></span>
      <span class="petal-twelve"></span>
    </div>
    <div class="brand">
      <img class="brand-mark" src="${posterAssets}cropped-logo-white.webp" alt="EHWA" />
      <div class="brand-name">EHWA</div>
      <div class="brand-location"></div>
    </div>

    <section class="qr-wrap" aria-label="Front QR code">
      <div class="qr-frame">
        <div class="qr-paper" data-qr-slot="front" aria-label="Menu QR code">
        </div>
      </div>
    </section>

    <div class="caption">
      <div class="caption-title">View Menu</div>
    </div>

    <img class="gwanghwamun-scene" src="${posterAssets}gwanghwamun-still.png" alt="" />
    <img class="cloud-band" src="${posterAssets}clouds.webp" alt="" />
    <div class="ground" aria-hidden="true"></div>
    <img class="woman" src="${posterAssets}woman-578x1024.webp" alt="" />
  `;
  poster.querySelector(".brand-location").textContent = storeLabel;
  return poster.querySelector('[data-qr-slot="front"]');
}
