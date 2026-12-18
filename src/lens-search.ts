import { lensSpecifications } from './lens-specifications';
import { normalizeMountText } from './product-resolver';
import type { LiveLensInput } from './recommendations';

// Keep decimal numbers intact so 9mm cannot match 19mm or 1.9mm.
export function lensSearchTerms(text: string): string[] {
  const normalized = normalizeMountText(text.replace(/[‐‑–—]/g, '-'))
    .replace(/\bcs[ -]?mount\b/g, 'csmount')
    .replace(/\bm12[ -]mount\b/g, 'm12')
    .replace(/\bwideangle\b/g, 'wide angle')
    .replace(/\blowdistortion\b/g, 'low distortion')
    .replace(/\bfish[ -]eye\b/g, 'fisheye')
    .replace(/\binfrared\b/g, 'ir')
    .replace(/\bir[ -]correction\b/g, 'ir corrected')
    .replace(/\beffective focal length\b/g, 'efl')
    .replace(/(?<![\w.])\.(?=\d)/g, '0.')
    .replace(/\bf\s*\/\s*(?=\d)/g, 'f')
    .replace(/(\d)[ -]+(mm|mp)\b/g, '$1$2')
    .replace(/\b(\d+(?:\.\d+)?)(mm|mp)\b/g, (_, number: string, unit: string) => String(Number(number)) + unit);
  return normalized.match(/[a-z0-9]+(?:\.\d+)?[a-z]*/g) ?? [];
}

const filler = new Set(['a', 'an', 'the', 'for', 'with', 'lens', 'lenses', 'focal', 'length', 'commonlands']);

function productTerms(url: string): string[] {
  // Only the storefront handle contributes descriptive words. SKU, mount,
  // aperture and resolution must come from the optical record.
  const handle = /^https:\/\/(?:www\.)?commonlands\.com\/products\/([^/?#]+)/i.exec(url)?.[1];
  return handle ? lensSearchTerms(handle) : [];
}

// Compute both endpoints from integer ticks. Adding 0.05 in floating point
// can otherwise put a half step in both adjacent searches.
function focalRange(focal: string) {
  const value = focal.slice(0, -2);
  const mm = Number(value);
  const scale = 10 ** (value.split('.')[1]?.length ?? 0);
  const tick = Math.round(mm * scale);
  return { mm, lower: (tick - 0.5) / scale, upper: (tick + 0.5) / scale };
}

export function catalogQueryTerms(query: string) {
  const description = query.trim().replace(/^(?:i (?:need|want|am looking for)|looking for|find|do you have|can you recommend)\s+/i, '');
  const bareNumber = /^(?:\d{1,3}(?:\.\d{1,3})?|\.\d{1,3})$/.test(description);
  return lensSearchTerms(bareNumber ? description + 'mm' : description);
}

export function searchLiveLenses(lenses: LiveLensInput[], query: string, limit?: number, offset = 0) {
  const tokens = catalogQueryTerms(query).filter(term => !filler.has(term));
  const focal = tokens.find(term => /^\d+(?:\.\d+)?mm$/.test(term));
  const range = focal ? focalRange(focal) : undefined;
  const safeLimit = Math.min(Math.max(Math.trunc(limit ?? (focal ? 25 : 10)) || 10, 1), 25);
  const exactOnly = tokens.includes('efl');
  const words = tokens.filter(term => term !== focal && !(focal && term === 'efl'));
  if ((query.trim() && !tokens.length) || (range && range.mm <= 0)) return { results: [], totalMatches: 0 };

  const matches = [];
  for (const lens of lenses) {
    if (range) {
      if (!Number.isFinite(lens.eflMm) || lens.eflMm <= 0) continue;
      if (exactOnly ? lens.eflMm !== range.mm : lens.eflMm < range.lower || lens.eflMm >= range.upper) continue;
    }
    const delta = range ? Math.abs(lens.eflMm - range.mm) : 0;
    const handle = productTerms(lens.productUrl);

    const sku = lens.sku.toLowerCase();
    const specs = lensSearchTerms([lens.mount, lens.lensType, lens.resolution].join(' '));
    const keywords = handle.filter(term => /^(?:[a-z]+|ip\d+k?)$/.test(term) && !term.endsWith('mount'));
    const matchesWords = words.every(term => {
      if (term.startsWith('cil')) return sku.startsWith(term);
      if (/^f\d/.test(term)) return lens.fNumber > 0 && Number(term.slice(1)) === lens.fNumber;
      return specs.includes(term) || keywords.includes(term);
    });
    if (!matchesWords) continue;
    const basis = delta === 0 ? 'exact_efl' : focal && handle.includes(focal) ? 'nominal_product_handle' : 'rounded_efl';
    matches.push({ lens, delta, basis, exactSku: words.includes(sku) });
  }

  matches.sort((a, b) => a.delta - b.delta || Number(b.exactSku) - Number(a.exactSku));
  const results = matches.slice(offset, offset + safeLimit).map(({ lens, basis }) => ({
    sku: lens.sku,
    mount: lens.mount,
    lensType: lens.lensType,
    eflMm: lens.eflMm,
    ...(focal ? { focalLengthMatch: basis } : {}),
    fNumber: lens.fNumber,
    imageCircleMm: lens.imageCircleMm,
    resolution: lens.resolution,
    productUrl: lens.productUrl,
    ...lensSpecifications(lens),
  }));
  const next = offset + results.length;
  return { results, totalMatches: matches.length, ...(next < matches.length ? { nextOffset: next } : {}) };
}
