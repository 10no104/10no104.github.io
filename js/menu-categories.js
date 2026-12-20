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
    ["Mains", ["Chicken, Pork & Beef", "Cutlets & Sets", "Bar Favourites"]],
    ["Tteokbokki", ["Tteokbokki", "Toppings"]],
    ["Rice & Noodles", ["Rice", "Noodles & Pasta"]],
    ["Small Plates", ["Bar Snacks", "Fried Bites", "Fruit"]]
  ]);

  function display(category) {
    return names.get(category) || category;
  }

  function stored(category) {
    return keys.get(category) || category;
  }

  function labels(category, options) {
    const preferred = subcategories.get(display(category)) || [];
    const remaining = new Set(options);
    const ordered = preferred.filter(label => remaining.has(label));
    for (const label of ordered) remaining.delete(label);
    return [...ordered, ...remaining];
  }

  return { display, stored, labels };
})();

if (typeof module !== "undefined") module.exports = MenuCategories;
