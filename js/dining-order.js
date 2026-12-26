const MENU_BRANCH = QR_STORE;
const IS_ORDER_PAGE = document.documentElement.dataset.menuMode === "order";
const IS_SERVICE_PAGE = document.documentElement.dataset.menuMode === "service";
document.title = `Menu | EHWA ${QR_STORE_LABEL}`;
document.getElementById("menuStore").textContent = QR_STORE_LABEL;
const SUPABASE_CONFIG = {
  url: "https://pzhzdjsjfdzbzkhnaxmc.supabase.co",
  anonKey: "sb_publishable_3Ox2JIQXVLwusT-xzIMJ4g_YXTR5q8e"
};
const DINING_REQUESTS_TABLE = "dining_requests";
const DINING_QR_SESSIONS_TABLE = "dining_qr_sessions";
const DINING_GUEST_STORAGE_PREFIX = "ehwa_dining_guest";
const DINING_DEVICE_STORAGE_KEY = "ehwa_dining_device_id";
const DINING_REALTIME_DEBOUNCE_MS = 250;
const DINING_RECONCILE_MS = 5 * 60 * 1000;
const QR_ACTIVATION_CHECK_MS = 15000;
const VEGAN_CATEGORY = "Vegan 🌱";
const SPICY_CATEGORY = "Spicy 🌶️";
const POPULAR_CATEGORY = "Popular ⭐";
const VEGAN_SUBOPTIONS = ["Seafood", "Egg", "Dairy"];
const ONTARIO_HST_RATE = 0.13;
const SOLD_OUT_STAMP = '<span class="sold-out-stamp" aria-hidden="true"><b>Sold out</b></span>';
const MENU_IMAGE_PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

let menuRows = [];
let menuCards = [];
let menuStatus = "";
let cartItems = [];
let orderGuestId = null;
let selectedCategory = "All";
let selectedSubcategory = "All";
let selectedDietaryTags = new Set();
let isServerModalOpen = false;
let selectedServerRequestType = "water";
let menuImageObserver = null;
let requestToastHandle = null;
let selectedMenuDetailId = null;
let menuDetailReturnFocus = null;
let selectedMenuGalleryIndex = 0;
let menuDetailGallerySettleHandle = null;
let serverModalReturnFocus = null;
let isDiningRequestSubmitting = false;
let currentQrNumber = null;
let currentQrSession = null;
let currentGuest = null;
let guestSessionRequests = [];
let partySessionRequests = [];
let partyRequestsInitialized = false;
let qrSessionLoadError = false;
let isQrSessionRefreshing = false;
let diningPartyArchitectureAvailable = null;
let guestPartyConflict = null;
let lastNotificationId = 0;
let guestResolvePromise = null;
let diningRealtimeClient = null;
let diningRealtimeChannel = null;
let diningRealtimeTopic = null;
let diningRealtimeStatus = "DISCONNECTED";
let diningRealtimeRefreshTimer = null;
let diningRealtimeRefreshInFlight = false;
let diningRealtimePendingSession = false;
let diningRealtimePendingNotifications = false;
let diningRealtimePendingRequestChanges = new Map();
let diningReconcileHandle = null;
let diningSupabaseClient = null;
let diningAuthSession = null;
let diningSdkLoad = null;

// Browsing uses fetch alone. Only a confirmed call needs the guest SDK.
function loadDiningSdk() {
  if (window.supabase?.createClient) return;
  if (diningSdkLoad) return diningSdkLoad;
  diningSdkLoad = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const timer = setTimeout(fail, 7000);
    function fail() {
      clearTimeout(timer);
      script.remove();
      reject(new Error("Supabase client did not load"));
    }
    script.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.107.0";
    script.onload = () => {
      if (!window.supabase?.createClient) return fail();
      clearTimeout(timer);
      resolve();
    };
    script.onerror = fail;
    document.head.append(script);
  }).finally(() => { diningSdkLoad = null; });
  return diningSdkLoad;
}

function getDiningSupabaseClient() {
  if (diningSupabaseClient) return diningSupabaseClient;
  if (!window.supabase?.createClient) throw new Error("Supabase client did not load");
  diningSupabaseClient = window.supabase.createClient(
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
  diningSupabaseClient.auth.onAuthStateChange((_event, session) => {
    diningAuthSession = session;
  });
  return diningSupabaseClient;
}

async function ensureDiningAuth() {
  await loadDiningSdk();
  const client = getDiningSupabaseClient();
  const { data: existing, error: sessionError } = await client.auth.getSession();
  if (sessionError) throw sessionError;
  diningAuthSession = existing.session;
  if (!diningAuthSession) {
    const { data, error } = await client.auth.signInAnonymously();
    if (error) throw error;
    diningAuthSession = data.session;
  }
  if (!diningAuthSession?.access_token) throw new Error("Guest authentication failed");
  return diningAuthSession;
}

async function getDiningApiHeaders({ json = false } = {}) {
  const session = await ensureDiningAuth();
  return {
    apikey: SUPABASE_CONFIG.anonKey,
    Authorization: `Bearer ${session.access_token}`,
    ...(json ? { "Content-Type": "application/json" } : {})
  };
}

function escapeHtml(text = "") {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function loadMenuImage(image) {
  const imageUrl = image.dataset.src;
  if (!imageUrl) return;
  const preview = window.menuThumbnail?.(imageUrl) || imageUrl;
  if (preview !== imageUrl) {
    image.addEventListener("error", () => { image.src = imageUrl; }, { once: true });
  }
  image.src = preview;
  image.removeAttribute("data-src");
  image.classList.remove("is-lazy");
}

function initLazyMenuImages(container) {
  if (menuImageObserver) {
    menuImageObserver.disconnect();
    menuImageObserver = null;
  }

  const images = [...container.querySelectorAll("img[data-src]")];
  if (!images.length) return;

  if (!("IntersectionObserver" in window)) {
    images.forEach(loadMenuImage);
    return;
  }

  menuImageObserver = new IntersectionObserver((entries, observer) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      loadMenuImage(entry.target);
      observer.unobserve(entry.target);
    });
  }, {
    rootMargin: "280px 0px",
    threshold: 0.01
  });

  images.forEach((image) => menuImageObserver.observe(image));
}

function getTagKey(label = "") {
  const normalized = String(label).trim().toLowerCase();
  if (!normalized) return "tag";
  if (/^spicy\d*$/.test(normalized)) return "spicy";
  if (normalized.includes("vegan")) return "vegan";
  if (normalized.includes("ask server")) return "ask-server";
  if (normalized.includes("popular")) return "popular";
  if (normalized.includes("seafood")) return "seafood";
  if (normalized.includes("sweet")) return "sweet";
  if (normalized.includes("chicken")) return "chicken";
  if (normalized.includes("beef")) return "beef";
  if (normalized.includes("pork")) return "pork";
  return normalized;
}

function getSpicyLevel(label = "") {
  const normalized = String(label).trim().toLowerCase();
  const match = normalized.match(/^spicy(\d*)$/);
  if (!match) return null;
  return Math.max(1, Number(match[1] || "1"));
}

function renderTagLabel(label = "") {
  const raw = String(label).trim();
  if (!raw) return "Tag";

  const spicyLevel = getSpicyLevel(raw);
  if (spicyLevel) return "🌶️".repeat(spicyLevel);
  if (/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(raw)) return raw;

  const emojiMap = {
    spicy: "🌶️",
    vegan: "🌱",
    "ask-server": "🌱",
    popular: "⭐",
    seafood: "🐟",
    sweet: "🍯",
    chicken: "🐔",
    beef: "🐮",
    pork: "🐷"
  };

  const emoji = emojiMap[getTagKey(raw)];
  return emoji ? `${emoji} ${raw}` : raw;
}

function parseTags(raw = "") {
  return String(raw)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [label, color] = chunk.split("|").map((value) => value && value.trim());
      const key = getTagKey(label || "Tag");
      const resolvedColor = key === "spicy"
        ? "chili"
        : key === "popular"
          ? "yellow"
          : (color || (key === "ask-server" ? "green" : "gray"));

      return {
        key,
        label: renderTagLabel(label || "Tag"),
        color: resolvedColor
      };
    });
}

function parseDietaryTagList(raw = "") {
  return String(raw)
    .split(",")
    .map((part) => String(part).trim())
    .filter(Boolean);
}

function normalizeMenuImages(raw = []) {
  let source = raw;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        source = JSON.parse(trimmed);
      } catch (error) {
        source = trimmed.split("|");
      }
    } else {
      source = trimmed.split("|");
    }
  }

  const images = Array.isArray(source) ? source : (Array.isArray(source?.images) ? source.images : []);
  return images.flatMap((image, index) => {
    const imageUrl = typeof image === "string"
      ? image.trim()
      : String(image?.imageUrl || image?.image_url || image?.url || "").trim();
    if (!imageUrl) return [];
    return [{
      imageUrl,
      label: typeof image === "string" ? "" : String(image?.label || image?.name || "").trim(),
      emoji: typeof image === "string" ? "" : String(image?.emoji || "").trim(),
      optionId: typeof image === "string" ? "" : String(image?.optionId || image?.option_id || "").trim(),
      imageAlt: typeof image === "string" ? "" : String(image?.imageAlt || image?.image_alt || "").trim(),
      order: index
    }];
  });
}

function normalizeMenuCustomizations(raw = []) {
  let source = raw;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed) return [];
    try {
      source = JSON.parse(trimmed);
    } catch (error) {
      console.warn("Ignoring invalid menu customization JSON", error);
      return [];
    }
  }

  const groups = Array.isArray(source) ? source : (Array.isArray(source?.groups) ? source.groups : []);
  return groups.map((group, groupIndex) => {
    const label = String(group?.label || group?.name || `Option ${groupIndex + 1}`).trim();
    const type = String(group?.type || "multiple").toLowerCase() === "single" ? "single" : "multiple";
    const rawOptions = Array.isArray(group?.options) ? group.options : [];
    const options = rawOptions.map((option, optionIndex) => {
      const optionLabel = String(option?.label || option?.name || `Choice ${optionIndex + 1}`).trim();
      const variantTagsSource = option?.variantTags ?? option?.variant_tags ?? [];
      const variantTags = Array.isArray(variantTagsSource)
        ? variantTagsSource.map((tag) => ({
            key: String(tag?.key || getTagKey(tag?.label || tag || "tag")),
            label: String(tag?.label || tag || "").trim(),
            color: String(tag?.color || "gray").trim()
          })).filter((tag) => tag.label)
        : parseTags(variantTagsSource || "");
      const variantPriceSource = option?.variantPrice ?? option?.variant_price;
      return {
        id: slugify(option?.id || optionLabel) || `choice-${optionIndex + 1}`,
        label: optionLabel,
        priceDelta: parsePriceNumber(option?.priceDelta ?? option?.price_delta ?? option?.price ?? 0),
        defaultSelected: Boolean(option?.defaultSelected ?? option?.default_selected ?? option?.default),
        description: String(option?.description || option?.note || "").trim(),
        imageUrl: String(option?.imageUrl || option?.image_url || option?.image || "").trim(),
        imageAlt: String(option?.imageAlt || option?.image_alt || "").trim(),
        emoji: String(option?.emoji || "").trim(),
        variantMenuId: option?.variantMenuId ?? option?.variant_menu_id ?? null,
        variantSoldOut: option?.variantSoldOut === true,
        variantNameKo: String(option?.variantNameKo || option?.variant_name_ko || "").trim(),
        variantNameEn: String(option?.variantNameEn || option?.variant_name_en || "").trim(),
        variantRomanizedName: String(option?.variantRomanizedName || "").trim(),
        variantTranslationEn: String(option?.variantTranslationEn || "").trim(),
        variantDescription: String(option?.variantDescription || option?.variant_description || "").trim(),
        variantIngredient: String(option?.variantIngredient || option?.variant_ingredient || "").trim(),
        variantDietaryTags: parseDietaryTagList(
          option?.variantDietaryTags ?? option?.variant_dietary_tags ?? ""
        ),
        variantTags,
        variantPrice: variantPriceSource == null || variantPriceSource === ""
          ? null
          : parsePriceNumber(variantPriceSource)
      };
    }).filter((option) => option.id && option.label);
    const minimum = Math.max(0, Number(group?.min ?? (group?.required ? 1 : 0)) || 0);
    const maximum = type === "single"
      ? 1
      : Math.max(minimum, Number(group?.max) || options.length);

    return {
      id: slugify(group?.id || label) || `option-${groupIndex + 1}`,
      label,
      type,
      min: minimum,
      max: maximum,
      visual: Boolean(group?.visual || group?.layout === "visual" || options.some((option) => option.imageUrl)),
      options
    };
  }).filter((group) => group.id && group.options.length);
}

function normalizeDietaryTag(value = "") {
  return String(value).trim().toLowerCase();
}

