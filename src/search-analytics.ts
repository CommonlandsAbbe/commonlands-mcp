import { catalogQueryTerms, lensSearchTerms } from './lens-search';

// Searchable text is open-ended. Analytics accepts only bounded optical labels.
const opticalLabels = new Set([
  'm12', 'm8', 'm7', 'cmount', 'csmount', 'efl', 'fisheye', 'telephoto', 'wide-angle',
  'mid-range', 'low-distortion', 'no-distortion', 'rectilinear', 'stereographic',
  'ir', 'ir-corrected', 'ir-cut', 'nir', 'ip67', 'ip69k', 'zoom', 'macro',
]);
const opticalValue = /^(?:cil\d{3}[a-z]?|\d{1,3}(?:\.\d{1,3})?(?:mm|mp)|f\d{1,2}(?:\.\d{1,2})?)$/;

function opticalSummary(query: string, tokenize = lensSearchTerms): string {
  if (query.length > 512) return 'other';
  const text = query.split(/\s+/).filter(word => !/@|:\/\/|www\./i.test(word)).join(' ');
  const terms = tokenize(text).join(' ')
    .replace(/\b(ir corrected|ir cut|wide angle|mid range|low distortion|no distortion)\b/g, phrase => phrase.replace(' ', '-'))
    .split(' ');
  const labels = terms.filter(term => opticalLabels.has(term) || opticalValue.test(term));
  return [...new Set(labels)].sort().slice(0, 12).join(' ') || 'other';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchedFamilies(rows: unknown[]): string {
  const families = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row) || typeof row.sku !== 'string') continue;
    const family = /^(CIL\d{3}[A-Z]?)(?:-|$)/i.exec(row.sku)?.[1];
    if (family) families.add(family.toUpperCase());
  }
  return [...families].join(',');
}

export function searchAnalytics(tool: string, args: unknown, content: unknown) {
  if (!isRecord(content) || !isRecord(args)) return;
  if ((tool === 'search_lens_catalog' || tool === 'search_lenses') && content.schemaVersion === 'catalog.live.v1') {
    if (args.offset || typeof args.query !== 'string' || !args.query.trim() || !Array.isArray(content.results)) return;
    return {
      source: 'catalog_search_v1',
      terms: opticalSummary(args.query, catalogQueryTerms),
      families: matchedFamilies(content.results),
      count: content.results.length,
    };
  }

  if ((tool === 'read_shopify_products' || tool === 'search_catalog') && content.schemaVersion === 'shopify.live_read.v1') {
    // Use the actual search selected by the adapter, including the nested legacy alias.
    if (args.after || !isRecord(content.query) || typeof content.query.search !== 'string' || !Array.isArray(content.products)) return;
    const variants = content.products.flatMap(product =>
      isRecord(product) && Array.isArray(product.variants) ? product.variants : []);
    return {
      source: 'shopify_search_v1',
      terms: opticalSummary(content.query.search),
      families: matchedFamilies(variants),
      count: content.products.length,
    };
  }
}
