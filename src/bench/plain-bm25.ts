// Reference BM25 for the retrieval benchmark: no database, no stop-word tricks, no all-terms-first pass. Okapi BM25
// (k1 1.2, b 0.75, Lucene idf) over lowercase alphanumeric tokens. It exists so Monomem's own keyword search is
// compared against a plain textbook BM25 on the same documents, questions and scoring.
const tokens = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Document indexes best-first (score > 0 only). */
export function plainBm25(docs: string[], query: string, k1 = 1.2, b = 0.75): number[] {
  const tf = docs.map((d) => {
    const m = new Map<string, number>();
    for (const t of tokens(d)) m.set(t, (m.get(t) ?? 0) + 1);
    return m;
  });
  const len = docs.map((d) => tokens(d).length);
  const avg = len.reduce((a, x) => a + x, 0) / Math.max(1, docs.length);
  const q = [...new Set(tokens(query))];
  const idf = q.map((t) => {
    const df = tf.reduce((a, m) => a + (m.has(t) ? 1 : 0), 0);
    return Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
  });
  const score = docs.map((_, i) => q.reduce((a, t, j) => {
    const f = tf[i].get(t) ?? 0;
    return f ? a + idf[j] * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len[i]) / avg))) : a;
  }, 0));
  return score.map((s, i) => [s, i] as const).filter(([s]) => s > 0).sort((x, y) => y[0] - x[0] || x[1] - y[1]).map(([, i]) => i);
}