function formatDietaryTag(tag = "") {
  const raw = String(tag).trim();
  if (!raw) return "";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function toSortOrder(value = "") {
  const parsed = Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

function normalizeMenuRows(items = []) {
  return items
    .filter((item) => item && (item.name_ko || item.name_en))
    .map((item) => ({
      id: item.id,
      flavor_group: item.flavor_group,
      soldOut: item.sold_out === true,
      sortOrder: toSortOrder(item.all_sort_order ?? item.sort_order ?? ""),
      allSortOrder: toSortOrder(item.all_sort_order ?? item.sort_order ?? ""),
      categorySortOrder: toSortOrder(item.sort_order ?? ""),
      category: item.category || "Uncategorized",
      label: item.label || "",
      nameKo: item.name_ko || "",
      nameEn: item.name_en || "",
      romanizedName: item.romanized_name || "",
      translationEn: item.translation_en || "",
      description: item.description || "",
      price: item.price ?? "",
      imageUrl: item.image_url || "",
      tags: parseTags(item.tags || ""),
      ingredient: item.ingredient || "",
      dietaryTags: parseDietaryTagList(item.ingredient || ""),
      customizations: normalizeMenuCustomizations(
        item.customizations ?? item.customization_options ?? item.options ?? []
      ),
      galleryImages: normalizeMenuImages(
        item.gallery_images ?? item.image_urls ?? item.images ?? []
      )
    }))
    .sort((a, b) => {
      if (a.allSortOrder !== b.allSortOrder) return a.allSortOrder - b.allSortOrder;
      return (a.id || 0) - (b.id || 0);
    });
}

// Keep the stored names independent of the guest-facing display order.
function menuDisplayNames({ nameEn, nameKo, romanizedName, translationEn, description }) {
  const en = romanizedName?.trim() || nameEn?.trim() || "";
  const ko = (nameKo || "").trim();
  const primary = en || ko || "Menu item";
  const normalize = value => (value || "").normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const title = normalize(primary);
  const translation = normalize(translationEn);
  const body = normalize(description);
  return {
    primary,
    lang: !en && ko ? "ko" : "en",
    secondary: en && ko !== en ? ko : "",
    meaning: translation && translation !== title ? translationEn.trim() : "",
    summary: body && body !== title && body !== translation ? description : ""
  };
}

function getFlavorFamilyOption(item, familyType, basePrice, index) {
  const names = `${item?.nameKo || ""} ${item?.nameEn || ""}`.toLowerCase();
  const itemPrice = parsePriceNumber(item?.price);
  const common = {
    id: `variant-${item?.id || slugify(item?.nameEn || item?.nameKo || index + 1)}`,
    priceDelta: Number((itemPrice - basePrice).toFixed(2)),
    defaultSelected: index === 0,
    variantMenuId: item?.id ?? getMenuId(item),
    variantSoldOut: item.soldOut,
    variantNameKo: item?.nameKo || "",
    variantNameEn: item?.nameEn || "",
    variantRomanizedName: item?.romanizedName || "",
    variantTranslationEn: item?.translationEn || "",
    variantDescription: item?.description || "",
    variantIngredient: item?.ingredient || "",
    variantDietaryTags: Array.isArray(item?.dietaryTags) ? item.dietaryTags : [],
    variantTags: Array.isArray(item?.tags) ? item.tags : [],
    variantPrice: itemPrice
  };

  const { primary, secondary } = menuDisplayNames(item);
  const label = [primary, secondary].filter(Boolean).join(" · ");
  const defaultOption = {
    ...common, label, description: item.description || "",
    imageUrl: item.imageUrl || "../../img/edited/ehwa.png", imageAlt: label
  };
  if (familyType === "chicken") {
    const known = /순살\s*(후라이드|양념|간장)\s*치킨|crispy boneless (fried|sweet\s*&?\s*spicy|soy sauce) chicken/i.test(names);
    if (!known) return defaultOption;
    const spicy = /양념|sweet|spicy/.test(names);
    return {
      ...defaultOption,
      emoji: spicy ? "🌶️" : /간장|soy/.test(names) ? "🧄" : "✨"
    };
  }
  if (familyType !== "soju") return defaultOption;

  const flavorData = [
    { match: /apricot|살구/, emoji: "🍑", description: "은은한 살구 향과 산뜻한 끝맛" },
    { match: /green grape|청포도/, emoji: "🍇", description: "상큼하고 달콤한 청포도 맛" },
    { match: /grapefruit|자몽/, emoji: "🍊", description: "쌉싸름하고 산뜻한 자몽 맛" },
    { match: /green apple|사과/, emoji: "🍏", description: "가볍고 청량한 풋사과 맛" },
    { match: /peach|복숭아/, emoji: "🍑", description: "향긋하고 부드러운 복숭아 맛" },
    { match: /plum|자두/, emoji: "🟣", description: "새콤달콤한 자두 풍미" },
    { match: /cocktail|칵테일/, emoji: "🍹", description: "가볍게 즐기는 달콤한 칵테일 소주" },
    { match: /hallasan|한라산/, emoji: "🏔️", description: "깔끔하고 힘 있는 제주 소주" },
    { match: /jinro|진로/, emoji: "🐸", description: "부드럽고 깨끗한 클래식 소주" },
    { match: /chamisul|참이슬/, emoji: "💧", description: "깨끗하고 산뜻한 클래식 소주" },
    { match: /chum.?churum|처음처럼/, emoji: "🌀", description: "부드러운 목넘김의 클래식 소주" },
    { match: /saero|sero|새로/, emoji: "🦊", description: "깨끗하고 드라이한 제로 슈거 소주" }
  ].find((candidate) => candidate.match.test(names)) || {
    emoji: "🥂",
    description: "차갑게 즐기기 좋은 한국 소주"
  };
  return {
    ...defaultOption,
    description: flavorData.description,
    emoji: flavorData.emoji
  };
}

function buildFlavorFamilyItem({ members: variants, id: familyType, nameKo, nameEn, romanizedName, translationEn, description, cover }, first) {
  const base = variants[0];
  const basePrice = Math.min(...variants.map((item) => parsePriceNumber(item.price)));
  const options = variants.map((item, index) => getFlavorFamilyOption(item, familyType, basePrice, index));
  const preview = options[variants.indexOf(cover)] || options[0];
  const cardTags = (base.tags || []).filter((tag) => tag.key !== "popular" && variants.every((item) => (
    (item.tags || []).some((candidate) => candidate.key === tag.key && candidate.label === tag.label)
  )));
  // Promote the card without changing the badges on individual selections.
  const popular = variants.find(item => hasMenuTag(item, "popular"));
  if (popular) cardTags.unshift(popular.tags.find(tag => tag.key === "popular"));
  const commonIngredients = variants.every((item) => String(item.ingredient || "") === String(base.ingredient || ""))
    ? base.ingredient
    : "";
  const commonDietaryTags = (base.dietaryTags || []).filter((tag) => variants.every((item) => (
    (item.dietaryTags || []).some((candidate) => normalizeDietaryTag(candidate) === normalizeDietaryTag(tag))
  )));
  return {
    ...base,
    nameKo, nameEn, romanizedName, translationEn, description,
    soldOut: variants.every(item => item.soldOut),
    allSortOrder: first.allSortOrder,
    categorySortOrder: Math.min(...variants.map(item => item.categorySortOrder)),
    price: basePrice,
    imageUrl: preview.imageUrl || base.imageUrl,
    flavorPreview: preview,
    tags: cardTags,
    ingredient: commonIngredients,
    dietaryTags: commonDietaryTags,
    customizations: [
      {
        id: "flavor",
        label: "Choose a menu · 메뉴 선택",
        type: "single",
        min: 1,
        visual: true,
        options
      },
      // A paid topping must be valid for every selectable dish.
      ...(variants.every(item => item.category.toLowerCase() === "rice-cakes" && isTteokbokkiMenu(item))
        ? getMenuCustomizations(base).filter(group => !isFlavorCustomizationGroup(group))
        : [])
    ],
    flavorFamilyType: familyType,
    flavorVariantIds: variants.map((item) => item.id).filter((id) => id != null)
  };
}

function prepareMenuFlavorFamilies(menuItems = []) {
  return MenuFlavors.collapse(menuItems, buildFlavorFamilyItem);
}

async function fetchMenusFromSupabase(signal) {
  const { url, anonKey } = SUPABASE_CONFIG;
  if (!url || !anonKey) throw new Error("Missing Supabase anon key");
  return normalizeMenuRows(await MenuLoader.readPublic(SUPABASE_CONFIG, MENU_BRANCH, signal));
}

// The public menu can fall back to the original sheets. These rows have no
// ordering IDs or flavor groups and must never enter a QR order.
async function fetchMenusFromGoogleSheet(signal) {
  const sheetId = "1xa9OZbctYnlbaAL8lKIgmefM5hvSw0Plk01lxp5G2fc";
  const gid = MENU_BRANCH === "uptown" ? "1679339826" : "0";
  const url = `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?gid=${gid}&tqx=out:json`;
  const res = await fetch(url, { signal });
  if (!res.ok) throw Object.assign(new Error("Backup menu request failed"), { status: res.status });
  const text = (await res.text()).trim();
  const data = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  return normalizeMenuRows((data.table?.rows || []).map((row, index) => {
    const [sort_order, category, label, name_ko, name_en, description, price, image_url, tags, ingredient] =
      (row.c || []).map(cell => String(cell?.v ?? "").trim());
    return { id: `backup-${index}`, sort_order, category, label, name_ko, name_en, description, price, image_url, tags, ingredient };
  }));
}

function formatPrice(value = "") {
  if (!value) return "";
  const normalized = String(value).trim();
  return normalized.startsWith("$") ? normalized : `$${normalized}`;
}

function formatMenuCardPrice(item) {
  const price = formatPrice(item?.price);
  return item?.flavorFamilyType && price ? `From ${price}` : price;
}

function parsePriceNumber(value = "") {
  const numeric = Number(String(value).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(numeric) ? numeric : 0;
}

function formatCurrency(value = 0) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD"
  }).format(Number(value) || 0);
}

function slugify(value = "") {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

function getMenuId(item) {
  if (item?.id != null && item.id !== "") return `menu-${item.id}`;
  const parts = [item.category, item.label, item.nameEn || item.nameKo];
  return slugify(parts.filter(Boolean).join("-")) || "menu-item";
}

function isDrinkCategory(category = "") {
  return String(category).trim().toLowerCase().includes("drink");
}

function getCategories(menuItems) {
  const ordered = [...menuItems].sort((a, b) => compareMenusByOrder("categorySortOrder", a, b));
  const unique = [...new Set(ordered.map((item) => MenuCategories.tab(item.category)).filter(Boolean))];
  return [...new Set([
    "All", ...unique.filter(isDrinkCategory), POPULAR_CATEGORY,
    ...unique.filter(category => !isDrinkCategory(category)), SPICY_CATEGORY, VEGAN_CATEGORY
  ])];
}

function getIngredientTagsForItem(item) {
  const values = Array.isArray(item.dietaryTags) ? item.dietaryTags : parseDietaryTagList(item.ingredient || "");
  return values
    .map((tag) => normalizeDietaryTag(tag))
    .filter((tag, index, array) => tag && array.indexOf(tag) === index);
}

function getVeganOptionTags(item) {
  const allowedTags = new Set(["vegetarian", "seafood", "egg", "dairy"]);
  return getIngredientTagsForItem(item).filter((tag) => allowedTags.has(tag));
}

function hasMenuTag(item, key) {
  return Array.isArray(item.tags) && item.tags.some((tag) => tag.key === key);
}

function getIngredientBadges(item) {
  const orderedTags = ["vegetarian", "seafood", "egg", "dairy", "chicken", "beef", "pork"];
  const labelMap = {
    vegetarian: "\u{1F331} Vegetarian",
    seafood: "\u{1F41F} Seafood",
    dairy: "\u{1F95B} Dairy",
    egg: "\u{1F95A} Egg",
    chicken: "\u{1F414} Chicken",
    beef: "\u{1F42E} Beef",
    pork: "\u{1F437} Pork"
  };
  const colorMap = {
    vegetarian: "green",
    seafood: "blue",
    dairy: "blue",
    egg: "red",
    chicken: "orange",
    beef: "brown",
    pork: "purple"
  };

  return orderedTags
    .filter((tag) => getIngredientTagsForItem(item).includes(tag))
    .map((tag) => ({
      label: labelMap[tag] || formatDietaryTag(tag),
      color: colorMap[tag] || "gray"
    }));
}

function getCompactTagLabel(tag = {}) {
  const label = String(tag.label || "").trim();
  const key = tag.key || getTagKey(label);
  const knownLabels = {
    spicy: "🌶️ Spicy",
    popular: "⭐ Popular",
    vegan: "🌱 Vegan",
    "ask-server": "🌱 Ask server",
    vegetarian: "🌱 Vegetarian",
    seafood: "🐟 Seafood",
    egg: "🥚 Egg",
    dairy: "🥛 Dairy",
    chicken: "🐔 Chicken",
    beef: "🐮 Beef",
    pork: "🐷 Pork"
  };
  if (knownLabels[key]) return knownLabels[key];
  return /[\p{L}\p{N}]/u.test(label) ? label : "";
}

function filterBySelectedCategory(menuItems, category) {
  const normalizedCategory = String(category || "").toLowerCase();

  if (normalizedCategory.includes("vegan")) {
    return menuItems.filter((item) =>
      item.tags.some((tag) => tag.key === "vegan" || tag.key === "ask-server")
    );
  }

  if (normalizedCategory.includes("spicy")) {
    return menuItems.filter((item) => item.tags.some((tag) => tag.key === "spicy"));
  }

  if (normalizedCategory.includes("popular")) {
    const popularFamilies = new Set(menuItems
      .filter(item => hasMenuTag(item, "popular"))
      .map(item => item.flavor_group?.id)
      .filter(Boolean));
    return menuItems.filter(item => hasMenuTag(item, "popular") || popularFamilies.has(item.flavor_group?.id));
  }

  if (category === "All") return menuItems;
  return menuItems.filter((item) => MenuCategories.tab(item.category) === category);
}

function getSubcategoriesByCategory(menuItems, category) {
  if (category === "All") return [];

  const normalizedCategory = String(category || "").toLowerCase();
  if (normalizedCategory.includes("spicy") || normalizedCategory.includes("popular")) {
    return [];
  }

  if (normalizedCategory.includes("vegan")) {
    return VEGAN_SUBOPTIONS;
  }

  const options = filterBySelectedCategory(menuItems, category)
    .map(MenuCategories.subtab)
    .filter(Boolean);

  return MenuCategories.labels(category, options);
}

function formatCategoryLabel(category) {
  const name = MenuCategories.display(category);
  return isDrinkCategory(category) ? `${name} 🍺` : name;
}

function matchesAllowedIngredients(item, selectedTags) {
  const allTags = getVeganOptionTags(item);
  const compareTags = allTags.filter((tag) => tag !== "vegetarian");
  const selected = [...selectedTags].map((tag) => normalizeDietaryTag(tag));
  const hasVegetarianFallback = allTags.includes("vegetarian") && hasMenuTag(item, "ask-server");

  if (!selected.length) return true;
  if (!compareTags.length) return true;
  if (hasVegetarianFallback) return true;

  return compareTags.every((tag) => selected.includes(tag));
}

function isDefaultVeganVisible(item) {
  const allTags = getVeganOptionTags(item);
  const hasVegetarian = allTags.includes("vegetarian");
  const compareTags = allTags.filter((tag) => tag !== "vegetarian");
  const hasVegetarianFallback = allTags.includes("vegetarian") && hasMenuTag(item, "ask-server");
  if (!hasVegetarian) return false;
  return !compareTags.length || hasVegetarianFallback;
}

function shouldUseAllOrder(category) {
  const normalizedCategory = String(category || "").toLowerCase();
  return category === "All"
    || normalizedCategory.includes("vegan")
    || normalizedCategory.includes("spicy")
    || normalizedCategory.includes("popular");
}

function compareMenusByOrder(field, a, b) {
  const orderA = Number.isFinite(Number(a[field])) ? Number(a[field]) : Number.MAX_SAFE_INTEGER;
  const orderB = Number.isFinite(Number(b[field])) ? Number(b[field]) : Number.MAX_SAFE_INTEGER;
  if (orderA !== orderB) return orderA - orderB;
  return (a.id || 0) - (b.id || 0);
}

function sortMenusForCurrentView(menuItems) {
  const field = shouldUseAllOrder(selectedCategory) ? "allSortOrder" : "categorySortOrder";
  return [...menuItems].sort((a, b) => compareMenusByOrder(field, a, b));
}

function filterMenus(menuItems) {
  let filtered = filterBySelectedCategory(menuItems, selectedCategory);
  const isVeganCategory = String(selectedCategory || "").toLowerCase().includes("vegan");

  if (isVeganCategory) {
    if (!selectedDietaryTags.size) {
      filtered = filtered.filter((item) => isDefaultVeganVisible(item));
    } else {
      filtered = filtered.filter((item) => matchesAllowedIngredients(item, selectedDietaryTags));
    }
    return sortMenusForCurrentView(filtered);
  }

  if (selectedSubcategory !== "All") {
    filtered = filtered.filter((item) =>
      MenuCategories.subtab(item).toLowerCase() === selectedSubcategory.toLowerCase()
    );
  }

  return sortMenusForCurrentView(filtered);
}

function scrollToCategoryStart() {
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function getCartItemCount() {
  return cartItems.reduce((sum, item) => sum + item.quantity, 0);
}

function getCartSubtotal() {
  return cartItems.reduce((sum, item) => sum + (item.unitPrice * item.quantity), 0);
}

function getCartTax() {
  return Number((getCartSubtotal() * ONTARIO_HST_RATE).toFixed(2));
}

function getCartTotal() {
  return Number((getCartSubtotal() + getCartTax()).toFixed(2));
}

function isFlavorCustomizationGroup(group) {
  return /flavou?r|taste|sauce|맛/i.test(`${group?.id || ""} ${group?.label || ""}`);
}

function isTteokbokkiMenu(item) {
  return /떡볶이|tteokbokki/i.test(`${item?.nameKo || ""} ${item?.nameEn || ""}`);
}

function isRemovalCustomizationGroup(group) {
  return /remove|without|hold|빼|제외/i.test(`${group?.id || ""} ${group?.label || ""}`);
}

function addTteokbokkiOtherRemovalOption(item, groups = []) {
  if (!isTteokbokkiMenu(item)) return groups;
  return groups.map((group) => {
    if (!isRemovalCustomizationGroup(group)) return group;
    const hasOther = group.options.some((option) => /other|기타/i.test(`${option.id} ${option.label}`));
    if (hasOther) return group;
    const options = [
      ...group.options,
      {
        id: "other-removal",
        label: "Other",
        priceDelta: 0,
        defaultSelected: false,
        description: "Please tell your server directly what you would like removed.",
        imageUrl: "",
        imageAlt: "",
        emoji: "",
        variantMenuId: null,
        variantNameKo: "",
        variantNameEn: "",
        variantDescription: "",
        variantIngredient: "",
        variantDietaryTags: [],
        variantTags: [],
        variantPrice: null
      }
    ];
    return {
      ...group,
      max: group.type === "multiple" ? options.length : group.max,
      options
    };
  });
}

function getMenuCustomizations(item) {
  const configuredGroups = normalizeMenuCustomizations(item?.customizations || []);
  if (configuredGroups.length) return addTteokbokkiOtherRemovalOption(item, configuredGroups);

  const menuName = `${item?.nameKo || ""} ${item?.nameEn || ""}`;
  if (!/떡볶이|tteokbokki/i.test(menuName)) return [];

  return addTteokbokkiOtherRemovalOption(item, normalizeMenuCustomizations([
    {
      id: "toppings",
      label: "Toppings",
      type: "multiple",
      max: 3,
      options: [
        { id: "cheese", label: "🧀 Cheese", priceDelta: 2 },
        { id: "boiled-egg", label: "🥚 Boiled egg", priceDelta: 1.5 },
        { id: "extra-fish-cake", label: "🍢 Extra fish cake", priceDelta: 2 }
      ]
    },
    {
      id: "remove-ingredients",
      label: "Remove ingredients",
      type: "multiple",
      options: [
        { id: "green-onion", label: "Green onion" },
        { id: "fish-cake", label: "Fish cake" },
        { id: "sesame-seeds", label: "Sesame seeds" }
      ]
    }
  ]));
}

function getMenuGallery(item) {
  const { primary } = menuDisplayNames(item);
  const flavorGroup = getMenuCustomizations(item).find(isFlavorCustomizationGroup);
  const flavorImages = flavorGroup
    ? flavorGroup.options.filter((option) => option.imageUrl).map((option) => ({
        imageUrl: option.imageUrl,
        imageAlt: option.imageAlt || option.label,
        label: option.label,
        emoji: option.emoji,
        groupId: flavorGroup.id,
        optionId: option.id,
        priceDelta: option.priceDelta,
        variantPrice: option.variantPrice,
        variantNameKo: option.variantNameKo,
        variantNameEn: option.variantNameEn,
        variantDescription: option.variantDescription,
        variantIngredient: option.variantIngredient,
        variantDietaryTags: option.variantDietaryTags,
        variantTags: option.variantTags
      }))
    : [];
  const extraImages = normalizeMenuImages(item?.galleryImages || []).map((image) => ({
    ...image,
    label: image.label || primary
  }));
  const primaryImage = item?.imageUrl
    ? [{
        imageUrl: item.imageUrl,
        imageAlt: primary,
        label: primary,
        emoji: "",
        groupId: "",
        optionId: ""
      }]
    : [];
  if (flavorImages.length) return flavorImages;
  return [...extraImages, ...primaryImage].filter((image) => image.imageUrl);
}

function buildCartKey(menuId, customizations = []) {
  const signature = customizations
    .map((option) => `${option.groupId}:${option.optionId}`)
    .sort()
    .join("|");
  return signature ? `${menuId}::${signature}` : menuId;
}

function formatCustomizationSummary(customizations = []) {
  return customizations
    .filter((option) => option.variantMenuId == null)
    .map((option) => `${option.groupLabel}: ${option.label}`)
    .join(" · ");
}

function getSentOrderRequests() {
  return guestSessionRequests.filter((request) => (
    request.kind === "order"
    && request.status !== "canceled"
  ));
}

function summarizeOrderRequests(requests = []) {
  const groupedItems = new Map();
  let itemCount = 0;
  let subtotal = 0;
  let tax = 0;
  let total = 0;

  requests.forEach((request) => {
    const requestSubtotal = Number(request.subtotal || 0);
    const requestTax = Number(request.tax || 0);
    const requestTotal = Number(request.total || 0);
    const fallbackSubtotal = requestSubtotal || Number((requestTotal / (1 + ONTARIO_HST_RATE)).toFixed(2));
    const fallbackTax = requestTax || Number((requestTotal - fallbackSubtotal).toFixed(2));
    subtotal += fallbackSubtotal;
    tax += fallbackTax;
    total += requestTotal;

    const requestItems = Array.isArray(request.items) ? request.items : [];
    const requestItemCount = Number(request.item_count || 0)
      || requestItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    itemCount += requestItemCount;

    requestItems.forEach((item) => {
      const quantity = Number(item.quantity || 0);
      const nameKo = String(item.nameKo || "").trim();
      const nameEn = String(item.nameEn || "").trim();
      const customizations = Array.isArray(item.customizations) ? item.customizations : [];
      const customizationKey = customizations
        .map((option) => `${option.groupId || option.groupLabel}:${option.optionId || option.label}`)
        .sort()
        .join("|");
      const key = String(
        item.cartKey
        || `${item.menuId || nameEn || nameKo || "menu-item"}::${customizationKey}`
      ).trim().toLowerCase();
      const lineTotal = Number(
        item.lineTotal ?? (Number(item.unitPrice || 0) * quantity)
      );
      const existing = groupedItems.get(key);
      if (existing) {
        existing.quantity += quantity;
        existing.lineTotal += lineTotal;
      } else {
        groupedItems.set(key, {
          nameKo,
          nameEn,
          quantity,
          lineTotal,
          customizations
        });
      }
    });
  });

  return {
    requests,
    items: [...groupedItems.values()],
    itemCount,
    subtotal: Number(subtotal.toFixed(2)),
    tax: Number(tax.toFixed(2)),
    total: Number(total.toFixed(2))
  };
}

function getSentOrderSummary() {
  return summarizeOrderRequests(getSentOrderRequests());
}

function getPartyOrderRequests() {
  const source = currentGuest?.party_id
    ? partySessionRequests
    : guestSessionRequests;
  return source.filter((request) => (
    request.kind === "order"
    && request.status !== "canceled"
  ));
}

function hasActiveDiningSession() {
  return Boolean(currentQrSession && !qrSessionLoadError && !guestPartyConflict);
}

function addToCart(menuId, customizations = []) {
  if (!hasActiveDiningSession()) {
    const message = getGuestPartyConflictMessage()
      || "This QR is not active yet. Please ask your server.";
    showRequestToast(message, { error: true });
    return false;
  }

  const menuItem = menuCards.find((item) => getMenuId(item) === menuId);
  if (!menuItem) return false;

  const selectedCustomizations = Array.isArray(customizations) ? customizations : [];
  const selectedVariant = selectedCustomizations.find((option) => option.variantMenuId != null);
  // Use the same cart line whether a flavor was grouped or shown alone by a filter.
  const rowId = selectedVariant ? getMenuId({ id: selectedVariant.variantMenuId }) : menuId;
  const addOns = selectedCustomizations.filter(option => option !== selectedVariant);
  const cartKey = buildCartKey(rowId, addOns);
  const basePrice = selectedVariant?.variantPrice != null
    ? Number(selectedVariant.variantPrice)
    : parsePriceNumber(menuItem.price) + Number(selectedVariant?.priceDelta || 0);
  const resolvedUnitPrice = addOns.reduce((sum, option) => sum + Number(option.priceDelta || 0), basePrice);

  const existing = cartItems.find((item) => item.cartKey === cartKey);
  if (existing) {
    existing.quantity += 1;
  } else {
    cartItems.push({
      menuId,
      cartKey,
      category: menuItem.category,
      nameKo: selectedVariant ? selectedVariant.variantNameKo : menuItem.nameKo,
      nameEn: selectedVariant ? selectedVariant.variantNameEn : menuItem.nameEn,
      romanizedName: selectedVariant ? selectedVariant.variantRomanizedName : menuItem.romanizedName,
      quantity: 1,
      unitPrice: Number(resolvedUnitPrice.toFixed(2)),
      imageUrl: selectedVariant?.imageUrl || menuItem.imageUrl,
      variantMenuId: selectedVariant?.variantMenuId ?? null,
      customizations: selectedCustomizations
    });
  }

  renderOrderSummary();
  return true;
}

function updateCartQuantity(cartKey, nextQuantity) {
  cartItems = cartItems
    .map((item) => item.cartKey === cartKey ? { ...item, quantity: nextQuantity } : item)
    .filter((item) => item.quantity > 0);

  renderOrderSummary();
}

function getDiningBranch() {
  return MENU_BRANCH;
}

function getLegacyGuestStorageKey(branch = getDiningBranch()) {
  return `${DINING_GUEST_STORAGE_PREFIX}:${branch}`;
}

function getGuestStorageKey(branch = getDiningBranch(), qrNumber = currentQrNumber) {
  const normalizedQr = normalizeQrNumber(qrNumber);
  return normalizedQr
    ? `${getLegacyGuestStorageKey(branch)}:qr-${normalizedQr}`
    : getLegacyGuestStorageKey(branch);
}

function getLegacyGuestCookieName(branch = getDiningBranch()) {
  return `${DINING_GUEST_STORAGE_PREFIX}_${String(branch || MENU_BRANCH).replace(/[^a-z0-9_-]/gi, "_")}`;
}

function getGuestCookieName(branch = getDiningBranch(), qrNumber = currentQrNumber) {
  const normalizedQr = normalizeQrNumber(qrNumber);
  return normalizedQr
    ? `${getLegacyGuestCookieName(branch)}_qr_${normalizedQr}`
    : getLegacyGuestCookieName(branch);
}

function readCookieValue(name) {
  const prefix = `${name}=`;
  const item = String(document.cookie || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return item ? decodeURIComponent(item.slice(prefix.length)) : "";
}

function writeCookieValue(name, value, maxAgeSeconds) {
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax`;
  } catch {
    // Local storage remains the primary persistence layer.
  }
}

function clearStoredGuestId(branch = getDiningBranch()) {
  try {
    window.localStorage.removeItem(getGuestStorageKey(branch));
    window.localStorage.removeItem(getLegacyGuestStorageKey(branch));
  } catch {
    // The cookie fallback is cleared below.
  }
  writeCookieValue(getGuestCookieName(branch), "", 0);
  writeCookieValue(getLegacyGuestCookieName(branch), "", 0);
}

function getDiningDeviceId() {
  let deviceId = "";
  try {
    deviceId = String(window.localStorage.getItem(DINING_DEVICE_STORAGE_KEY) || "");
  } catch {
    deviceId = "";
  }
  if (!deviceId) deviceId = readCookieValue(DINING_DEVICE_STORAGE_KEY);
  if (!/^[a-z0-9-]{16,80}$/i.test(deviceId)) {
    deviceId = globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `device-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
  }
  try {
    window.localStorage.setItem(DINING_DEVICE_STORAGE_KEY, deviceId);
  } catch {
    // Cookie fallback below keeps the device stable.
  }
  writeCookieValue(DINING_DEVICE_STORAGE_KEY, deviceId, 60 * 60 * 24 * 365);
  return deviceId;
}

function readStoredGuestId() {
  try {
    const storageKeys = [getGuestStorageKey(), getLegacyGuestStorageKey()];
    for (const key of storageKeys) {
      const value = JSON.parse(window.localStorage.getItem(key) || "null");
      const guestId = String(value?.guest_id || "");
      if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(guestId)) return guestId;
    }
  } catch {
    // Cookie fallback below handles unavailable or corrupt local storage.
  }
  const cookieNames = [getGuestCookieName(), getLegacyGuestCookieName()];
  for (const name of cookieNames) {
    const cookieGuestId = readCookieValue(name);
    if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(cookieGuestId)) return cookieGuestId;
  }
  return null;
}

