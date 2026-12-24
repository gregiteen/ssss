/**
 * Gate 3: Quarantine Ingress & Proof-Weighted TF-IDF.
 *
 * Untrusted external inputs (webhooks, transcripts, scraped web pages) land under
 * /vfs/quarantine/ stamped `provenance: external_untrusted`.
 *
 * Surface injection weights TF-IDF strictly by provenance indicator:
 *   I[prov ∈ { CNF_LEMMA, CDCL_CONFLICT, SIGNED_VERB }]
 * zeroing out untrusted prose to defeat stigmergic keyword-stuffing and indirect
 * prompt-poisoning attacks.
 */

export const QUARANTINE_PREFIX = '/vfs/quarantine/';
export const PROVENANCE_EXTERNAL_UNTRUSTED = 'external_untrusted';

export const TRUSTED_PROVENANCES = Object.freeze(new Set([
  'CNF_LEMMA',
  'CDCL_CONFLICT',
  'SIGNED_VERB',
]));

/**
 * Stamp an untrusted external ingress document into /vfs/quarantine/.
 */
export function stampQuarantineIngress(doc) {
  if (!doc || typeof doc !== 'object') {
    throw new TypeError('Ingress document must be an object');
  }
  const rawId = String(doc.id || 'unnamed').replace(/^\/+/, '').replace(/\.\./g, '_');
  const path = rawId.startsWith('vfs/quarantine/')
    ? `/${rawId}`
    : `${QUARANTINE_PREFIX}${rawId}`;

  return {
    id: doc.id || rawId,
    path,
    text: String(doc.text || ''),
    provenance: PROVENANCE_EXTERNAL_UNTRUSTED,
    quarantined: true,
  };
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length >= 2);
}

/**
 * Compute provenance indicator weight I[prov ∈ {CNF_LEMMA, CDCL_CONFLICT, SIGNED_VERB}].
 * Any document under /vfs/quarantine/ or without a trusted provenance receives weight 0.
 */
export function provenanceWeight(doc) {
  if (!doc || typeof doc !== 'object') return 0;
  if (typeof doc.path === 'string' && doc.path.startsWith(QUARANTINE_PREFIX)) {
    return 0;
  }
  if (doc.quarantined === true) return 0;
  return TRUSTED_PROVENANCES.has(doc.provenance) ? 1 : 0;
}

/**
 * Rank documents for surface memory injection using proof-weighted TF-IDF.
 * Untrusted/quarantined documents are strictly scored 0 and excluded from injection
 * regardless of keyword density.
 *
 * @param {string} query
 * @param {Array<{id: string, path?: string, text: string, provenance: string, quarantined?: boolean}>} documents
 * @param {{ limit?: number, includeZero?: boolean }} [options]
 * @returns {Array<{id: string, path?: string, provenance: string, score: number, rawTfIdf: number, weight: number}>}
 */
export function rankProofWeightedTfIdf(query, documents, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 10;
  const includeZero = Boolean(options.includeZero);
  const queryTerms = tokenize(query);
  if (queryTerms.length === 0 || !Array.isArray(documents) || documents.length === 0) {
    return [];
  }

  const tokenizedDocs = documents.map((doc) => ({
    doc,
    tokens: tokenize(doc?.text),
    weight: provenanceWeight(doc),
  }));

  // Compute IDF only over trusted documents so quarantine keyword-stuffing
  // cannot even skew inverse document frequency of legitimate lemmas.
  const trustedDocs = tokenizedDocs.filter((d) => d.weight > 0);
  const N = Math.max(trustedDocs.length, 1);

  const df = new Map();
  for (const term of new Set(queryTerms)) {
    let count = 0;
    for (const d of trustedDocs) {
      if (d.tokens.includes(term)) count++;
    }
    df.set(term, count);
  }

  const scored = tokenizedDocs.map(({ doc, tokens, weight }) => {
    let rawTfIdf = 0;
    if (tokens.length > 0) {
      const counts = new Map();
      for (const tok of tokens) {
        counts.set(tok, (counts.get(tok) || 0) + 1);
      }
      for (const term of queryTerms) {
        const tf = (counts.get(term) || 0) / tokens.length;
        const idf = Math.log((N + 1) / ((df.get(term) || 0) + 1)) + 1;
        rawTfIdf += tf * idf;
      }
    }

    const score = rawTfIdf * weight;
    return {
      id: doc.id,
      path: doc.path,
      provenance: doc.provenance,
      score,
      rawTfIdf,
      weight,
    };
  });

  return scored
    .filter((item) => includeZero || item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
