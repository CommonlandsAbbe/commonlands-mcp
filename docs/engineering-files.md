# STEP models and mechanical drawings

Follow the [agent download steps](../README.md#step-models-and-mechanical-drawings). The existing `ENABLE_CAD_DOWNLOADS`, `CAD_DB` and `CAD_MODELS` bindings gate both tools. No new tables, object uploads or public bucket permissions are required for a Worker already running the [STEP pilot](cad-pilot.md).

## File selection

`list_engineering_files` requires a unique published Shopify SKU. A family such as `CLA018` can return `requires_variant_selection` with candidate SKUs. A listing checks the current R2 size and ETag for each mapped file. Use only entries in `files`.

- `not_found` means there was no matching product or file mapping for the selection.
- `partial` means at least one mapped object failed inspection. The other listed files are available separately.
- `unavailable` means the product lookup or storage check could not establish availability. Retry later. Never substitute another SKU.

`resolve_lens_product.cadModels` remains a directory of STEP mappings. Only the file tools check current storage. The original pilot STEP keeps its existing key, hash, response shape and registration flow.

## Release review

The December 20, 2026 manifest in `src/engineering-file-index.ts` covers 157 STEP files and 206 drawings across 273 SKUs. It uses the private November 29 R2 rename log, current object metadata and published Shopify variant IDs. New uploads require a reviewed manifest change. Keep private files, credentials and lead records outside Git.

1. Match the full part number to one published Shopify variant. Exclude competing revisions unless engineering has selected one. Never infer compatibility from a family or a similar suffix.
2. Verify the file opens in the declared format. For PDFs verify the drawing title block and revision. Check the migration record for matching SHA-256 and byte count, then compare with the current object, content type and ETag. Exclude archives, alternate views and unverified files.
3. Add one entry per SKU and file type in the manifest. Leave unknown units or revision as `null`. Review the diff, run `npm run verify` and confirm the listing for that SKU with the released Worker.

The holder files received a separate byte-level check. `CLA018 - STEP Model.stp` explicitly identifies `CLA018-LCP` internally. Hold `CLA019` for drawing revision and variant review, `CLA020` for PC versus PCG confirmation and `CLA024` for the exact variant. A matching checksum verifies file identity only. Check mounting geometry against the released drawing before board fabrication.

## Consent and delivery

Discovery writes no registration. Preview stores a short-lived request hash, SKU, selection fingerprint and disclosure version in `cad_requests`. One approval records the unverified email against the same selection. Repeating confirmation with the same email and token reuses the grant and expiry.

The existing `model_sha256` column holds the file checksum for a single selection. For a pair it holds SHA-256 of `engineering-files-v1/` followed by the sorted `type:sha256` strings joined with `/`. A changed mapping invalidates a pair. A grant lasts 15 minutes after confirmation and covers only the requested SKU and selection. Revocation applies to the whole grant. `first_served_at` records the first response carrying bytes for that registration. It cannot establish that both files arrived or that a CAD application opened them.