function storeResolvedGuest(guest) {
  if (!guest?.guest_id) return;
  try {
    window.localStorage.setItem(getGuestStorageKey(), JSON.stringify({
      guest_id: guest.guest_id,
      display_code: guest.display_code,
      party_id: guest.party_id,
      qr_number: guest.qr_number,
      expires_at: guest.expires_at
    }));
  } catch {
    // Ordering still works when browser storage is unavailable.
  }
  writeCookieValue(getGuestCookieName(), guest.guest_id, 60 * 60 * 12);
}

function getGuestDeviceInfo() {
  const screenSize = window.screen
    ? `${window.screen.width || 0}x${window.screen.height || 0}`
    : "";
  return {
    deviceId: getDiningDeviceId(),
    userAgent: String(navigator.userAgent || "").slice(0, 500),
    platform: String(navigator.platform || "").slice(0, 100),
    language: String(navigator.language || "").slice(0, 40),
    screen: screenSize,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || ""
  };
}

function getGuestPartyConflict(error) {
  const payload = error?.rpcPayload || {};
  const errorText = [
    payload.message,
    payload.details,
    error?.message,
    error?.responseText
  ].filter(Boolean).join(" ");
  const isAlreadyPaid = /GUEST_ALREADY_PAID/i.test(errorText);
  if (!isAlreadyPaid && !/GUEST_PARTY_CONFLICT/i.test(errorText)) return null;

  let detail = {};
  if (payload.details && typeof payload.details === "string") {
    try {
      detail = JSON.parse(payload.details);
    } catch {
      detail = {};
    }
  } else if (payload.details && typeof payload.details === "object") {
    detail = payload.details;
  }
  return {
    reason: isAlreadyPaid ? "paid" : "party-conflict",
    guestId: String(detail.guest_id || readStoredGuestId() || ""),
    displayCode: String(detail.display_code || "").toUpperCase(),
    currentPartyId: Number(detail.current_party_id) || null,
    currentTableCode: String(detail.current_table_code || "").trim(),
    targetPartyId: Number(detail.target_party_id) || null,
    targetTableCode: String(detail.target_table_code || "").trim()
  };
}

function applyGuestPartyConflict(error) {
  const conflict = getGuestPartyConflict(error);
  if (!conflict) return false;
  guestPartyConflict = conflict;
  diningPartyArchitectureAvailable = true;
  currentGuest = null;
  currentQrSession = null;
  guestSessionRequests = [];
  partySessionRequests = [];
  qrSessionLoadError = false;
  return true;
}

function getGuestPartyConflictMessage(error = null) {
  const conflict = getGuestPartyConflict(error) || guestPartyConflict;
  if (!conflict) return "";
  if (conflict.reason === "paid") {
    const guestLabel = conflict.displayCode ? `Guest ${conflict.displayCode}` : "This Guest";
    return `${guestLabel}'s bill is paid. Scan the QR for a newly assigned table to start a new bill on this device.`;
  }
  const tableLabel = conflict.currentTableCode
    ? `Table ${conflict.currentTableCode}`
    : "another active table";
  const guestLabel = conflict.displayCode ? ` (Guest ${conflict.displayCode})` : "";
  return `This device still has an unpaid bill at ${tableLabel}${guestLabel}. Finish payment before ordering from another Party.`;
}

async function callDiningRpc(functionName, payload) {
  const { url, anonKey } = SUPABASE_CONFIG;
  const response = await fetch(`${url}/rest/v1/rpc/${functionName}`, {
    method: "POST",
    headers: await getDiningApiHeaders({ json: true }),
    body: JSON.stringify(payload)
  });
  const responseText = await response.text();
  if (!response.ok) {
    const error = new Error(`${functionName} failed (${response.status}): ${responseText}`);
    error.status = response.status;
    error.responseText = responseText;
    try {
      error.rpcPayload = JSON.parse(responseText);
    } catch {
      error.rpcPayload = null;
    }
    throw error;
  }
  return responseText ? JSON.parse(responseText) : null;
}

function applyResolvedDiningGuest(resolvedGuest) {
  // A QR can be reassigned between two checks, without an inactive response.
  if (orderGuestId !== resolvedGuest?.guest_id) {
    orderGuestId = resolvedGuest?.guest_id;
    cartItems = [];
    document.getElementById("orderStatus").textContent = "";
    if (isServerModalOpen) closeServerModal();
  }
  guestPartyConflict = null;
  currentGuest = resolvedGuest;
  currentQrSession = resolvedGuest ? {
    id: Number(resolvedGuest.qr_session_id) || null,
    branch: getDiningBranch(),
    qr_number: Number(resolvedGuest.qr_number),
    table_code: String(resolvedGuest.table_code || ""),
    table_id: Number(resolvedGuest.table_id),
    party_id: Number(resolvedGuest.party_id),
    status: "active"
  } : null;
  if (resolvedGuest) storeResolvedGuest(resolvedGuest);
}

async function resolveDiningGuest() {
  if (!currentQrNumber) return null;
  if (guestResolvePromise) return guestResolvePromise;

  const resolveOnce = async () => {
    const resolved = await callDiningRpc("resolve_dining_guest", {
      p_branch: getDiningBranch(),
      p_qr_number: currentQrNumber,
      p_guest_id: readStoredGuestId(),
      p_device_info: getGuestDeviceInfo(),
      p_current_page: `${window.location.pathname}${window.location.search}`.slice(0, 300)
    });
    if (resolved && (
      Number(resolved.qr_number) !== currentQrNumber || !resolved.guest_id
      || resolved.party_status !== "ACTIVE" || resolved.guest_status !== "ACTIVE"
    )) {
      throw new Error("No active guest for this QR");
    }
    diningPartyArchitectureAvailable = true;
    applyResolvedDiningGuest(resolved);
    return resolved;
  };

  const lockName = `ehwa-dining-guest:${getDiningBranch()}`;
  guestResolvePromise = globalThis.navigator?.locks?.request
    ? navigator.locks.request(lockName, resolveOnce)
    : resolveOnce();
  try {
    return await guestResolvePromise;
  } finally {
    guestResolvePromise = null;
  }
}

async function fetchGuestNotifications() {
  if (!currentGuest?.guest_id || !diningPartyArchitectureAvailable) return [];
  const notifications = await callDiningRpc("get_dining_guest_notifications", {
    p_branch: getDiningBranch(),
    p_guest_id: currentGuest.guest_id
  });
  return Array.isArray(notifications) ? notifications : [];
}

async function showAndReadGuestNotifications() {
  const notifications = await fetchGuestNotifications();
  if (!notifications.length) return;
  const newest = notifications[notifications.length - 1];
  if (Number(newest.id) > lastNotificationId) {
    lastNotificationId = Number(newest.id);
    showRequestToast([newest.title, newest.message].filter(Boolean).join(" · "));
  }
  await callDiningRpc("read_dining_guest_notifications", {
    p_branch: getDiningBranch(),
    p_guest_id: currentGuest.guest_id,
    p_notification_ids: notifications.map((notification) => Number(notification.id)).filter(Number.isFinite)
  });
}

function formatGuestRequestTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Time unavailable";
  return new Intl.DateTimeFormat("en-CA", {
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

function getOrderStatusMeta(status = "new") {
  const normalized = String(status || "new").toLowerCase();
  if (normalized === "canceled") {
    return {
      label: "Canceled",
      detail: "This order was canceled.",
      step: 0,
      tone: "canceled"
    };
  }
  if (normalized === "completed") {
    return {
      label: "Served",
      detail: "This order has been served.",
      step: 2,
      tone: "finished"
    };
  }
  if (["acknowledged", "preparing", "ready"].includes(normalized)) {
    return {
      label: "Preparing",
      detail: "The restaurant confirmed this order and is preparing it.",
      step: 1,
      tone: "confirmed"
    };
  }
  return {
    label: "Sent",
    detail: "Sent successfully. Waiting for the restaurant to confirm it.",
    step: 0,
    tone: "waiting"
  };
}

function getOrderItemSummary(request) {
  const items = Array.isArray(request?.items) ? request.items : [];
  return items.map((item) => {
    const quantity = Number(item.quantity || 0);
    const name = item.nameEn || item.nameKo || "Menu item";
    const options = formatCustomizationSummary(item.customizations || []);
    return `${quantity}× ${name}${options ? ` (${options})` : ""}`;
  }).join(" · ") || "Order details";
}

function renderStatusSection() {
  const historyEl = document.getElementById("guestOrderHistory");
  const summaryEl = document.getElementById("statusSummary");
  const updatedEl = document.getElementById("statusLastUpdated");
  if (!historyEl || !summaryEl || !updatedEl) return;

  const requests = guestSessionRequests
    .filter((request) => request.kind === "order")
    .slice()
    .sort((a, b) => {
      const servedDifference = Number(a.status === "completed") - Number(b.status === "completed");
      return servedDifference || new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
  const latest = requests.find((request) => !["completed", "canceled"].includes(request.status))
    || requests.slice().sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))[0];
  const latestMeta = latest ? getOrderStatusMeta(latest.status) : null;
  summaryEl.textContent = latest
    ? `${latestMeta.label} · Order #${latest.id || "—"}`
    : "Waiting for orders";
  updatedEl.textContent = latest?.updated_at
    ? `Updated ${formatGuestRequestTime(latest.updated_at)}`
    : "—";

  if (!requests.length) {
    historyEl.innerHTML = `<div class="guest-order-history-empty">No orders from this device yet.</div>`;
    return;
  }

  historyEl.innerHTML = requests.map((request) => {
    const meta = getOrderStatusMeta(request.status);
    if (request.status === "completed") {
      return `
        <article class="guest-order-card is-finished is-served-compact">
          <div class="guest-order-card-top">
            <strong>Order #${escapeHtml(request.id || "—")} · Served</strong>
            <time>${escapeHtml(formatGuestRequestTime(request.created_at))}</time>
          </div>
          <div class="guest-order-items">${escapeHtml(getOrderItemSummary(request))}</div>
          <div class="guest-order-card-meta">
            <strong>${escapeHtml(formatCurrency(request.total))}</strong>
          </div>
        </article>
      `;
    }
    const steps = ["Sent", "Preparing", "Served"]
      .map((label, index) => {
        const classes = [
          index < meta.step ? "is-done" : "",
          index === meta.step ? "is-current" : ""
        ].filter(Boolean).join(" ");
        return `<span class="guest-order-step ${classes}">${label}</span>`;
      })
      .join("");
    const cardClasses = [
      "guest-order-card",
      meta.tone === "waiting" ? "is-waiting" : "",
      meta.tone === "confirmed" ? "is-confirmed" : "",
      meta.tone === "finished" ? "is-finished" : "",
      meta.tone === "canceled" ? "is-canceled" : ""
    ].filter(Boolean).join(" ");

    return `
      <article class="${cardClasses}">
        <div class="guest-order-card-top">
          <strong>Order #${escapeHtml(request.id || "—")}</strong>
          <time>${escapeHtml(formatGuestRequestTime(request.created_at))}</time>
        </div>
        <div class="guest-order-items">${escapeHtml(getOrderItemSummary(request))}</div>
        <div class="guest-order-status-line">
          <span class="guest-order-status-chip ${meta.tone === "confirmed" ? "is-confirmed" : ""} ${meta.tone === "finished" ? "is-finished" : ""}">${escapeHtml(meta.label)}</span>
          <span class="guest-order-status-copy">${escapeHtml(meta.detail)}</span>
        </div>
        <div class="guest-order-progress" aria-label="Order progress">${steps}</div>
        <div class="guest-order-card-meta">
          <span>${escapeHtml(request.item_count || 0)} item${request.item_count === 1 ? "" : "s"}</span>
          <strong>${escapeHtml(formatCurrency(request.total))}</strong>
        </div>
      </article>
    `;
  }).join("");
}

function isCurrentDeviceOrder(request) {
  if (!currentGuest?.guest_id) return false;
  return request.guest_id === currentGuest.guest_id;
}

function renderFinalBill() {
  const tableTotalEl = document.getElementById("finalBillTableTotal");
  const deviceTotalEl = document.getElementById("finalBillDeviceTotal");
  const tableMetaEl = document.getElementById("finalBillTableMeta");
  const deviceMetaEl = document.getElementById("finalBillDeviceMeta");
  const subtotalEl = document.getElementById("finalBillSubtotal");
  const taxEl = document.getElementById("finalBillTax");
  const tableLabelEl = document.getElementById("finalBillTableLabel");
  const guestLabelEl = document.getElementById("finalBillGuestLabel");
  const menuTableContextEl = document.getElementById("menuTableContext");
  const orderListEl = document.getElementById("finalBillOrderList");
  if (!tableTotalEl || !deviceTotalEl || !tableMetaEl || !deviceMetaEl || !subtotalEl || !taxEl || !tableLabelEl || !guestLabelEl || !orderListEl) return;

  const tableCode = currentQrSession?.table_code || document.getElementById("tableCode")?.value || "—";
  const partyOrders = getPartyOrderRequests();
  const deviceOrders = partyOrders.filter(isCurrentDeviceOrder);
  const tableSummary = summarizeOrderRequests(partyOrders);
  const deviceSummary = summarizeOrderRequests(deviceOrders);
  const billLines = partyOrders.flatMap((request) => {
    const isMine = isCurrentDeviceOrder(request);
    const items = Array.isArray(request.items) ? request.items : [];
    if (!items.length) {
      return [{
        name: `Order #${request.id || "—"}`,
        quantity: Math.max(1, Number(request.item_count || 1)),
        lineTotal: Number(request.subtotal || request.total || 0),
        isMine,
        tableCode: request.table_code || tableCode
      }];
    }
    return items.map((item) => ({
      name: item.nameEn || item.nameKo || "Menu item",
      quantity: Math.max(0, Number(item.quantity || 0)),
      lineTotal: Number(item.lineTotal ?? (Number(item.unitPrice || 0) * Number(item.quantity || 0))),
      customizations: Array.isArray(item.customizations) ? item.customizations : [],
      isMine,
      tableCode: request.table_code || tableCode
    }));
  });

  tableLabelEl.textContent = `Table ${tableCode}`;
  guestLabelEl.textContent = currentGuest?.display_code
    ? `Guest ${currentGuest.display_code} · this device`
    : "This device";
  if (menuTableContextEl) menuTableContextEl.textContent = `Table ${tableCode}`;
  tableTotalEl.textContent = formatCurrency(tableSummary.total);
  deviceTotalEl.textContent = formatCurrency(deviceSummary.total);
  subtotalEl.textContent = formatCurrency(tableSummary.subtotal);
  taxEl.textContent = formatCurrency(tableSummary.tax);
  tableMetaEl.textContent = `${tableSummary.itemCount} item${tableSummary.itemCount === 1 ? "" : "s"} · current session only`;
  deviceMetaEl.textContent = `Your total · ${deviceOrders.length} order${deviceOrders.length === 1 ? "" : "s"}`;

  if (!billLines.length) {
    orderListEl.innerHTML = `<div class="final-bill-empty">No sent orders in this session yet. New items will appear after you send them.</div>`;
    return;
  }

  orderListEl.innerHTML = billLines.map((item) => {
    const customizationSummary = formatCustomizationSummary(item.customizations || []);
    return `
      <div class="final-bill-line ${item.isMine ? "is-mine" : ""}">
        <div class="final-bill-line-copy">
          <strong>${escapeHtml(item.quantity)}× ${escapeHtml(item.name)}</strong>
          ${customizationSummary ? `<small>${escapeHtml(customizationSummary)}</small>` : ""}
          <small>${item.isMine ? '<span class="final-bill-mine-tag">Mine</span>' : ""}Table ${escapeHtml(item.tableCode || "—")}</small>
        </div>
        <strong class="final-bill-line-price">${escapeHtml(formatCurrency(item.lineTotal))}</strong>
      </div>
    `;
  }).join("");
}

function renderGuestOrderHistory() {
  renderStatusSection();
  renderFinalBill();
  renderOrderSummary();
}

function showQrNotice(text) {
  const notice = document.getElementById("qrNotice");
  if (!notice) return;
  notice.hidden = !text;
  notice.querySelector("span").textContent = text || "";
}

function syncQrSessionUi() {
  const panel = document.getElementById("guestSessionPanel");
  const number = document.getElementById("guestQrNumber");
  const title = document.getElementById("guestSessionTitle");
  const message = document.getElementById("guestSessionMessage");
  const billLink = document.getElementById("guestBillLink");
  const canOrder = hasActiveDiningSession();
  document.body.dataset.qrState = !currentQrNumber ? "missing" : guestPartyConflict ? "conflict"
    : qrSessionLoadError ? "unavailable" : canOrder ? "active" : "inactive";
  const modeChanged = document.body.classList.contains("ordering-enabled") !== canOrder;
  document.body.classList.toggle("ordering-enabled", canOrder);
  if (modeChanged && selectedMenuDetailId) {
    const item = menuCards.find((candidate) => getMenuId(candidate) === selectedMenuDetailId);
    if (item) renderMenuDetailCustomizations(item);
  }
  if (!canOrder) {
    if (isServerModalOpen) closeServerModal();
    if (document.body.classList.contains("is-detail-view")) setActiveSection("menuSection");
  }
  if (!panel || !number || !title || !message) return;

  number.textContent = currentQrNumber ? String(currentQrNumber).padStart(2, "0") : "--";
  panel.classList.toggle("is-inactive", !canOrder);
  panel.classList.toggle("is-conflict", Boolean(guestPartyConflict));

  if (!currentQrNumber) {
    title.textContent = "QR number required";
    message.textContent = "Open this menu by scanning one of the numbered dining QR cards.";
  } else if (guestPartyConflict) {
    const currentTable = guestPartyConflict.currentTableCode || "another table";
    const guestCode = guestPartyConflict.displayCode ? `Guest ${guestPartyConflict.displayCode} · ` : "";
    title.textContent = guestPartyConflict.reason === "paid"
      ? `${guestCode}Bill already paid`
      : `${guestCode}Already active at Table ${currentTable}`;
    message.textContent = getGuestPartyConflictMessage();
  } else if (qrSessionLoadError) {
    title.textContent = `QR ${String(currentQrNumber).padStart(2, "0")} unavailable`;
    message.textContent = "The QR system could not be reached. Please ask your server.";
  } else if (!currentQrSession) {
    title.textContent = `QR ${String(currentQrNumber).padStart(2, "0")} is not active`;
    message.textContent = "Please ask your server to start this table before ordering.";
  } else {
    const guestCode = currentGuest?.display_code ? `Guest ${currentGuest.display_code} · ` : "";
    title.textContent = `${guestCode}Table ${currentQrSession.table_code || "-"}`;
    message.textContent = currentGuest
      ? "Ordering is open. Only this active table session appears here; the next QR activation starts empty."
      : "Ordering is open for this table. Status and Final Bill show what has been sent in this session.";
    const tableCodeInput = document.getElementById("tableCode");
    if (tableCodeInput && currentQrSession.table_code) {
      tableCodeInput.value = currentQrSession.table_code;
    }
  }

  // The status tab is hidden until the QR is active.
  showQrNotice(currentQrNumber && !canOrder && !isQrSessionRefreshing ? message.textContent : "");
  if (billLink) {
    billLink.hidden = guestPartyConflict?.reason === "paid"
      || (!currentGuest && !guestPartyConflict?.guestId);
    billLink.href = `../cashier.html?store=${encodeURIComponent(getDiningBranch())}&qr=${encodeURIComponent(currentQrNumber || "")}`;
  }

  document.querySelectorAll("#serverCallBtn, #serverModalConfirmBtn").forEach((button) => {
    button.disabled = !canOrder || isDiningRequestSubmitting;
  });
  const detailAddButton = document.getElementById("menuDetailAdd");
  if (detailAddButton && selectedMenuDetailId) syncMenuDetailSelectionState();
  const orderSubmitButton = document.getElementById("orderSubmitBtn");
  if (orderSubmitButton) {
    orderSubmitButton.disabled = !canOrder || isDiningRequestSubmitting || !cartItems.length;
  }
  renderGuestOrderHistory();
}

function normalizeDiningRequest(request = {}) {
  return {
    ...request,
    id: Number(request.id),
    party_id: request.party_id == null ? null : Number(request.party_id),
    guest_id: request.guest_id ? String(request.guest_id) : null,
    table_id: request.table_id == null ? null : Number(request.table_id),
    item_count: Number(request.item_count || 0),
    subtotal: Number(request.subtotal || 0),
    tax: Number(request.tax || 0),
    total: Number(request.total || 0),
    items: Array.isArray(request.items) ? request.items : [],
    status: String(request.status || "new").toLowerCase(),
    kind: String(request.kind || "service").toLowerCase()
  };
}

function normalizeDiningRequests(rows = []) {
  return (Array.isArray(rows) ? rows : []).map(normalizeDiningRequest);
}

async function fetchGuestSessionRequests({ guestId = null, sessionId = null } = {}) {
  const ownedGuestId = guestId || currentGuest?.guest_id;
  if (!ownedGuestId) return [];
  return normalizeDiningRequests(await callDiningRpc("get_dining_guest_requests", {
    p_branch: getDiningBranch(),
    p_guest_id: ownedGuestId,
    p_party_id: null,
    p_request_ids: null,
    p_index_only: false,
    p_limit: 50
  }));
}

async function fetchPartySessionRequests({ partyId = null, guestId = null, sessionId = null } = {}) {
  const ownedGuestId = guestId || currentGuest?.guest_id;
  if (!ownedGuestId) return [];
  return normalizeDiningRequests(await callDiningRpc("get_dining_guest_requests", {
    p_branch: getDiningBranch(),
    p_guest_id: ownedGuestId,
    p_party_id: partyId || null,
    p_request_ids: null,
    p_index_only: false,
    p_limit: 100
  }));
}

async function fetchDiningRequestsByIds(requestIds = []) {
  const ids = [...new Set(requestIds.map(Number).filter(Number.isFinite))];
  if (!ids.length || !currentGuest?.guest_id) return [];
  return normalizeDiningRequests(await callDiningRpc("get_dining_guest_requests", {
    p_branch: getDiningBranch(),
    p_guest_id: currentGuest.guest_id,
    p_party_id: currentGuest.party_id || null,
    p_request_ids: ids,
    p_index_only: false,
    p_limit: ids.length
  }));
}

async function fetchPartyRequestIndex(partyId) {
  const numericPartyId = Number(partyId);
  if (!Number.isFinite(numericPartyId) || !currentGuest?.guest_id) return [];
  const rows = await callDiningRpc("get_dining_guest_requests", {
    p_branch: getDiningBranch(),
    p_guest_id: currentGuest.guest_id,
    p_party_id: numericPartyId,
    p_request_ids: null,
    p_index_only: true,
    p_limit: 100
  });
  return Array.isArray(rows) ? rows : [];
}

function syncGuestRequestsFromPartyRequests() {
  const hasGuestOwnership = partySessionRequests.some((request) => request.guest_id);
  guestSessionRequests = hasGuestOwnership && currentGuest?.guest_id
    ? partySessionRequests.filter((request) => request.guest_id === currentGuest.guest_id)
    : partySessionRequests;
}

async function reconcilePartySessionRequests(partyId) {
  const indexRows = await fetchPartyRequestIndex(partyId);
  const remoteIds = new Set(indexRows.map((row) => Number(row.id)).filter(Number.isFinite));
  const localById = new Map(partySessionRequests.map((request) => [Number(request.id), request]));
  const changedIds = indexRows
    .filter((row) => {
      const local = localById.get(Number(row.id));
      return !local || String(local.updated_at || "") !== String(row.updated_at || "");
    })
    .map((row) => Number(row.id));
  const changedRows = changedIds.length ? await fetchDiningRequestsByIds(changedIds) : [];
  changedIds.forEach((id) => localById.delete(id));
  [...localById.keys()].filter((id) => !remoteIds.has(id)).forEach((id) => localById.delete(id));
  changedRows.forEach((request) => localById.set(Number(request.id), request));
  partySessionRequests = [...localById.values()]
    .sort((left, right) => new Date(right.created_at || 0) - new Date(left.created_at || 0))
    .slice(0, 100);
  syncGuestRequestsFromPartyRequests();
  return partySessionRequests;
}

async function refreshChangedDiningRequests(requestChanges) {
  const ids = [...requestChanges.keys()].map(Number).filter(Number.isFinite);
  if (!ids.length) return;
  const rows = await fetchDiningRequestsByIds(ids);
  const refreshedById = new Map(rows.map((request) => [Number(request.id), request]));
  const changedIds = new Set(ids);
  partySessionRequests = partySessionRequests
    .filter((request) => !changedIds.has(Number(request.id)))
    .concat([...refreshedById.values()])
    .sort((left, right) => new Date(right.created_at || 0) - new Date(left.created_at || 0))
    .slice(0, 100);
  syncGuestRequestsFromPartyRequests();
  renderGuestOrderHistory();
}

function isCurrentDiningChange(change = {}) {
  if (String(change.branch || "").toLowerCase() !== getDiningBranch()) return false;
  const partyId = Number(currentGuest?.party_id || currentQrSession?.party_id);
  const tableId = Number(currentGuest?.table_id || currentQrSession?.table_id);
  const qrSessionId = Number(currentGuest?.qr_session_id || currentQrSession?.id);
  const changePartyId = Number(change.party_id);
  const changeTableId = Number(change.table_id);
  const changeQrSessionId = Number(change.qr_session_id);
  const changeQrNumber = Number(change.qr_number);

  return (Number.isFinite(partyId) && changePartyId === partyId)
    || (Number.isFinite(tableId) && changeTableId === tableId)
    || (Number.isFinite(qrSessionId) && changeQrSessionId === qrSessionId)
    || (Number.isFinite(currentQrNumber) && changeQrNumber === currentQrNumber);
}

function hasPendingDiningRealtimeRefresh() {
  return diningRealtimePendingSession
    || diningRealtimePendingNotifications
    || diningRealtimePendingRequestChanges.size > 0;
}

function scheduleDiningRealtimeRefresh() {
  if (diningRealtimeRefreshTimer) return;
  diningRealtimeRefreshTimer = window.setTimeout(() => {
    diningRealtimeRefreshTimer = null;
    flushDiningRealtimeRefresh().catch((error) => {
      window.ehwaReportError?.("realtime", error);
      console.error("Dining Realtime refresh failed", error);
    });
  }, DINING_REALTIME_DEBOUNCE_MS);
}

async function flushDiningRealtimeRefresh() {
  if (diningRealtimeRefreshInFlight || isQrSessionRefreshing) {
    scheduleDiningRealtimeRefresh();
    return;
  }
  diningRealtimeRefreshInFlight = true;
  const refreshSession = diningRealtimePendingSession;
  const refreshNotifications = diningRealtimePendingNotifications;
  const requestChanges = new Map(diningRealtimePendingRequestChanges);
  diningRealtimePendingSession = false;
  diningRealtimePendingNotifications = false;
  diningRealtimePendingRequestChanges.clear();

  try {
    if (refreshSession) {
      await refreshQrSession({ reconcileOnly: true });
    } else {
      const refreshes = [];
      if (requestChanges.size) refreshes.push(refreshChangedDiningRequests(requestChanges));
      if (refreshNotifications) refreshes.push(showAndReadGuestNotifications());
      await Promise.all(refreshes);
    }
  } finally {
    diningRealtimeRefreshInFlight = false;
    if (hasPendingDiningRealtimeRefresh()) scheduleDiningRealtimeRefresh();
  }
}

function handleDiningRealtimeChange(message = {}) {
  const change = message.payload || message;
  if (!isCurrentDiningChange(change)) return;
  const entity = String(change.entity || "");
  const operation = String(change.operation || "UPDATE").toUpperCase();

  if (entity === DINING_REQUESTS_TABLE) {
    const requestId = Number(change.id || change.request_id);
    if (Number.isFinite(requestId)) diningRealtimePendingRequestChanges.set(requestId, operation);
  } else if (entity === "dining_notifications") {
    diningRealtimePendingNotifications = true;
  } else if ([
    DINING_QR_SESSIONS_TABLE,
    "dining_parties",
    "dining_guests",
    "dining_party_qrs",
    "dining_party_tables",
    "dining_tables",
    "dining_payments",
    "dining_order_item_adjustments"
  ].includes(entity)) {
    diningRealtimePendingSession = true;
  } else {
    return;
  }
  scheduleDiningRealtimeRefresh();
}

function queueDiningReconciliation() {
  diningRealtimePendingSession = true;
  diningRealtimePendingNotifications = true;
  scheduleDiningRealtimeRefresh();
}

async function startDiningRealtime() {
  if (diningRealtimeChannel || !window.supabase?.createClient) return;
  const branch = getDiningBranch();
  const partyId = Number(currentGuest?.party_id || currentQrSession?.party_id);
  if (!Number.isFinite(partyId) || partyId <= 0) return;
  diningRealtimeTopic = `dining:${branch}:party:${partyId}`;
  const session = await ensureDiningAuth();
  diningRealtimeClient = getDiningSupabaseClient();
  await diningRealtimeClient.realtime.setAuth(session.access_token);
  diningRealtimeChannel = diningRealtimeClient
    .channel(diningRealtimeTopic, {
      config: { broadcast: { self: false }, private: true }
    })
    .on("broadcast", { event: "dining_changed" }, handleDiningRealtimeChange)
    .subscribe((status, error) => {
      const previousStatus = diningRealtimeStatus;
      diningRealtimeStatus = status;
      if (status === "SUBSCRIBED") {
        // Initial subscription and every reconnect reconcile against DB state.
        if (previousStatus !== "SUBSCRIBED") queueDiningReconciliation();
      } else if (error) {
        console.error("Dining Realtime subscription failed", error);
      }
    });

  if (!diningReconcileHandle) {
    diningReconcileHandle = window.setInterval(() => {
      if (!document.hidden) queueDiningReconciliation();
    }, DINING_RECONCILE_MS);
  }
}

function stopDiningRealtime() {
  window.clearTimeout(diningRealtimeRefreshTimer);
  window.clearInterval(diningReconcileHandle);
  diningRealtimeRefreshTimer = null;
  diningReconcileHandle = null;
  if (diningRealtimeClient && diningRealtimeChannel) {
    diningRealtimeClient.removeChannel(diningRealtimeChannel).catch(error => {
      window.ehwaReportError?.("realtime", error);
    });
  }
  diningRealtimeChannel = null;
  diningRealtimeTopic = null;
  diningRealtimeStatus = "DISCONNECTED";
}

function refreshQrSession(options) {
  return updateQrSession(options).catch(error => {
    // UI failures in the final render also need a handler on timer/visibility refreshes.
    window.ehwaReportError?.("qr-render", error);
    const message = document.getElementById("guestSessionMessage");
    if (message) message.textContent = "Could not update this table. Please refresh or ask your server.";
    showQrNotice("Could not update this table. Please refresh or ask your server.");
  });
}

async function updateQrSession({ manual = false, reconcileOnly = false } = {}) {
  if (isQrSessionRefreshing) return;
  const refreshButton = document.getElementById("guestOrdersRefresh");
  const checkButton = document.getElementById("checkQr");
  isQrSessionRefreshing = true;
  if (checkButton) checkButton.disabled = true;
  if (manual && refreshButton) refreshButton.disabled = true;

  try {
    const previousPartyId = Number(currentGuest?.party_id);
    try {
      const resolvedGuest = await resolveDiningGuest();
      const resolvedPartyId = Number(resolvedGuest?.party_id);
      const canReconcile = Boolean(
        reconcileOnly
        && partyRequestsInitialized
        && Number.isFinite(previousPartyId)
        && previousPartyId === resolvedPartyId
      );
      partySessionRequests = resolvedGuest
        ? canReconcile
          ? await reconcilePartySessionRequests(resolvedPartyId)
          : await fetchPartySessionRequests({
            partyId: resolvedGuest.party_id,
            guestId: resolvedGuest.guest_id
          })
        : [];
      partyRequestsInitialized = Boolean(resolvedGuest);
      syncGuestRequestsFromPartyRequests();
      const expectedTopic = resolvedGuest?.party_id
        ? `dining:${getDiningBranch()}:party:${Number(resolvedGuest.party_id)}`
        : null;
      if (diningRealtimeChannel && diningRealtimeTopic !== expectedTopic) stopDiningRealtime();
      if (!diningRealtimeChannel && expectedTopic) {
        startDiningRealtime().catch((error) => {
          window.ehwaReportError?.("realtime", error);
          console.error("Dining Realtime setup failed; using recovery sync.", error);
        });
      }
      showAndReadGuestNotifications().catch((error) => {
        window.ehwaReportError?.("qr-notifications", error);
        console.error("Guest notification refresh failed", error);
      });
    } catch (error) {
      if (applyGuestPartyConflict(error)) {
        try {
          guestSessionRequests = guestPartyConflict?.reason !== "paid" && guestPartyConflict?.guestId
            ? await fetchGuestSessionRequests({ guestId: guestPartyConflict.guestId })
            : [];
          partySessionRequests = guestSessionRequests;
        } catch (historyError) {
          console.error("Existing Guest bill refresh failed", historyError);
          guestSessionRequests = [];
          partySessionRequests = [];
          partyRequestsInitialized = false;
        }
        return;
      }
      if (/not assigned to an active (?:party|table)/i.test(String(error?.message || ""))) {
        diningPartyArchitectureAvailable = true;
        guestPartyConflict = null;
        clearStoredGuestId();
        currentGuest = null;
        currentQrSession = null;
        guestSessionRequests = [];
        partySessionRequests = [];
        partyRequestsInitialized = false;
        qrSessionLoadError = false;
        stopDiningRealtime();
        return;
      }
      throw error;
    }
    qrSessionLoadError = false;
  } catch (error) {
    window.ehwaReportError?.("qr-refresh", error);
    if (!qrSessionLoadError) console.error("QR session refresh failed", error);
    guestPartyConflict = null;
    currentQrSession = null;
    currentGuest = null;
    guestSessionRequests = [];
    partySessionRequests = [];
    partyRequestsInitialized = false;
    qrSessionLoadError = true;
  } finally {
    isQrSessionRefreshing = false;
    if (checkButton) checkButton.disabled = false;
    if (refreshButton) refreshButton.disabled = false;
    syncQrSessionUi();
  }
}

async function requireActiveQrSession() {
  if (!hasActiveDiningSession()) throw new Error("This QR is not active");
  const guestId = currentGuest.guest_id;
  try {
    const resolvedGuest = await resolveDiningGuest();
    if (!resolvedGuest || !currentQrSession) throw new Error("This QR is not active");
    if (resolvedGuest.guest_id !== guestId) throw new Error("The table session changed");
    qrSessionLoadError = false;
    syncQrSessionUi();
    return currentQrSession;
  } catch (error) {
    applyGuestPartyConflict(error);
    if (/not assigned to an active (?:party|table)/i.test(String(error?.message || ""))) {
      clearStoredGuestId();
    }
    currentQrSession = null;
    currentGuest = null;
    guestSessionRequests = [];
    partySessionRequests = [];
    partyRequestsInitialized = false;
    stopDiningRealtime();
    qrSessionLoadError = false;
    syncQrSessionUi();
    throw error;
  }
}

function setInitialOrderFields() {
  const tableCodeInput = document.getElementById("tableCode");
  const guestCountInput = document.getElementById("guestCount");
  const storeInput = document.getElementById("storeSelect");
  const searchParams = new URLSearchParams(window.location.search);
  const requestedTable = (searchParams.get("table") || searchParams.get("t") || "").trim();
  const requestedGuests = Number(searchParams.get("guests") || searchParams.get("party") || 0);
  currentQrNumber = matchesDiningLocation(searchParams) ? normalizeQrNumber(searchParams.get("qr") || searchParams.get("q")) : null;

  if (tableCodeInput && currentQrNumber) {
    tableCodeInput.value = `QR-${String(currentQrNumber).padStart(2, "0")}`;
  } else if (tableCodeInput && requestedTable) {
    tableCodeInput.value = requestedTable.slice(0, 40);
  }

  if (guestCountInput && Number.isFinite(requestedGuests) && requestedGuests > 0) {
    guestCountInput.value = String(Math.min(Math.round(requestedGuests), 100));
  }

  if (storeInput) storeInput.value = MENU_BRANCH;

  if (tableCodeInput && !tableCodeInput.value) {
    tableCodeInput.value = "QR REQUIRED";
  }

  if (guestCountInput && !guestCountInput.value) {
    guestCountInput.value = "2";
  }
}

function cartMenuId(item) {
  return item.variantMenuId != null ? getMenuId({ id: item.variantMenuId }) : item.menuId;
}

function buildOrderPayload(formValues) {
  return {
    branch: MENU_BRANCH,
    table_code: String(formValues.tableCode || "Unknown").trim().slice(0, 40),
    guest_count: Number(formValues.guestCount || 0),
    kind: "order",
    request_type: "order",
    status: "new",
    source: "table-qr",
    qr_number: currentQrNumber,
    qr_session_id: currentQrSession?.id || null,
    note: formValues.orderNote,
    item_count: getCartItemCount(),
    subtotal: Number(getCartSubtotal().toFixed(2)),
    tax: getCartTax(),
    total: getCartTotal(),
    items: cartItems.map((item) => ({
      // Every flavor is a standalone menu row. The server validates its
      // availability, branch, price and toppings using this exact ID.
      menuId: cartMenuId(item),
      cartKey: item.cartKey,
      nameKo: item.nameKo,
      nameEn: item.nameEn,
      category: item.category,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      lineTotal: Number((item.quantity * item.unitPrice).toFixed(2)),
      customizations: (item.customizations || []).filter(option => option.variantMenuId == null)
    }))
  };
}

function buildServerRequestPayload(formValues) {
  return {
    branch: MENU_BRANCH,
    table_code: String(formValues.tableCode || "Unknown").trim().slice(0, 40),
    guest_count: Number(formValues.guestCount || 0),
    kind: "service",
    request_type: selectedServerRequestType,
    status: "new",
    source: "table-service-call",
    qr_number: currentQrNumber,
    qr_session_id: currentQrSession?.id || null,
    note: formValues.orderNote || "",
    items: [],
    item_count: 0,
    subtotal: 0,
    tax: 0,
    total: 0
  };
}

function showRequestToast(message, { error = false } = {}) {
  const toast = document.getElementById("requestToast");
  if (!toast) return;
  window.clearTimeout(requestToastHandle);
  toast.textContent = message;
  toast.classList.toggle("is-error", error);
  toast.classList.add("is-visible");
  requestToastHandle = window.setTimeout(() => {
    toast.classList.remove("is-visible");
  }, 4200);
}

async function submitDiningRequest(payload) {
  const { url, anonKey } = SUPABASE_CONFIG;
  if (!url || !anonKey) throw new Error("Missing Supabase configuration");
  const activeSession = await requireActiveQrSession();
  if (!currentGuest?.guest_id) throw new Error("Guest session is unavailable");
  const result = await callDiningRpc("submit_dining_request_v2", {
    p_branch: getDiningBranch(),
    p_qr_number: Number(activeSession.qr_number),
    p_guest_id: currentGuest.guest_id,
    p_kind: payload.kind,
    p_request_type: payload.request_type,
    p_note: payload.note || "",
    p_items: payload.items || []
  });
  return Array.isArray(result) ? (result[0] || null) : result;
}

function openServerModal() {
  const backdrop = document.getElementById("serverModalBackdrop");
  if (!backdrop) return;
  serverModalReturnFocus = typeof document.activeElement?.focus === "function"
    ? document.activeElement
    : null;
  backdrop.hidden = false;
  backdrop.classList.add("is-open");
  document.body.style.overflow = "hidden";
  isServerModalOpen = true;
  window.setTimeout(() => document.querySelector("#serverRequestGrid .is-active")?.focus(), 0);
}

function closeServerModal() {
  const backdrop = document.getElementById("serverModalBackdrop");
  if (!backdrop) return;
  const returnFocus = serverModalReturnFocus;
  serverModalReturnFocus = null;
  backdrop.classList.remove("is-open");
  backdrop.hidden = true;
  document.body.style.overflow = selectedMenuDetailId ? "hidden" : "";
  isServerModalOpen = false;
  window.setTimeout(() => {
    if (returnFocus?.isConnected) returnFocus.focus();
  }, 0);
}

function bindOrderListInteractions(root) {
  root.querySelectorAll("[data-qty-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const cartKey = button.getAttribute("data-cart-key") || "";
      const cartItem = cartItems.find((item) => item.cartKey === cartKey);
      if (!cartItem) return;
      const next = button.getAttribute("data-qty-action") === "increase"
        ? cartItem.quantity + 1
        : cartItem.quantity - 1;
      updateCartQuantity(cartKey, next);
    });
  });

  root.querySelectorAll("[data-remove-id]").forEach((button) => {
    button.addEventListener("click", () => {
      const cartKey = button.getAttribute("data-remove-id") || "";
      updateCartQuantity(cartKey, 0);
    });
  });
}

