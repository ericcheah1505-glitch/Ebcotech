// Installation jobs record how many door sets are being installed (same rules as the server).
export const usesDoorSets = (jobTypeName?: string | null) => /install/i.test(jobTypeName ?? '');

export const MAX_DOOR_SETS = 99;

type Doors = { product_model?: string | null; product_variant?: string | null; single_sets?: number | null; double_sets?: number | null };

export const hasSets = (j: Doors) => (j.single_sets ?? 0) + (j.double_sets ?? 0) > 0;

// "2 single + 1 double"
export const setsText = (j: Doors) =>
  [j.single_sets ? `${j.single_sets} single` : '', j.double_sets ? `${j.double_sets} double` : ''].filter(Boolean).join(' + ');

// "HH100 · 2 single + 1 double", or "HH100 SINGLE" for jobs without a set count.
export const doorText = (j: Doors) =>
  hasSets(j) ? [j.product_model, setsText(j)].filter(Boolean).join(' · ') : [j.product_model, j.product_variant].filter(Boolean).join(' ');
