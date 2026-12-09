// English dictionary, keys for Category names and Category field messages (category.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  // Preset category names (#8: names live in the dictionary, keyed by Category id)
  "category.name.delivery": "Delivery / pickup",
  "category.name.moving": "Moving",
  "category.name.rubbish-removal": "Rubbish removal",
  "category.name.house-cleaning": "House cleaning",
  "category.name.end-of-tenancy-cleaning": "End-of-tenancy cleaning",
  "category.name.carpet-cleaning": "Carpet cleaning",
  "category.name.exterior-washing": "Exterior / water-blast / window washing",
  "category.name.gardening": "Gardening / lawn mowing / weeding",
  "category.name.general-repair": "General repair",
  "category.name.assembly-install": "Furniture assembly / appliance install",
  "category.name.painting": "Painting / wall patching",
  "category.name.locksmith": "Locksmith",
  "category.name.plumbing": "Plumbing",
  "category.name.electrical": "Electrical",
  "category.name.gasfitting": "Gasfitting",
  "category.unknown": "Unknown category",
  // Post-a-job Category field and operator back office
  "category.field.label": "Category",
  "category.field.placeholder": "Select a category",
  "category.error.required": "Choose a category.",
  "category.error.unavailable": "This category is no longer available.",
  "category.status.active": "Active",
  "category.status.inactive": "Inactive",
} as const;