function renderOrderSummary() {
  const mobileOrderListEl = document.getElementById("orderListMobile");
  const mobileOrderSummaryEl = document.getElementById("orderSummaryMobile");
  const newOrderTotalEl = document.getElementById("newOrderTotal");
  const submitButton = document.getElementById("orderSubmitBtn");
  const orderBadgeEl = document.getElementById("bottomOrderBadge");

  if (
    !mobileOrderListEl
    || !mobileOrderSummaryEl
    || !newOrderTotalEl
  ) {
    return;
  }

  const emptyMarkup = `
    <div class="order-empty">
      No items yet.
    </div>
  `;
  const summaryMarkup = (itemCount, subtotal, tax, total, totalLabel = "Total") => `
    <div class="order-summary-row"><span>Items</span><strong>${itemCount}</strong></div>
    <div class="order-summary-row order-summary-total"><span>Subtotal</span><strong>${formatCurrency(subtotal)}</strong></div>
    <div class="order-summary-row"><span>Tax</span><strong>${formatCurrency(tax)}</strong></div>
    <div class="order-summary-row order-summary-grand-total"><span>${totalLabel}</span><strong>${formatCurrency(total)}</strong></div>
  `;
  const sentOrder = getSentOrderSummary();
  // Resolve against the current rows, even if the selected flavor is now filtered out.
  const soldOutIds = new Set(menuRows.filter(item => item.soldOut).map(getMenuId));
  const newItemsMarkup = cartItems.length
    ? cartItems
      .map((item) => {
        const soldOut = soldOutIds.has(cartMenuId(item));
        const customizationSummary = formatCustomizationSummary(item.customizations || []);
        const { primary, secondary, lang } = menuDisplayNames(item);
        return `
          <article class="order-item">
            <div class="order-item-main">
              <div class="order-item-top">
                <div class="order-item-name">
                  <strong lang="${lang}">${escapeHtml(primary)}</strong>
                  ${soldOut ? '<span class="menu-tag sold-out">Sold out</span>' : ""}
                  ${secondary ? `<span lang="ko">${escapeHtml(secondary)}</span>` : ""}
                  ${customizationSummary ? `<small class="order-item-customizations">${escapeHtml(customizationSummary)}</small>` : ""}
                </div>
                <strong class="order-item-price">${escapeHtml(formatCurrency(item.unitPrice * item.quantity))}</strong>
              </div>
              <div class="order-item-bottom">
                <div class="order-qty" role="group" aria-label="Quantity controls for ${escapeHtml(primary)}">
                  <button type="button" data-qty-action="decrease" data-cart-key="${escapeHtml(item.cartKey)}">-</button>
                  <span>${item.quantity}</span>
                  <button type="button" data-qty-action="increase" data-cart-key="${escapeHtml(item.cartKey)}">+</button>
                </div>
                <button class="order-remove-btn" type="button" data-remove-id="${escapeHtml(item.cartKey)}">Remove</button>
              </div>
            </div>
            <span class="order-item-thumb">
              <img src="${escapeHtml(item.imageUrl || MENU_IMAGE_PLACEHOLDER)}" alt="${escapeHtml(primary)}" />
              ${soldOut ? SOLD_OUT_STAMP : ""}
            </span>
          </article>
        `;
      })
      .join("")
    : emptyMarkup;
  const itemCount = getCartItemCount();
  const subtotal = getCartSubtotal();
  const tax = getCartTax();
  const total = getCartTotal();
  mobileOrderListEl.innerHTML = newItemsMarkup;
  mobileOrderSummaryEl.innerHTML = summaryMarkup(itemCount, subtotal, tax, total);
  newOrderTotalEl.textContent = formatCurrency(total);
  if (cartItems.length) bindOrderListInteractions(mobileOrderListEl);
  if (submitButton) {
    submitButton.disabled = !cartItems.length || !hasActiveDiningSession() || isDiningRequestSubmitting;
  }
  if (orderBadgeEl) {
    const activeRequestCount = sentOrder.requests.filter((request) => (
      request.status !== "completed" && request.status !== "canceled"
    )).length;
    const badgeCount = itemCount || activeRequestCount;
    orderBadgeEl.textContent = String(badgeCount);
    orderBadgeEl.hidden = !badgeCount;
  }
}

