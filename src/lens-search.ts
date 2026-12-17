import { lensSpecifications } from './lens-specifications';
import { normalizeMountText } from './product-resolver';
import type { LiveLensInput } from './recommendations';

// Keep decimal numbers intact so 9mm cannot match 19mm or 1.9mm.
export function lensSearchTerms(text: string): string[] {
  const normalized = normalizeMountText(text.replace(/[‐‑–—]/g, '-'))
    .replace(/\bcs[ -]?mount\b/g, 'csmount')
    .replace(/\bm12[ -]mount\b/g, 'm12')
    .replace(/\bwideangle\b/g, 'wide angle')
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

export function searchLiveLenses(lenses: LiveLensInput[], query: string, limit: number) {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 10, 1), 25);
  const description = query.trim().replace(/^(?:i (?:need|want|am looking for)|looking for|find)\s+/i, '');
  const tokens = lensSearchTerms(description).filter(term => !filler.has(term));
  const focal = tokens.find(term => /^\d+(?:\.\d+)?mm$/.test(term));
  const requestedMm = focal ? Number(focal.slice(0, -2)) : undefined;
  const exactOnly = tokens.includes('efl');
  const words = tokens.filter(term => term !== focal && !(focal && term === 'efl'));
  if (query.trim() && !tokens.length) return [];
  if (requestedMm !== undefined && requestedMm <= 0) return [];

  const matches = [];
  for (const lens of lenses) {
    const handle = productTerms(lens.productUrl);
    // A storefront name can round a focal length to the nearest millimetre.
    // Require the actual label as evidence and reject conflicting/stale URLs.
    const delta = requestedMm === undefined ? 0 : Math.abs(lens.eflMm - requestedMm);
    if (focal && lens.eflMm <= 0) continue;
    if (focal && delta > 0 && (exactOnly || delta > 0.5 || !handle.includes(focal))) continue;

    const sku = lens.sku.toLowerCase();
    const specs = lensSearchTerms([lens.mount, lens.lensType, lens.resolution].join(' '));
    const keywords = handle.filter(term => /^(?:[a-z]+|ip\d+k?)$/.test(term) && !term.endsWith('mount'));
    const matchesWords = words.every(term => {
      if (term.startsWith('cil')) return sku.startsWith(term);
      if (/^f\d/.test(term)) return lens.fNumber > 0 && Number(term.slice(1)) === lens.fNumber;
      return specs.includes(term) || keywords.includes(term);
    });
    if (!matchesWords) continue;
    matches.push({ lens, delta, exactSku: words.includes(sku) });
  }

  matches.sort((a, b) => a.delta - b.delta || Number(b.exactSku) - Number(a.exactSku));
  return matches.slice(0, safeLimit).map(({ lens, delta }) => ({
    sku: lens.sku,
    mount: lens.mount,
    lensType: lens.lensType,
    eflMm: lens.eflMm,
    ...(focal ? { focalLengthMatch: delta === 0 ? 'exact_efl' : 'nominal_product_handle' } : {}),
    fNumber: lens.fNumber,
    imageCircleMm: lens.imageCircleMm,
    resolution: lens.resolution,
    productUrl: lens.productUrl,
    ...lensSpecifications(lens),
  }));
}
