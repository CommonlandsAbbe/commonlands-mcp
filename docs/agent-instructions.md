# Commonlands MCP Agent Instructions

> Commerce update (v0.4.3): cart create/read/update/cancel and checkout create/read use Shopify UCP. Retain owner tokens; customers review and pay on Shopify. The [current commerce guide](commerce.md) supersedes older endpoint, payload, and hidden-checkout examples below. Live `tools/list` remains authoritative.

Use this guide as the prescriptive policy for AI agents connected to Commonlands MCP.

## Core Rule

Catalog EFL, image circle, max FoV/FOV@image-circle, and distortion display fields are insufficient to compute field of view on a specific sensor. Do not interpolate interior-sensor FoV from those fields. Do not run your own FoV script. Always call Commonlands MCP:

- Use `calculate_field_of_view` for one lens/sensor pair.
- Use `match_lens_to_sensor` for catalog-wide lens finding on one sensor.
- Use `read_shopify_products` before stating live price, availability, product URL, Shopify Product/Variant GID, inventory signal, media, metafields, or cart payload.

There is no `find_lenses` tool in the current public surface. For "find lenses for this sensor/target FoV" requests, the closest correct path is `match_lens_to_sensor`, optionally followed by `match_lens_to_sensor`, `compare_lenses`, and `read_shopify_products`.

## Product inquiries

For a lens holder or accessory, pass its short part number to `resolve_lens_product`. For example, `CLA018` lists the published options, including `CLA018-LCP`. Use the selected full SKU for file and purchase requests. A similar prefix alone does not establish a match.