function setupOrderForm() {
  const form = document.getElementById("orderForm");
  const statusEl = document.getElementById("orderStatus");
  if (!form || !statusEl) return;

  async function sendOrder(event) {
    event.preventDefault();

    if (!cartItems.length) {
      statusEl.textContent = "Add items first.";
      statusEl.className = "order-status is-error";
      return;
    }

    if (!hasActiveDiningSession()) {
      statusEl.textContent = getGuestPartyConflictMessage()
        || "This QR is not active yet. Please ask your server.";
      statusEl.className = "order-status is-error";
      return;
    }

    if (isDiningRequestSubmitting) return;
    const submitButton = document.getElementById("orderSubmitBtn");
    const formValues = Object.fromEntries(new FormData(form).entries());
    isDiningRequestSubmitting = true;
    if (submitButton) submitButton.disabled = true;
    statusEl.textContent = "Sending order…";
    statusEl.className = "order-status";

    let sent = false;
    try {
      const result = await submitDiningRequest(buildOrderPayload(formValues));
      sent = true;
      const requestNumber = result?.id ? ` #${result.id}` : "";
      cartItems = [];
      statusEl.textContent = `Order${requestNumber} sent.`;
      statusEl.className = "order-status is-success";
      renderOrderSummary();
      showRequestToast(`Order${requestNumber} sent.`);
    } catch (error) {
      if (sent) throw error; // A rendering failure must not prompt a duplicate order.
      window.ehwaReportError?.("order-submit", error);
      console.error("Order submission failed", error);
      const conflictMessage = getGuestPartyConflictMessage(error);
      statusEl.textContent = conflictMessage || "Could not confirm the order. Check Status or ask your server before trying again.";
      statusEl.className = "order-status is-error";
      showRequestToast(statusEl.textContent, { error: true });
    } finally {
      isDiningRequestSubmitting = false;
      syncQrSessionUi();
    }
  }
  form.addEventListener("submit", event => {
    sendOrder(event).catch(error => window.ehwaReportError?.("order-ui", error));
  });
}

function renderTabs() {
  const tabsEl = document.getElementById("tabs");
  const categories = getCategories(menuRows);

  tabsEl.innerHTML = categories
    .map((category) => {
      const activeClass = category === selectedCategory ? "active" : "";
      const drinkClass = isDrinkCategory(category) ? "tab-drink" : "";
      return `<button class="tab ${drinkClass} ${activeClass}" data-category="${escapeHtml(category)}" type="button">${escapeHtml(formatCategoryLabel(category))}</button>`;
    })
    .join("");

  tabsEl.querySelectorAll(".tab").forEach((tabButton) => {
    tabButton.addEventListener("click", () => {
      selectedCategory = tabButton.dataset.category || "All";
      selectedSubcategory = "All";
      selectedDietaryTags = new Set();
      scrollToCategoryStart();
      renderTabs();
      renderSubtabs();
      renderMenu();
    });
  });
}

function renderSubtabs() {
  const subtabsEl = document.getElementById("subtabs");
  const subtabsWrapEl = document.getElementById("subtabsWrap");
  const subtabsContextEl = document.getElementById("subtabsContext");
  const subcategories = getSubcategoriesByCategory(menuRows, selectedCategory);
  const isVeganCategory = String(selectedCategory || "").toLowerCase().includes("vegan");

  if (!subcategories.length) {
    subtabsEl.innerHTML = "";
    subtabsWrapEl.classList.add("hidden");
    subtabsWrapEl.classList.remove("vegan-subtabs");
    subtabsContextEl.textContent = "";
    return;
  }

  subtabsWrapEl.classList.remove("hidden");
  subtabsWrapEl.classList.toggle("vegan-subtabs", isVeganCategory);
  subtabsContextEl.textContent = isVeganCategory ? "Allowed Ingredients" : MenuCategories.display(selectedCategory);

  const options = isVeganCategory ? subcategories : ["All", ...subcategories];
  subtabsEl.innerHTML = options
    .map((sub) => {
      const value = isVeganCategory ? normalizeDietaryTag(sub) : sub;
      const activeClass = isVeganCategory
        ? (selectedDietaryTags.has(value) ? "active" : "")
        : (sub === selectedSubcategory ? "active" : "");
      const label = isVeganCategory ? formatDietaryTag(sub) : sub;
      return `<button class="subtab ${activeClass}" data-subcategory="${escapeHtml(value)}" type="button">${escapeHtml(label)}</button>`;
    })
    .join("");

  subtabsEl.querySelectorAll(".subtab").forEach((button) => {
    button.addEventListener("click", () => {
      const value = button.dataset.subcategory || "";

      if (isVeganCategory) {
        if (!value) return;
        if (selectedDietaryTags.has(value)) {
          selectedDietaryTags.delete(value);
        } else {
          selectedDietaryTags.add(value);
        }
      } else {
        selectedSubcategory = value || "All";
      }

      scrollToCategoryStart();
      renderSubtabs();
      renderMenu();
    });
  });

}

function getMenuPreviewImages(item, gallery) {
  if (!item.flavorPreview) return gallery.length ? gallery.slice(0, 3) : [item];

  // Keep the cover first on the card without changing the detail swipe order.
  const images = [];
  for (const image of [item.flavorPreview, ...gallery]) {
    if (/\/ehwa\.(png|webp)(?:$|\?)/i.test(image.imageUrl)) continue;
    if (images.some(shown => shown.imageUrl === image.imageUrl)) continue;
    images.push(image);
    if (images.length === 3) break;
  }
  return images.length ? images : [item.flavorPreview];
}

function renderMenuPreviewGallery(item) {
  const gallery = getMenuGallery(item);
  const visibleImages = getMenuPreviewImages(item, gallery);
  const galleryClass = visibleImages.length === 1 ? " is-single" : visibleImages.length === 2 ? " is-pair" : "";
  const { primary: name } = menuDisplayNames(item);
  const label = gallery.length > 1 ? `View ${gallery.length} variations of ${name}` : `View ${name}`;

  return `
    <button
      class="menu-preview-gallery${galleryClass}"
      data-menu-gallery-id="${escapeHtml(getMenuId(item))}"
      type="button"
      aria-label="${escapeHtml(label)}${item.soldOut ? " · Sold out" : ""}"
    >
      ${visibleImages.map((image) => `
        <span class="menu-preview-shot">
          <img
            class="menu-preview-image is-lazy"
            src="${MENU_IMAGE_PLACEHOLDER}"
            data-src="${escapeHtml(image.imageUrl || MENU_IMAGE_PLACEHOLDER)}"
            alt="${escapeHtml(image.imageAlt || image.label || name)}"
            loading="lazy"
            decoding="async"
            fetchpriority="low"
          />
        </span>
      `).join("")}
      ${item.soldOut ? SOLD_OUT_STAMP : ""}
    </button>
  `;
}

function renderMenu() {
  const menuListEl = document.getElementById("menuList");
  // Popular keeps whole families. Dietary and spicy filters select individual dishes.
  const query = window.MenuSearch?.query;
  menuCards = prepareMenuFlavorFamilies(query ? window.MenuSearch.filter(menuRows, query) : filterMenus(menuRows));
  window.MenuSearch?.updateCount(menuCards.length);

  if (!menuCards.length) {
    const emptyMessage = query ? "No matches. Try another menu name." : "No menu items found in this category.";
    menuListEl.innerHTML = `<div class="empty">${escapeHtml(menuStatus || emptyMessage)}</div>`;
    initLazyMenuImages(menuListEl);
    return;
  }

  menuListEl.innerHTML = menuCards
    .map((item) => {
      const { primary, secondary, lang, meaning, summary } = menuDisplayNames(item);
      const displayTags = [...item.tags.filter((tag) => tag.key !== "vegan"), ...getIngredientBadges(item)];
      if (item.soldOut) displayTags.unshift({ label: "Sold out", color: "sold-out" });
      const tagsHtml = displayTags
        .map((tag) => `<span class="menu-tag ${escapeHtml(tag.color)}">${escapeHtml(tag.label)}</span>`)
        .join("");
      const tagsSection = tagsHtml ? `<div class="menu-meta">${tagsHtml}</div>` : "";
      const compactTags = displayTags
        .map((tag) => ({ ...tag, label: getCompactTagLabel(tag) }))
        .filter((tag) => tag.label)
        .filter((tag, index, tags) => tags.findIndex((candidate) => candidate.label === tag.label) === index)
        .slice(0, 4);
      const compactTagsSection = compactTags.length
        ? `<div class="menu-card-badges" aria-label="Menu traits">${compactTags.map((tag) => (
            `<span class="menu-card-badge ${escapeHtml(tag.color)}">${escapeHtml(tag.label)}</span>`
          )).join("")}</div>`
        : "";

      return `
        <article class="menu-card">
          ${renderMenuPreviewGallery(item)}
          <div class="menu-content">
            <div class="dish-heading">
              <p class="menu-title name-${lang}" lang="${lang}">${escapeHtml(primary)}</p>
              ${secondary ? `<p class="menu-title menu-title-alt name-ko" lang="ko">${escapeHtml(secondary)}</p>` : ""}
            </div>
            ${meaning ? `<span class="dish-meaning" lang="en">${escapeHtml(meaning)}</span>` : ""}
            ${compactTagsSection}
            ${summary ? `<p class="menu-desc desc">${escapeHtml(summary)}</p>` : ""}
            ${tagsSection}
          </div>
          <div class="menu-price-box">
            <div class="menu-price price">${escapeHtml(formatMenuCardPrice(item))}</div>
            <div class="menu-card-actions">
              <button class="menu-add-btn" data-menu-id="${escapeHtml(getMenuId(item))}" type="button"><span>View${IS_ORDER_PAGE ? '<span class="order-only"> &amp; add</span>' : ""}</span></button>
            </div>
          </div>
        </article>
      `;
    })
    .join("");

  menuListEl.querySelectorAll(".menu-add-btn").forEach((button) => {
    button.addEventListener("click", () => {
      const menuId = button.getAttribute("data-menu-id") || "";
      openMenuDetail(menuId);
    });
  });
  menuListEl.querySelectorAll(".menu-preview-gallery").forEach((button) => {
    button.addEventListener("click", () => {
      const menuId = button.getAttribute("data-menu-gallery-id") || "";
      openMenuDetail(menuId);
    });
  });
  initLazyMenuImages(menuListEl);
  if (IS_ORDER_PAGE) syncQrSessionUi();
}

function getMenuDetailVariant(item, optionId = "") {
  const flavorGroup = getMenuCustomizations(item).find(isFlavorCustomizationGroup);
  const option = flavorGroup?.options.find((candidate) => candidate.id === optionId)
    || flavorGroup?.options.find((candidate) => candidate.defaultSelected)
    || null;
  const isFamilyVariant = Boolean(item?.flavorFamilyType && option);
  const soldOut = isFamilyVariant ? option.variantSoldOut : item.soldOut;
  const ingredient = option
    ? (isFamilyVariant ? option.variantIngredient : (option.variantIngredient || item.ingredient || ""))
    : (item.ingredient || "");
  const dietaryTags = option
    ? (isFamilyVariant ? option.variantDietaryTags : (option.variantDietaryTags?.length ? option.variantDietaryTags : item.dietaryTags))
    : item.dietaryTags;
  const variantTags = option
    ? (isFamilyVariant ? option.variantTags : (option.variantTags?.length ? option.variantTags : item.tags))
    : item.tags;
  const ingredientBadges = getIngredientBadges({ ingredient, dietaryTags, tags: variantTags || [] });
  const displayTags = [
    ...(variantTags || []).filter((tag) => tag.key !== "vegan"),
    ...ingredientBadges
  ].filter((tag, index, tags) => tags.findIndex((candidate) => candidate.label === tag.label) === index);
  if (soldOut) displayTags.unshift({ label: "Sold out", color: "sold-out" });
  const price = option?.variantPrice != null
    ? Number(option.variantPrice)
    : Number((parsePriceNumber(item.price) + Number(option?.priceDelta || 0)).toFixed(2));
  const optionIndex = option ? flavorGroup.options.findIndex((candidate) => candidate.id === option.id) : 0;

  return {
    option,
    soldOut,
    optionIndex,
    optionCount: flavorGroup?.options.length || 1,
    nameKo: isFamilyVariant ? option.variantNameKo : (option?.variantNameKo || item.nameKo || ""),
    nameEn: isFamilyVariant ? option.variantNameEn : (option?.variantNameEn || item.nameEn || ""),
    romanizedName: isFamilyVariant ? option.variantRomanizedName : item.romanizedName,
    translationEn: isFamilyVariant ? option.variantTranslationEn : item.translationEn,
    description: option?.variantDescription || option?.description || (!isFamilyVariant && item.description) || "Ask your server if you need ingredient details.",
    ingredient,
    displayTags,
    price
  };
}

function renderMenuDetailVariant(item, optionId = "") {
  const variant = getMenuDetailVariant(item, optionId);
  const nameKo = document.getElementById("menuDetailNameKo");
  const heading = document.getElementById("menuDetailName");
  const description = document.getElementById("menuDetailDescription");
  const tags = document.getElementById("menuDetailTags");
  const kicker = document.getElementById("menuDetailVariantKicker");
  if (!nameKo || !heading || !description || !tags || !kicker) return variant;

  const { primary, secondary, lang, meaning, summary } = menuDisplayNames(variant);
  const subtitle = document.getElementById("menuDetailMeaning");
  if (subtitle) subtitle.textContent = meaning;
  heading.textContent = primary;
  heading.lang = lang;
  nameKo.textContent = secondary;
  nameKo.hidden = !secondary;
  description.textContent = summary;
  description.hidden = !summary;
  kicker.textContent = variant.optionCount > 1
    ? `${variant.optionIndex + 1} of ${variant.optionCount} · swipe between menus`
    : "Menu details";
  tags.innerHTML = variant.displayTags
    .map((tag) => `<span class="menu-tag ${escapeHtml(tag.color || "gray")}">${escapeHtml(tag.label)}</span>`)
    .join("");
  tags.hidden = !variant.displayTags.length;
  return variant;
}

