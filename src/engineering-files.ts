import { engineeringFileIndex } from './engineering-file-index';
import { resolveLiveProduct } from './product-resolver';
import type { ShopifyReadAdapterEnv } from './shopify-read-adapter';

export const fileTypes = ['step', 'mechanical_drawing'] as const;
export type FileType = typeof fileTypes[number];

export interface EngineeringFile {
  sku: string;
  fileType: FileType;
  filename: string;
  revision: string | null;
  units: 'mm' | null;
  bytes: number;
  sha256: string;
}

export interface StoredFile {
  file: EngineeringFile;
  key: string;
  etag: string;
}

// The pilot keeps its original key and checksum, including for outstanding grants.
export const pilotSku = 'CIL034-F2.7-M12A660';
const bySku = new Map<string, StoredFile[]>();
for (const [sku, filename, revision, units, bytes, sha256, etag] of engineeringFileIndex) {
  const fileType = filename.endsWith('.pdf') ? 'mechanical_drawing' : 'step';
  const folder = sku === pilotSku && fileType === 'step' ? 'CIL034' : 'named';
  const entries = bySku.get(sku) ?? [];
  entries.push({ file: { sku, fileType, filename, revision, units, bytes, sha256 }, key: `${folder}/${sha256}/${filename}`, etag });
  bySku.set(sku, entries);
}

export function filesForSku(sku: string): readonly StoredFile[] {
  return bySku.get(sku.trim().toUpperCase()) ?? [];
}

export function cadModelForSku(sku: string) {
  return filesForSku(sku).find(entry => entry.file.fileType === 'step')?.file ?? null;
}

export function matchesObject(entry: StoredFile, obj: R2Object | null) {
  return obj?.etag === entry.etag && obj.size === entry.file.bytes;
}

// Canonical ordering binds the same selection on preview, confirmation and delivery.
export function selectedTypes(value: unknown): FileType[] | null {
  if (!Array.isArray(value) || !value.length || value.length > fileTypes.length) return null;
  const types = fileTypes.filter(t => value.includes(t));
  return types.length === value.length ? types : null;
}

export async function publishedVariant(env: ShopifyReadAdapterEnv, sku: string) {
  const product = await resolveLiveProduct(env, sku);
  if (product.selectionStatus === 'exact_variant') return { status: 'ok' as const };
  if (product.selectionStatus === 'requires_variant_selection') {
    return { status: 'requires_variant_selection' as const, skus: product.products.flatMap(p => p.variants.map(v => v.sku)) };
  }
  return { status: product.selectionStatus === 'not_found' ? 'not_found' as const : 'unavailable' as const };
}

export async function listEngineeringFiles(env: ShopifyReadAdapterEnv & { CAD_MODELS?: R2Bucket }, args: Record<string, unknown>) {
  const sku = typeof args.sku === 'string' ? args.sku.trim().toUpperCase() : '';
  const types = args.fileTypes === undefined ? fileTypes : selectedTypes(args.fileTypes);
  if (!sku || !types || Object.keys(args).some(key => key !== 'sku' && key !== 'fileTypes')) return { status: 'invalid_request' };
  const bucket = env.CAD_MODELS;
  if (!bucket) return { status: 'unavailable' };
  try {
    const selection = await publishedVariant(env, sku);
    if (selection.status !== 'ok') return selection;
    const entries = filesForSku(sku).filter(entry => types.includes(entry.file.fileType));
    if (!entries.length) {
      return { sku, status: 'not_found', files: [], unavailable: [], message: 'Shopify lists this SKU, but no approved file matches the requested selection.' };
    }
    const files: EngineeringFile[] = [];
    const unavailable: FileType[] = [];
    for (const entry of entries) {
      try {
        if (matchesObject(entry, await bucket.head(entry.key))) files.push(entry.file);
        else unavailable.push(entry.file.fileType);
      } catch {
        unavailable.push(entry.file.fileType);
      }
    }
    return {
      sku, files, unavailable,
      status: unavailable.length ? (files.length ? 'partial' : 'unavailable') : 'ok',
      ...(files.length ? { nextTool: 'request_engineering_download' } : {}),
    };
  } catch {
    return { status: 'unavailable' };
  }
}
