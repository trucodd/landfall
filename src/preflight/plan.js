// Stage 3 - typed Action Plan schema.
//
// The model may only propose writes this schema can express. It suggests; the
// policy engine disposes. Inputs from chat/actions are untrusted, so the
// resolver re-verifies permissions with live asUser calls and the engine never
// treats a model-supplied `permitted` flag as authoritative [S31][S67].
// This module only normalises shape - it performs no checks and no I/O.

export function normalizePlan(value = {}) {
  const writes = Array.isArray(value.writes) ? value.writes.map((write, index) => ({
    seq: index + 1,
    type: String(write.type || 'UNSPECIFIED'),
    product: String(write.product || 'jira'),
    target: String(write.ari || write.targetAri || write.target || ''),
    permitted: write.permitted !== false,
    risk: String(write.risk || 'LOW').toUpperCase(),
    diff: write.diff || null,
  })) : [];

  const products = Array.isArray(value.products)
    ? value.products.map((product) => String(product))
    : [...new Set(writes.map((write) => write.product))];

  return {
    writes,
    products,
    draftCriteria: Array.isArray(value.draftCriteria) ? value.draftCriteria : [],
    summary: typeof value.summary === 'string' ? value.summary : '',
  };
}