function renderMenuDetailGallery(item) {
  const gallery = document.getElementById("menuDetailGallery");
  if (!gallery) return;
  const flavorGroup = getMenuCustomizations(item).find(isFlavorCustomizationGroup);
  const defaultFlavorOptionId = flavorGroup?.options.find((option) => option.defaultSelected)?.id
    || flavorGroup?.options[0]?.id
    || "";
  const images = getMenuGallery(item);
  const slides = images.length ? images : [{
    imageUrl: item.imageUrl || MENU_IMAGE_PLACEHOLDER,
    imageAlt: menuDisplayNames(item).primary,
    label: menuDisplayNames(item).primary,
    emoji: "",
    groupId: "",
    optionId: ""
  }];

  const isMenuSet = slides.length > 1 && slides.every((image) => Boolean(image.groupId && image.optionId));
  // One extra slide at each end lets native touch scrolling snap across the seam.
  // Only the original slides own radio inputs and contribute to the order.
  const track = isMenuSet ? [slides[slides.length - 1], ...slides, slides[0]] : slides;
  selectedMenuGalleryIndex = isMenuSet ? 1 : 0;
  gallery.scrollLeft = 0;
  gallery.classList.toggle("is-single", slides.length === 1);
  gallery.classList.toggle("is-menu-set", isMenuSet);
  gallery.innerHTML = track.map((image, position) => {
    const index = isMenuSet ? (position + slides.length - 1) % slides.length : position;
    const loopCopy = isMenuSet && (position === 0 || position === track.length - 1);
    const slidePrice = image.variantPrice != null
      ? Number(image.variantPrice)
      : Number((parsePriceNumber(item.price) + Number(image.priceDelta || 0)).toFixed(2));
    const hasFlavorChoice = !loopCopy && Boolean(image.groupId && image.optionId);
    const slideTag = hasFlavorChoice ? "label" : "div";
    const variant = getMenuDetailVariant(item, image.optionId || "");
    const { primary, secondary, lang, meaning, summary } = menuDisplayNames(variant);
    const cardTags = variant.displayTags
      .map((tag) => `<span class="menu-tag ${escapeHtml(tag.color || "gray")}">${escapeHtml(tag.label)}</span>`)
      .join("");
    return `
    <${slideTag}
      class="menu-detail-slide${hasFlavorChoice ? " is-selectable" : " is-static"}"
      data-gallery-index="${index}"
      ${loopCopy ? 'data-loop-copy aria-hidden="true"' : ""}
      ${image.groupId ? `data-flavor-group-id="${escapeHtml(image.groupId)}"` : ""}
      ${image.optionId ? `data-flavor-option-id="${escapeHtml(image.optionId)}"` : ""}
      aria-label="${escapeHtml(image.label || `Photo ${index + 1}`)} · ${escapeHtml(formatCurrency(slidePrice))}${variant.soldOut ? " · Sold out" : ""}${image.optionId ? " — view this menu" : ""}"
    >
      ${hasFlavorChoice ? `
        <input
          class="menu-detail-slide-input"
          type="radio"
          name="menu-custom-${escapeHtml(image.groupId)}"
          data-custom-group="${escapeHtml(image.groupId)}"
          data-custom-option="${escapeHtml(image.optionId)}"
          ${image.optionId === defaultFlavorOptionId ? "checked" : ""}
        />
      ` : ""}
      <span class="menu-detail-slide-media">
        <img src="${escapeHtml(image.imageUrl || MENU_IMAGE_PLACEHOLDER)}" alt="${escapeHtml(image.imageAlt || image.label || primary)}" loading="${index === 0 ? "eager" : "lazy"}" decoding="async" />
        ${variant.soldOut ? SOLD_OUT_STAMP : ""}
      </span>
      ${isMenuSet ? `
        <span class="menu-detail-slide-body">
          <span class="menu-detail-slide-top">
            <span class="menu-detail-slide-heading">
              <span class="dish-heading">
                <strong lang="${lang}">${escapeHtml(primary)}</strong>
                ${secondary ? `<small lang="ko">${escapeHtml(secondary)}</small>` : ""}
              </span>
              ${meaning ? `<span class="dish-meaning" lang="en">${escapeHtml(meaning)}</span>` : ""}
            </span>
            <strong class="menu-detail-slide-price">${escapeHtml(formatCurrency(slidePrice))}</strong>
          </span>
          ${summary ? `<span class="menu-detail-slide-description">${escapeHtml(summary)}</span>` : ""}
          ${cardTags ? `<span class="menu-detail-slide-tags">${cardTags}</span>` : ""}
        </span>
      ` : ""}
    </${slideTag}>
  `;}).join("");
  syncMenuDetailGalleryStatus();
}

function getCenteredMenuDetailGalleryIndex(gallery) {
  const slides = [...(gallery?.children || [])];
  if (!gallery || !slides.length) return 0;
  const viewportCenter = gallery.scrollLeft + (gallery.clientWidth / 2);
  return slides.reduce((closestIndex, slide, index) => {
    const slideCenter = slide.offsetLeft + (slide.offsetWidth / 2);
    const closestSlide = slides[closestIndex];
    const closestCenter = closestSlide.offsetLeft + (closestSlide.offsetWidth / 2);
    return Math.abs(slideCenter - viewportCenter) < Math.abs(closestCenter - viewportCenter)
      ? index
      : closestIndex;
  }, 0);
}

function syncMenuDetailGalleryStatus() {
  const gallery = document.getElementById("menuDetailGallery");
  const status = document.getElementById("menuDetailGalleryStatus");
  const prev = document.getElementById("menuDetailGalleryPrev");
  const next = document.getElementById("menuDetailGalleryNext");
  const slideCount = gallery?.children.length || 0;
  if (!gallery || !status || !prev || !next || !slideCount) return;

  const loop = gallery.classList.contains("is-menu-set");
  const total = loop ? slideCount - 2 : slideCount;
  const current = Number(gallery.children[selectedMenuGalleryIndex].dataset.galleryIndex);
  [...gallery.children].forEach((slide, index) => {
    slide.classList.toggle("is-current", index === selectedMenuGalleryIndex);
  });
  status.innerHTML = `<b>${current + 1}</b><span>/ ${total}</span>`;
  prev.disabled = !loop && current === 0;
  next.disabled = !loop && current === total - 1;
  prev.hidden = total < 2;
  next.hidden = total < 2;
  status.hidden = total < 2;
}

function centerMenuDetailSlide(gallery, behavior) {
  const slide = gallery.children[selectedMenuGalleryIndex];
  gallery.scrollTo({
    left: slide.offsetLeft - ((gallery.clientWidth - slide.offsetWidth) / 2),
    behavior
  });
}

function recenterMenuDetailLoop(gallery) {
  const slide = gallery.children[selectedMenuGalleryIndex];
  if (!slide?.hasAttribute("data-loop-copy")) return;
  selectedMenuGalleryIndex = Number(slide.dataset.galleryIndex) + 1;
  centerMenuDetailSlide(gallery, "instant");
}

function scrollMenuDetailGallery(directionOrIndex, { absolute = false, behavior = "smooth" } = {}) {
  const gallery = document.getElementById("menuDetailGallery");
  const slideCount = gallery?.children.length || 0;
  if (!gallery || !slideCount) return;
  let nextIndex = absolute
    ? Number(directionOrIndex)
    : selectedMenuGalleryIndex + Number(directionOrIndex);
  // A rapid second press can go past an end copy before scrollend. Jump
  // directly to the destination instead of starting two competing scrolls.
  if (gallery.classList.contains("is-menu-set") && (nextIndex < 0 || nextIndex >= slideCount)) {
    nextIndex += (nextIndex < 0 ? 1 : -1) * (slideCount - 2);
    behavior = "instant";
  }
  selectedMenuGalleryIndex = Math.max(0, Math.min(nextIndex, slideCount - 1));
  centerMenuDetailSlide(gallery, behavior);
  syncMenuDetailGalleryStatus();
  selectMenuDetailFlavorFromCurrentSlide();
}

function focusMenuDetailFlavor(optionId, behavior = "smooth") {
  if (!optionId) return;
  const gallery = document.getElementById("menuDetailGallery");
  const slides = [...(gallery?.querySelectorAll(".menu-detail-slide") || [])];
  const index = slides.findIndex((slide) => !slide.hasAttribute("data-loop-copy") && slide.dataset.flavorOptionId === optionId);
  if (index >= 0) scrollMenuDetailGallery(index, { absolute: true, behavior });
}

function selectMenuDetailFlavor(optionId, groupId = "") {
  if (!optionId) return;
  const detail = document.getElementById("menuDetailBackdrop");
  const inputs = [...(detail?.querySelectorAll("[data-custom-option]") || [])];
  const input = inputs.find((candidate) => (
    candidate.dataset.customOption === optionId
    && (!groupId || candidate.dataset.customGroup === groupId)
  ));
  if (!input || input.disabled) return;
  input.checked = true;
  syncMenuDetailSelectionState();
}

function selectMenuDetailFlavorFromCurrentSlide() {
  const gallery = document.getElementById("menuDetailGallery");
  const slide = gallery?.children[selectedMenuGalleryIndex];
  if (!slide?.dataset?.flavorOptionId) return;
  selectMenuDetailFlavor(slide.dataset.flavorOptionId, slide.dataset.flavorGroupId || "");
}

function settleMenuDetailGallery() {
  const gallery = document.getElementById("menuDetailGallery");
  if (!gallery?.clientWidth) return;
  if (menuDetailGallerySettleHandle) {
    window.clearTimeout(menuDetailGallerySettleHandle);
    menuDetailGallerySettleHandle = null;
  }
  selectedMenuGalleryIndex = getCenteredMenuDetailGalleryIndex(gallery);
  recenterMenuDetailLoop(gallery);
  syncMenuDetailGalleryStatus();
  selectMenuDetailFlavorFromCurrentSlide();
}

function queueMenuDetailGallerySettle() {
  if (menuDetailGallerySettleHandle) window.clearTimeout(menuDetailGallerySettleHandle);
  menuDetailGallerySettleHandle = window.setTimeout(settleMenuDetailGallery, 140);
}

function openMenuDetail(menuId) {
  const item = menuCards.find((candidate) => getMenuId(candidate) === menuId);
  const backdrop = document.getElementById("menuDetailBackdrop");
  if (!item || !backdrop) return;

  menuDetailReturnFocus = typeof document.activeElement?.focus === "function"
    ? document.activeElement
    : null;
  selectedMenuDetailId = menuId;
  renderMenuDetailCustomizations(item);
  renderMenuDetailGallery(item);
  syncMenuDetailSelectionState();
  const selectedFlavor = document.querySelector("#menuDetailGallery [data-custom-option]:checked");
  const sheet = backdrop.querySelector(".menu-detail-sheet");
  if (sheet) sheet.scrollTop = 0;
  backdrop.hidden = false;
  backdrop.classList.add("is-open");
  document.body.style.overflow = "hidden";
  focusMenuDetailFlavor(selectedFlavor?.dataset.customOption || "", "auto");
  window.setTimeout(() => document.getElementById("menuDetailClose")?.focus(), 0);
}

function closeMenuDetail() {
  const backdrop = document.getElementById("menuDetailBackdrop");
  if (!backdrop) return;
  const returnFocus = menuDetailReturnFocus;
  menuDetailReturnFocus = null;
  backdrop.classList.remove("is-open");
  backdrop.hidden = true;
  selectedMenuDetailId = null;
  if (menuDetailGallerySettleHandle) {
    window.clearTimeout(menuDetailGallerySettleHandle);
    menuDetailGallerySettleHandle = null;
  }
  document.body.style.overflow = isServerModalOpen ? "hidden" : "";
  window.setTimeout(() => {
    if (returnFocus?.isConnected) returnFocus.focus();
  }, 0);
}

function renderMenuDetailCustomizations(item) {
  const container = document.getElementById("menuDetailCustomizations");
  if (!container) return;
  const allGroups = hasActiveDiningSession() ? getMenuCustomizations(item) : [];
  const galleryFlavorGroup = allGroups.find((group) => (
    isFlavorCustomizationGroup(group) && group.options.some((option) => option.imageUrl)
  ));
  const groups = allGroups.filter((group) => group !== galleryFlavorGroup);
  const isTteokbokki = isTteokbokkiMenu(item);
  container.classList.toggle("is-tteokbokki", isTteokbokki);
  if (!groups.length) {
    container.innerHTML = "";
    container.hidden = true;
    return;
  }

  container.hidden = false;
  const visibleGroups = isTteokbokki
    ? groups.filter((group) => !isRemovalCustomizationGroup(group))
    : [];
  const collapsedGroups = isTteokbokki
    ? groups.filter(isRemovalCustomizationGroup)
    : groups;

  const renderGroup = (group, { inline = false, removal = false } = {}) => {
      const isFlavorNav = isFlavorCustomizationGroup(group) && group.options.some((option) => option.imageUrl);
      const isVisual = !inline && !isFlavorNav && Boolean(group.visual || group.options.some((option) => option.imageUrl));
      const hint = group.min > 0
        ? (group.type === "single" ? "Choose one" : `Choose ${group.min}–${group.max}`)
        : (group.type === "single" ? "Optional · choose one" : `Optional · up to ${group.max}`);
      const displayLabel = inline
        ? (/topping/i.test(group.label) ? "Add toppings" : `Add · ${group.label}`)
        : group.label;
      return `
        <section class="menu-customization-group${inline ? " tteokbokki-add-ons" : ""}" data-customization-group="${escapeHtml(group.id)}">
          <div class="menu-customization-group-head${inline ? " tteokbokki-add-ons-head" : ""}">
            <strong>${escapeHtml(displayLabel)}</strong>
            <small>${escapeHtml(inline ? "Optional · swipe →" : (isFlavorNav ? "Swipe photo or tap a flavor" : (isVisual ? `${hint} · swipe →` : hint)))}</small>
          </div>
          <div class="menu-customization-options${inline ? " is-inline-scroll" : (isFlavorNav ? " is-flavor-nav" : (isVisual ? " is-visual" : ""))}">
            ${group.options.map((option) => {
              const optionPrice = option.variantPrice != null
                ? Number(option.variantPrice)
                : Number((parsePriceNumber(item.price) + Number(option.priceDelta || 0)).toFixed(2));
              const shortLabel = String(option.variantNameEn || option.variantNameKo || option.label || "Flavor").split("·")[0].trim();
              return `
              <label class="menu-customization-option${inline ? " is-inline-scroll" : (isFlavorNav ? " is-flavor-nav" : (isVisual ? " is-visual" : ""))}">
                <input
                  type="${group.type === "single" ? "radio" : "checkbox"}"
                  name="menu-custom-${escapeHtml(group.id)}"
                  data-custom-group="${escapeHtml(group.id)}"
                  data-custom-option="${escapeHtml(option.id)}"
                  ${option.defaultSelected ? "checked" : ""}
                />
                ${isFlavorNav ? `
                  <span class="menu-flavor-nav-emoji" aria-hidden="true">${escapeHtml(option.emoji || "•")}</span>
                  <span class="menu-customization-option-copy">
                    <strong>${escapeHtml(shortLabel)}</strong>
                    <small>${escapeHtml(formatCurrency(optionPrice))}</small>
                  </span>
                ` : `
                ${isVisual ? `
                  <span class="menu-customization-option-media">
                    <img
                      src="${escapeHtml(option.imageUrl || item.imageUrl || MENU_IMAGE_PLACEHOLDER)}"
                      alt="${escapeHtml(option.imageAlt || option.label)}"
                      loading="lazy"
                      decoding="async"
                    />
                    ${option.emoji ? `<span class="menu-customization-option-emoji" aria-hidden="true">${escapeHtml(option.emoji)}</span>` : ""}
                    <span class="menu-customization-option-check" aria-hidden="true">✓</span>
                  </span>
                ` : ""}
                <span class="menu-customization-option-copy">
                  <strong>${escapeHtml(option.label)}</strong>
                  ${option.description ? `<small>${escapeHtml(option.description)}</small>` : ""}
                  ${option.priceDelta ? `<small>+${escapeHtml(formatCurrency(option.priceDelta))}</small>` : ""}
                </span>
                `}
              </label>
            `;}).join("")}
          </div>
          ${removal ? `<p class="menu-customization-removal-note">Can’t find it? Choose Other, then tell your server directly what to remove.</p>` : ""}
        </section>
      `;
  };

  const visibleHtml = visibleGroups.map((group) => renderGroup(group, { inline: true })).join("");
  const hasRequiredCollapsedOptions = collapsedGroups.some((group) => group.min > 0);
  const collapsedHtml = collapsedGroups.length ? `
    <details
      class="menu-customization-more${isTteokbokki ? " is-removal-only" : ""}"
      ${isTteokbokki ? "data-summary-scope=\"remove\"" : ""}
      ${hasRequiredCollapsedOptions ? "open" : ""}
    >
      <summary>
        <span>${isTteokbokki ? "Remove ingredients" : "Add-ons &amp; requests"}</span>
        <small
          id="menuCustomizationMoreSummary"
          data-empty-summary="${escapeHtml(isTteokbokki ? `${collapsedGroups.reduce((sum, group) => sum + group.options.length, 0)} choices · tap to view` : "Optional")}"
        >${hasRequiredCollapsedOptions ? "Selection required" : (isTteokbokki ? `${collapsedGroups.reduce((sum, group) => sum + group.options.length, 0)} choices · tap to view` : "Optional")}</small>
      </summary>
      <div class="menu-customization-more-body">
        ${collapsedGroups.map((group) => renderGroup(group, { removal: isTteokbokki })).join("")}
      </div>
    </details>
  ` : "";

  container.innerHTML = `${visibleHtml}${collapsedHtml}`;
}

