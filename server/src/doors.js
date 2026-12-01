// Installation jobs record how many door sets are being installed: single doors and double doors.
export const usesDoorSets = (jobTypeName) => /install/i.test(jobTypeName ?? '');

export const MAX_DOOR_SETS = 99;

export const hasSets = (job) => (job.single_sets ?? 0) + (job.double_sets ?? 0) > 0;

// "2 single + 1 double"
export const setsText = (job) =>
  [job.single_sets ? `${job.single_sets} single` : '', job.double_sets ? `${job.double_sets} double` : ''].filter(Boolean).join(' + ');

// "HH100 · 2 single + 1 double", or "HH100 SINGLE" for jobs without a set count.
export const doorText = (job) =>
  hasSets(job) ? [job.product_model, setsText(job)].filter(Boolean).join(' · ') : [job.product_model, job.product_variant].filter(Boolean).join(' ');

// The old single/double field follows the counts: set when every set is the same kind.
export const variantFromSets = (single, double) => (single && !double ? 'SINGLE' : double && !single ? 'DOUBLE' : null);