For a STEP model or PDF drawing, call `list_engineering_files` with the full SKU before opening DocSend. Check file access from the receiving workspace, then use `request_engineering_download` with the requested types. Get explicit permission before sharing the email. See the [download steps](../README.md#step-models-and-mechanical-drawings).

1. Search with the customer's product terms, for example `search_lens_catalog({"query":"9mm IR corrected M12"})`. Report the optical EFL from `eflMm` (9.1 mm for CIL092). For an exact EFL requirement, search for `9mm EFL`.
2. If the catalog returns no candidates, try `read_shopify_products({"query":"9mm"})` before ruling the product out. Check whether the customer needs a fixed lens or a zoom covering that length.
3. Call `resolve_lens_product({"sku":"CIL092"})` and confirm the filter option. IR correction describes the optics. It does not select an IR-cut filter.
4. Check the selected full SKU and requested quantity with `get_purchase_options`. Use `read_shopify_products` to verify price and stock per variant. Confirm dispatch, lead time and destination eligibility separately before promising shipment.

### Focal length searches

- A number alone means millimeters. `3`, `3mm` and `3.0 mm` find lenses from 2.5 mm up to but excluding 3.5 mm. At 3.5 mm a lens moves into the 4 mm results. The lens needs no focal length in its product URL.
- A decimal narrows the range. `2.5mm` covers 2.45 mm up to but excluding 2.55 mm. Trailing zeros do not change the range. Add `EFL` to a length with units for an exact match.
- Results rank by distance from the requested length. `focalLengthMatch` distinguishes `exact_efl`, an in-range match with a matching product URL label (`nominal_product_handle`), and other in-range matches (`rounded_efl`). Report the actual `eflMm` for all three.
- Combine terms as needed, for example `3mm fisheye`, `3mm wide-angle M12` or `4mm low distortion`. The live catalog returns up to 25 rows by default for focal lengths and 10 otherwise. Several apertures can share a family. Compare `count` with `totalMatches` and pass `nextOffset` as `offset` with the same query until it is absent.

## Default Lens-Selection Workflow

1. Identify the sensor model or active dimensions, resolution and pixel pitch.
2. Establish the required horizontal FoV and working distance. Discover the current tools with `tools/list`.
3. Use `match_lens_to_sensor` to find candidates, then `calculate_field_of_view` for final lens/sensor FoV and distortion. Preserve source, method and status.
4. Use `resolve_lens_product` to map the chosen family to current published Shopify variants. Select the full SKU explicitly.
5. Use `get_purchase_options` with that full SKU and requested quantity. Use `read_shopify_products` with metafields enabled for complete public specifications.
6. A base-price multiplication is an estimate. Do not invent quantity tiers, shipping, tax, lead time or quote expiry. Unknown means unknown.
7. Only create a cart or submit an RFQ after the buyer confirms the exact variant and quantity. Existing owner credentials remain mandatory for cart and checkout reads.

When `assess_lens_requirements` appears in `tools/list`, use it for explicit limits
on a shortlisted lens/sensor pair. Preserve its satisfied, failed and unknown
checks. Unknown is not a pass; a nominal pixel-pitch rating is not measured MTF.
The report covers the optical part number, not qualification of a selected
Shopify variant. See [engineering requirements](engineering-requirements.md).

## What To Trust

Lambda/DynamoDB owns optical results; Shopify owns current commerce and variant
facts. Production optical failures return errors without substituting fixtures.
Legacy product aliases resolve live Shopify data, and old fixture handoffs are
retired. Sensor reference fallback remains labeled. Do not resolve conflicting
family/variant specifications by guessing. CIL039 remains at its approved 5MP.

See [quantity and shipping semantics](purchase-options.md) and
[complete typed specifications](inventory-availability.md). An official Shopify
Shop MCP connection is separate from Commonlands MCP and browser WebMCP; use the
existing authenticated buyer handoff described in [commerce](commerce.md).

## FoV Output Handling

When using `match_lens_to_sensor`, prefer returned fields over derived values:

- `hfov`, `vfov`, `dfov`: per-sensor horizontal, vertical, and diagonal FoV.
- `fov`: canonical per-axis FoV object with horizontal, vertical, and diagonal degree fields.
- `coverageClass`: `full`, `inscribed`, `cropped`, or `unknown`.
- `coverage.pixelCounts`: sensor, covered, and cropped pixel counts when the Worker can compute them.
- `distortionAtFieldEdge`: field-edge distortion status/value/display summary.
- `provenance`: method/rev/source metadata returned by the Worker.
- `errors`: backend failures sanitized by part number where available.
- `source`, `correctionStatus`, `schemaVersion`, and `modelVersion`: the payload-level source and model context.

Preserve these fields in answers when explaining why a lens was selected. Do not invent provenance. If the payload does not say `method: real_height_table` or `rev: 2026-05`, do not claim it.

## Safe Answer Pattern

For a request like "Find M12 lenses for IMX477 around 50 degrees HFOV":

1. Call `match_lens_to_sensor` with `sensorPartNumber: "IMX477"`.
2. Filter/rank returned lenses by `hfov`, `coverageClass`, `coverage.pixelCounts`, mount, and backend errors.
3. Optionally call `compare_lenses` or `match_lens_to_sensor` for explanatory tradeoffs.
4. Call `read_shopify_products` for the final SKU candidates.
5. Answer with separate sections for optical fit and live purchase truth.

Good answer shape:

```text
For your selected sensor, these are the closest candidates returned by
match_lens_to_sensor. I checked each final sensor/lens pair using
calculate_field_of_view and retained its returned distortion status.

I resolved the selected family to a full Shopify SKU and checked the requested
quantity with get_purchase_options. Base price, online stock, backorder policy
and any missing commercial terms are reported separately.
```

## Prohibited Behavior

- Do not fetch Commonlands product pages directly as a substitute for MCP tools when bot protection blocks page access.
- Do not compute FoV from EFL and sensor dimensions in the model response.
- Do not interpolate from catalog max FoV, image circle, or distortion display fields.
- Do not expose raw Lambda/DynamoDB distortion coefficients, secrets, request arguments, customer data, or cart IDs beyond returned public fields.
- Do not perform Shopify product, variant, collection, tag, metafield, inventory, order, customer, discount, Acumatica, or database writes. Submit an RFQ only through the existing buyer-confirmed `submit_rfq` tool.
- Do not ask users for card numbers, CVV/CVC, passwords, payment tokens, or customer account credentials.