function getSelectedMenuCustomizations() {
  const item = menuCards.find((candidate) => getMenuId(candidate) === selectedMenuDetailId);
  if (!item) return [];
  const groups = getMenuCustomizations(item);
  const checkedInputs = [...document.querySelectorAll("#menuDetailBackdrop [data-custom-option]:checked")];

  return checkedInputs.flatMap((input) => {
    const group = groups.find((candidate) => candidate.id === input.dataset.customGroup);
    const option = group?.options.find((candidate) => candidate.id === input.dataset.customOption);
    if (!group || !option) return [];
    return [{
      groupId: group.id,
      groupLabel: group.label,
      optionId: option.id,
      label: option.label,
      priceDelta: option.priceDelta,
      variantMenuId: option.variantMenuId,
      variantNameKo: option.variantNameKo,
      variantNameEn: option.variantNameEn,
      variantRomanizedName: option.variantRomanizedName,
      variantPrice: option.variantPrice,
      imageUrl: option.imageUrl
    }];
  });
}

function syncMenuDetailSelectionState() {
  const item = menuCards.find((candidate) => getMenuId(candidate) === selectedMenuDetailId);
  const addButton = document.getElementById("menuDetailAdd");
  const price = document.getElementById("menuDetailPrice");
  if (!item || !price) return;
  if (!addButton) {
    const selected = document.querySelector("#menuDetailGallery [data-custom-option]:checked");
    const variant = renderMenuDetailVariant(item, selected?.dataset.customOption);
    price.textContent = formatCurrency(variant.price);
    return;
  }

  const groups = getMenuCustomizations(item);
  const inputs = [...document.querySelectorAll("#menuDetailBackdrop [data-custom-option]")];
  let missingRequired = false;
  let missingRequiredAddOn = false;

  groups.forEach((group) => {
    const groupInputs = inputs.filter((input) => input.dataset.customGroup === group.id);
    const checkedCount = groupInputs.filter((input) => input.checked).length;
    const isMissing = checkedCount < group.min;
    missingRequired ||= isMissing;
    if (isMissing && !isFlavorCustomizationGroup(group)) missingRequiredAddOn = true;
    groupInputs.forEach((input) => {
      input.disabled = group.type === "multiple" && !input.checked && checkedCount >= group.max;
    });
  });

  const selectedOptions = getSelectedMenuCustomizations();
  const flavorGroup = groups.find(isFlavorCustomizationGroup);
  const selectedFlavorInput = inputs.find((input) => (
    input.checked && input.dataset.customGroup === flavorGroup?.id
  ));
  const selectedFlavorOption = flavorGroup?.options.find((option) => option.id === selectedFlavorInput?.dataset.customOption);
  const nonFlavorOptionTotal = selectedOptions
    .filter((option) => option.groupId !== flavorGroup?.id)
    .reduce((sum, option) => sum + Number(option.priceDelta || 0), 0);
  const flavorPrice = selectedFlavorOption?.variantPrice != null
    ? Number(selectedFlavorOption.variantPrice)
    : Number((parsePriceNumber(item.price) + Number(selectedFlavorOption?.priceDelta || 0)).toFixed(2));
  const itemTotal = Number((flavorPrice + nonFlavorOptionTotal).toFixed(2));
  const canOrder = hasActiveDiningSession() && !isDiningRequestSubmitting;
  const addOnInputs = [...document.querySelectorAll("#menuDetailCustomizations [data-custom-option]:checked")];
  const addOnSummary = document.getElementById("menuCustomizationMoreSummary");
  const addOnDetails = document.querySelector("#menuDetailCustomizations .menu-customization-more");
  const summaryInputs = addOnDetails?.dataset.summaryScope === "remove"
    ? [...addOnDetails.querySelectorAll("[data-custom-option]:checked")]
    : addOnInputs;

  price.textContent = formatCurrency(itemTotal);
  renderMenuDetailVariant(item, selectedFlavorOption?.id || "");
  if (addOnSummary) {
    addOnSummary.textContent = missingRequiredAddOn
      ? "Selection required"
      : (summaryInputs.length ? `${summaryInputs.length} selected` : (addOnSummary.dataset.emptySummary || "Optional"));
  }
  if (missingRequiredAddOn && addOnDetails) addOnDetails.open = true;
  addButton.disabled = !canOrder || missingRequired;
  addButton.textContent = missingRequired ? "Choose options" : `Add · ${formatCurrency(itemTotal)}`;
}

function setupMenuDetail() {
  const backdrop = document.getElementById("menuDetailBackdrop");
  if (!backdrop) return;
  backdrop.innerHTML = `
    <section class="menu-detail-sheet" role="dialog" aria-modal="true" aria-labelledby="menuDetailName">
      <button class="menu-detail-close" id="menuDetailClose" type="button" aria-label="Close menu details">×</button>
      <div class="menu-detail-visual">
        <div class="menu-detail-gallery" id="menuDetailGallery" aria-label="Related menu details" tabindex="0"></div>
        <button class="menu-detail-gallery-nav menu-detail-gallery-prev" id="menuDetailGalleryPrev" type="button" aria-label="Previous menu">‹</button>
        <button class="menu-detail-gallery-nav menu-detail-gallery-next" id="menuDetailGalleryNext" type="button" aria-label="Next menu">›</button>
        <div class="menu-detail-gallery-status" id="menuDetailGalleryStatus" aria-live="polite"><b>1</b><span>/ 1</span></div>
      </div>
      <div class="menu-detail-copy" aria-live="polite">
        <p class="menu-detail-variant-kicker" id="menuDetailVariantKicker">Swipe to explore menus</p>
        <div class="dish-heading">
          <h3 id="menuDetailName">Menu item</h3>
          <p class="menu-detail-name-ko" id="menuDetailNameKo" lang="ko" hidden></p>
        </div>
        <span class="dish-meaning" id="menuDetailMeaning" lang="en"></span>
        <p class="menu-detail-description" id="menuDetailDescription"></p>
        <div class="menu-detail-tags" id="menuDetailTags"></div>
      </div>
      ${IS_ORDER_PAGE ? '<div class="menu-detail-customizations" id="menuDetailCustomizations" hidden></div>' : ""}
      <div class="menu-detail-footer">
        <strong class="menu-detail-price" id="menuDetailPrice">$0.00</strong>
        ${IS_ORDER_PAGE ? '<button class="menu-detail-add" id="menuDetailAdd" type="button">Add to order</button>' : ""}
      </div>
    </section>
  `;
  const closeButton = document.getElementById("menuDetailClose");
  const addButton = document.getElementById("menuDetailAdd");
  const customizations = document.getElementById("menuDetailCustomizations");
  const gallery = document.getElementById("menuDetailGallery");
  const galleryPrev = document.getElementById("menuDetailGalleryPrev");
  const galleryNext = document.getElementById("menuDetailGalleryNext");

  closeButton.addEventListener("click", closeMenuDetail);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) closeMenuDetail();
  });
  customizations?.addEventListener("change", (event) => {
    syncMenuDetailSelectionState();
    focusMenuDetailFlavor(event.target?.dataset?.customOption || "");
  });
  galleryPrev.addEventListener("click", () => scrollMenuDetailGallery(-1));
  galleryNext.addEventListener("click", () => scrollMenuDetailGallery(1));
  gallery.addEventListener("change", (event) => {
    if (!event.target.matches("[data-custom-option]")) return;
    focusMenuDetailFlavor(event.target.dataset.customOption);
  });
  gallery.addEventListener("click", (event) => {
    const copy = event.target.closest("[data-loop-copy]");
    if (copy) scrollMenuDetailGallery(copy === gallery.firstElementChild ? -1 : 1);
  });
  // Interrupted scrolls may not dispatch a final scrollend.
  gallery.addEventListener("scroll", queueMenuDetailGallerySettle, { passive: true });
  gallery.addEventListener("scrollend", settleMenuDetailGallery);
  gallery.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      scrollMenuDetailGallery(-1);
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      scrollMenuDetailGallery(1);
    }
  });
  addButton?.addEventListener("click", () => {
    if (!selectedMenuDetailId) return;
    const added = addToCart(selectedMenuDetailId, getSelectedMenuCustomizations());
    if (added) closeMenuDetail();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !backdrop.hidden) closeMenuDetail();
  });
}

function setupToTopButton() {
  const toTopBtn = document.getElementById("toTopBtn");
  const update = () => toTopBtn.classList.toggle("show", window.scrollY > 380);
  window.addEventListener("scroll", update, { passive: true });
  update();
  toTopBtn.addEventListener("click", scrollToCategoryStart);
}

function setupPageControls() {
  const serverCallBtn = document.getElementById("serverCallBtn");
  const form = document.getElementById("orderForm");
  const statusEl = document.getElementById("orderStatus");
  const modalBackdrop = document.getElementById("serverModalBackdrop");
  const modalMessage = document.getElementById("serverModalMessage");
  const modalCancelBtn = document.getElementById("serverModalCancelBtn");
  const modalConfirmBtn = document.getElementById("serverModalConfirmBtn");
  const requestGrid = document.getElementById("serverRequestGrid");
  const orderSubmitBtn = document.getElementById("orderSubmitBtn");
  if (
    !serverCallBtn || !form || !statusEl || !modalBackdrop
    || !modalMessage || !modalCancelBtn || !modalConfirmBtn || !requestGrid || !orderSubmitBtn
  ) return;

  const submitOrderFromShortcut = () => {
    if (!cartItems.length) {
      statusEl.textContent = "Add items first.";
      statusEl.className = "order-status is-error";
      return;
    }

    form.requestSubmit();
  };

  orderSubmitBtn.addEventListener("click", () => {
    submitOrderFromShortcut();
  });

  const submitServerCall = async () => {
    if (isDiningRequestSubmitting) return;
    const formData = new FormData(form);
    const formValues = Object.fromEntries(formData.entries());
    isDiningRequestSubmitting = true;
    modalConfirmBtn.disabled = true;
    modalMessage.textContent = "Sending request…";

    let sent = false;
    try {
      await submitDiningRequest(buildServerRequestPayload(formValues));
      sent = true;
      statusEl.textContent = `Request sent: ${selectedServerRequestType}.`;
      statusEl.className = "order-status is-success";
      showRequestToast(`${selectedServerRequestType} request sent.`);
      closeServerModal();
    } catch (error) {
      if (sent) throw error;
      window.ehwaReportError?.("server-call", error);
      console.error("Server call failed", error);
      const conflictMessage = getGuestPartyConflictMessage(error);
      statusEl.textContent = conflictMessage || "Could not call a server. Please try again.";
      statusEl.className = "order-status is-error";
      modalMessage.textContent = conflictMessage || "Could not send. Please try again.";
      showRequestToast(conflictMessage || "Server request was not sent.", { error: true });
    } finally {
      isDiningRequestSubmitting = false;
      syncQrSessionUi();
    }
  };

  requestGrid.querySelectorAll("[data-request-type]").forEach((button) => {
    button.addEventListener("click", () => {
      selectedServerRequestType = button.getAttribute("data-request-type") || "water";
      requestGrid.querySelectorAll("[data-request-type]").forEach((chip) => {
        chip.classList.toggle("is-active", chip === button);
      });
    });
  });

  serverCallBtn.addEventListener("click", () => {
    modalMessage.textContent = "Request type";
    openServerModal();
  });

  modalCancelBtn.addEventListener("click", () => {
    statusEl.textContent = "Server call canceled.";
    statusEl.className = "order-status";
    closeServerModal();
  });

  modalConfirmBtn.addEventListener("click", () => {
    submitServerCall().catch(error => window.ehwaReportError?.("order-ui", error));
  });

  modalBackdrop.addEventListener("click", (event) => {
    if (event.target === modalBackdrop) {
      statusEl.textContent = "Server call canceled.";
      statusEl.className = "order-status";
      closeServerModal();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isServerModalOpen) {
      statusEl.textContent = "Server call canceled.";
      statusEl.className = "order-status";
      closeServerModal();
    }
  });
}

function setActiveSection(sectionId) {
  if (sectionId !== "menuSection" && !hasActiveDiningSession()) return;
  document.querySelectorAll(".page-section").forEach((section) => {
    section.classList.toggle("is-active-section", section.id === sectionId);
  });
  document.querySelectorAll("#bottomNav [data-section-target]").forEach((button) => {
    const active = button.dataset.sectionTarget === sectionId;
    button.classList.toggle("is-active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  document.body.classList.toggle("is-detail-view", sectionId !== "menuSection");
}

function setupSectionNavigation() {
  document.querySelectorAll("#bottomNav [data-section-target]").forEach((button) => {
    button.addEventListener("click", () => {
      setActiveSection(button.dataset.sectionTarget);
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  setActiveSection("menuSection");
}

// The service-only menu does not open a guest bill or track a table while
// browsing. The server resolves the current assignment at confirmation time.
function setupServerCall() {
  const params = new URLSearchParams(location.search);
  const codes = [...params.getAll("qr"), ...params.getAll("q")];
  const qr = codes.length === 1 && /^\d{1,2}$/.test(codes[0]) ? normalizeQrNumber(codes[0]) : null;
  if (!matchesDiningLocation(params) || !qr) return;
  const trigger = document.getElementById("serverCallBtn");
  const dialog = document.getElementById("serverCallDialog");
  const cancel = document.getElementById("serverModalCancelBtn");
  const confirm = document.getElementById("serverModalConfirmBtn");
  const message = document.getElementById("serverModalMessage");
  const prompt = message.textContent;
  let sending = false;
  trigger.hidden = false;
  document.getElementById("serverCallLocation").textContent = `${QR_STORE_LABEL} · QR ${String(qr).padStart(2, "0")}`;
  trigger.addEventListener("click", () => {
    message.textContent = prompt;
    dialog.showModal();
  });
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (sending) event.preventDefault(); });
  dialog.addEventListener("click", event => {
    if (event.target === dialog && !sending) dialog.close();
  });
  confirm.addEventListener("click", async () => {
    if (sending || !dialog.open) return;
    sending = cancel.disabled = confirm.disabled = true;
    message.textContent = "Calling a server…";
    try {
      const result = await callDiningRpc("call_dining_server", { p_branch: MENU_BRANCH, p_qr_number: qr });
      if (!result?.accepted) throw new Error("Server call not confirmed");
      dialog.close();
      showRequestToast("Server called. A staff member will be with you shortly.");
    } catch (error) {
      window.ehwaReportError?.("server-call", error);
      message.textContent = "Could not confirm the call. Try again or ask a staff member.";
    } finally {
      sending = cancel.disabled = confirm.disabled = false;
    }
  });
}

function setupDiningOrders() {
  setInitialOrderFields();
  document.body.dataset.qrState = currentQrNumber ? "checking" : "missing";
  renderOrderSummary();
  setupPageControls();
  setupSectionNavigation();
  setupOrderForm();

  // Public menu loading must not depend on guest authentication.
  if (currentQrNumber) {
    refreshQrSession();
    // Unassigned QR codes have no party channel to announce activation.
    window.setInterval(() => {
      if (!document.hidden && !hasActiveDiningSession() && !guestPartyConflict) {
        refreshQrSession();
      }
    }, QR_ACTIVATION_CHECK_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) queueDiningReconciliation();
    });
    window.addEventListener("beforeunload", stopDiningRealtime);
  }
  for (const id of ["guestOrdersRefresh", "checkQr"]) {
    document.getElementById(id).addEventListener("click", () => {
      refreshQrSession({ manual: true });
    });
  }
}

async function bootstrap() {
  setupToTopButton();
  setupMenuDetail();
  window.MenuSearch?.attach({ onChange() {
    if (selectedMenuDetailId) closeMenuDetail();
    if (menuRows.length) renderMenu();
  } });
  if (IS_SERVICE_PAGE) setupServerCall();
  if (IS_ORDER_PAGE) setupDiningOrders();

  await MenuLoader.start({
    read: fetchMenusFromSupabase,
    backup: IS_ORDER_PAGE || IS_SERVICE_PAGE ? undefined : fetchMenusFromGoogleSheet,
    render(items) {
      menuRows = items;
      menuStatus = items.length ? "" : "No items are available at this location right now.";
      selectedCategory = "All";
      selectedSubcategory = "All";
      selectedDietaryTags.clear();
      renderTabs();
      renderSubtabs();
      renderMenu();
      if (IS_ORDER_PAGE) renderOrderSummary();
    }
  });
}

bootstrap().catch(error => {
  window.ehwaReportError?.(IS_ORDER_PAGE ? "order-init" : "menu-unavailable", error);
  const list = document.getElementById("menuList");
  if (list) list.textContent = "Could not open the menu. Please refresh or ask your server.";
});
