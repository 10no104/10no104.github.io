// The order validator uses these stored categories for variants and toppings.
const MenuCategories = (() => {
  const names = new Map([
    ["Drink", "Drinks"],
    ["Fried-Chicken", "Fried Chicken"],
    ["Rice-Cakes", "Tteokbokki"]
  ]);
  const keys = new Map(Array.from(names, ([key, name]) => [name, key]));
  const subcategories = new Map([
    ["Drinks", ["Soju", "Makgeolli", "Beer", "Highballs & Cocktails", "Sake & Wine", "Spirits", "Soft Drinks"]],
    ["Mains", ["Fried Chicken", "Tteokbokki", "Korean Pancakes"]],
    ["Rice & Noodles", ["Rice", "Noodles & Pasta", "Omurice"]]
  ]);

  function display(category) {
    return names.get(category) || category;
  }

  function stored(category) {
    return keys.get(category) || category;
  }

  // Only group tabs for guests. King and order payloads keep the original categories.
  const mainSections = subcategories.get("Mains");

  function tab(category) {
    return mainSections.includes(display(category)) ? "Mains" : category;
  }

  function subtab(item) {
    const category = display(item.category);
    const label = String(item.label || "").trim();
    // Standalone mains and topping cards remain available in Mains → All.
    if (category === "Mains" || (category === "Tteokbokki" && /^toppings?$/i.test(label))) return "";
    if (category === "Rice & Noodles" && item.flavor_group?.nameEn === "Omurice") return "Omurice";
    return mainSections.includes(category) ? category : label;
  }

  function labels(category, options) {
    const preferred = subcategories.get(display(category)) || [];
    const remaining = new Set(options);
    const ordered = preferred.filter(label => remaining.has(label));
    for (const label of ordered) remaining.delete(label);
    return [...ordered, ...remaining];
  }

  return { display, stored, tab, subtab, labels };
})();

if (typeof module !== "undefined") module.exports = MenuCategories;
