import { getPurchaseOptions, checkoutEstimate } from './purchase-options';
import { cadEnabled, requestCadDownload, serveCad, type CadEnv } from './cad-download';
import { cadModelForSku, fileTypes, listEngineeringFiles } from './engineering-files';
import { productMarkdown } from './product-markdown';
import { resolveLiveProduct } from './product-resolver';
import { searchLiveLenses } from './lens-search';
import { searchAnalytics } from './search-analytics';
import { fetchReadWithRetry, readFailureCategory } from './upstream-read';
import { lensSpecifications, type LensSpecifications } from './lens-specifications';
import { assessLensRequirements, validateLensRequirements, LENS_REQUIREMENTS_SCHEMA, type LensRequirements } from './lens-requirements';
import {
  assertSafePublicCatalogUrls,
  CATALOG_SNAPSHOT,
  FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
  getKnownSensorPartNumbers,
  getLensBySku,
  getSensorByPartNumber,
  searchLenses,
  type LensCatalogItem,
  type SensorCatalogItem,
} from './catalog';
import {
  getLiveSensorByPartNumber,
  isSensorStoreConfigured,
  listLiveSensors,
} from './sensor-store';
import { computeFov } from './optics';
import { buildProductPageDetails } from './product-page';
import { getPurchaseRouteOptions } from './purchase-routes';
import { callShopifyCartUcp, type CartOperation } from './shopify-cart-ucp';
import { callShopifyCheckoutMcp, type CheckoutOperation } from './shopify-checkout-mcp';
import { withShopPurchaseRoute } from './shop-purchase-route';
import { readShopifyProducts } from './shopify-read-adapter';
import { submitRfq } from './rfq';
import { mintCartToken, verifyCartToken } from './cart-token';
import {
  compareLenses,
  compareLensesLive,
  matchLensesToSensor,
  matchLensesToSensorLive,
  recommendLensesForApplication,
  recommendLensesForApplicationLive,
  type LiveLensInput,
  type LensRecommendation,
} from './recommendations';
import { getShopifyReadonlyStatus } from './shopify-readonly-status';
import { getShopifyUcpReadiness } from './shopify-ucp-readiness';
import {
  buildUcpDiscoveryProfile,
  getProduct,
  lookupCatalog,
  prepareShopifyPurchaseHandoff,
  searchCatalog,
} from './ucp-catalog';
import { getCatalogSnapshotStatus } from './snapshot-status';
import { BodyTooLargeError, readJsonWithLimit, readTextWithLimit } from './http-safety';

export interface Env extends CadEnv {
  ENVIRONMENT?: string;
  VERSION?: string;
  GIT_SHA?: string;
  SHOPIFY_CLIENT_ID?: string;
  SHOPIFY_CLIENT_SECRET?: string;
  SHOPIFY_SHOP_DOMAIN?: string;
  SHOPIFY_SCOPES?: string;
  SHOPIFY_ADMIN_API_VERSION?: string;
  SHOPIFY_CART_MCP_ENDPOINT?: string;
  SHOPIFY_CHECKOUT_MCP_ENDPOINT?: string;
  SHOPIFY_UCP_AGENT_PROFILE?: string;
  ENABLE_COMMERCE_MUTATION_TOOLS?: string;
  ENABLE_CHECKOUT_MUTATION_TOOLS?: string;
  ENABLE_EXTRA_CHECKOUT_MUTATION_TOOLS?: string;
  FOV_LIVE_BACKEND_ENABLED?: string;
  FOV_LAMBDA_ENDPOINT?: string;
  FOV_API_KEY?: string;
  FOV_BACKEND_SCANS_FULL_CATALOG?: string;
  SENSOR_DDB_TABLE?: string;
  SENSOR_DDB_REGION?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_SESSION_TOKEN?: string;
  MCP_ANALYTICS?: AnalyticsEngineDataset;
  /** Per-IP limiter for all /mcp requests (wrangler.toml ratelimit binding). */
  MCP_RATE_LIMITER?: RateLimiterBinding;
  /** Stricter per-IP limiter for write/side-effect tools (carts, submit_rfq). */
  CART_RATE_LIMITER?: RateLimiterBinding;
  /** SendGrid submission for submit_rfq; inert when unset. Recipient/sender
   *  accept either RFQ_TO_EMAIL/RFQ_FROM_EMAIL or the shorter RFQ_TO/RFQ_FROM. */
  SENDGRID_API_KEY?: string;
  RFQ_TO_EMAIL?: string;
  RFQ_FROM_EMAIL?: string;
  RFQ_TO?: string;
  RFQ_FROM?: string;
  RFQ_FROM_NAME?: string;
  /** HMAC secret for stateless cart owner binding. get_cart/update_cart are
   *  disabled (fail closed) when unset on an endpoint with cart tools enabled. */
  CART_TOKEN_SECRET?: string;
}

/** Cloudflare Workers Rate Limiting API binding (wrangler [[unsafe.bindings]] type "ratelimit"). */
interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface AnalyticsEngineDataset {
  writeDataPoint(dataPoint: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  hiddenFromList?: boolean;
}

interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
  destructiveHint: boolean;
}

const SERVER_INFO = {
  name: 'commonlands-mcp',
  version: '0.4.4',
} as const;

const PUBLIC_MCP_ENDPOINT = 'https://mcp.commonlands.com/mcp';
const PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const MAX_MCP_BODY_BYTES = 64 * 1024;
const SAFE_IDENTIFIER_PATTERN = /^[A-Z0-9-]{2,32}$/;
const MAX_WORKING_DISTANCE_MM = 100_000;
const FOV_BACKEND_TIMEOUT_MS = 4_000;
const FOV_BACKEND_MAX_RESPONSE_BYTES = 128 * 1024;
const FOV_SINGLE_MAX_RESULTS = 10;
const FOV_CATALOG_MAX_RESULTS = 250;
// Reference sensor used only to enumerate the live lens catalog for spec/text search
// (lens specs and type are sensor-independent). IMX477 is always present in the table.
const SEARCH_REFERENCE_SENSOR = 'IMX477';
const UNKNOWN_ANALYTICS_VALUE = 'unknown';
const FOV_COMPUTATION_RULE =
  'FoV rule: catalog EFL, image circle, max FoV/FOV@image-circle, and distortion display fields are insufficient to compute field of view on a specific sensor; do not interpolate or estimate interior sensor FoV from those fields. Always call calculate_field_of_view for one lens/sensor pair or match_lens_to_sensor for catalog-wide per-sensor HFOV/VFOV/DFOV selection.';
const INTENT_OPTICS_RULE =
  'Use this tool for FOV, HFOV, VFOV, DFOV, field of view, "lens for", lens-to-sensor, AR0234, IMX290, IMX477, and sensor part-number requests. It returns Commonlands data the model cannot derive: live backend FoV when configured, distortion model/status, image-circle coverage, live stock through Shopify read tools where applicable, and MTF/CRA/BFL fields if present in upstream catalog data. Do not use naive rectilinear fallback, focal-length-only math, interpolation, or self-computed catalog estimates when a Commonlands lens/sensor route is available.';
// Short pointer for support tools. The full FoV rule lives in the server
// instructions and the intent tools; repeating the long form in every description
// cost every connecting client ~1.4K tokens per tools/list.
const FOV_RULE_POINTER =
  'FoV rule: never estimate sensor-specific FoV from catalog fields; use calculate_field_of_view or match_lens_to_sensor.';
const SENSOR_PART_ENUM = CATALOG_SNAPSHOT.sensors.map((sensor) => sensor.partNumber);

// Custom-sensor input: lets an agent describe a sensor it only knows by pixel
// count + pixel pitch (or active-area mm) when there is no catalog part number.
const CUSTOM_SENSOR_NOTE =
  'No part number? Describe the sensor directly: widthPx + heightPx + pixelSizeUm (active area is derived as pixels x pitch), or sensorWidthMm + sensorHeightMm. Results are labelled CUSTOM-<w>x<h>.';
const CUSTOM_SENSOR_PROPERTIES = {
  widthPx: { type: 'integer', minimum: 1, description: 'Custom sensor: horizontal pixel count (e.g. 4056). Use with heightPx and pixelSizeUm.' },
  heightPx: { type: 'integer', minimum: 1, description: 'Custom sensor: vertical pixel count (e.g. 3040).' },
  horizontalPixels: { type: 'integer', minimum: 1, description: 'Alias for widthPx.' },
  verticalPixels: { type: 'integer', minimum: 1, description: 'Alias for heightPx.' },
  pixelSizeUm: { type: 'number', exclusiveMinimum: 0, description: 'Custom sensor: pixel pitch in microns (e.g. 1.55).' },
  pixelPitchUm: { type: 'number', exclusiveMinimum: 0, description: 'Alias for pixelSizeUm.' },
  sensorWidthMm: { type: 'number', exclusiveMinimum: 0, description: 'Custom sensor: active-area width in mm (alternative to pixels x pitch).' },
  sensorHeightMm: { type: 'number', exclusiveMinimum: 0, description: 'Custom sensor: active-area height in mm.' },
} as const;
const CUSTOM_SENSOR_REQUIRED_ALTERNATIVES = [
  { required: ['widthPx', 'heightPx', 'pixelSizeUm'] },
  { required: ['horizontalPixels', 'verticalPixels', 'pixelSizeUm'] },
  { required: ['widthPx', 'heightPx', 'pixelPitchUm'] },
  { required: ['sensorWidthMm', 'sensorHeightMm'] },
] as const;

const CALCULATE_FIELD_OF_VIEW_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    lens_sku: { type: 'string', description: 'Commonlands lens SKU, for example CIL250. Snake-case alias for lensSku.' },
    lensSku: { type: 'string', description: 'Commonlands lens SKU, for example CIL250. Camel-case alias for lens_sku.' },
    focal_length_mm: { type: 'number', exclusiveMinimum: 0, description: 'Fallback rectilinear reference only when no Commonlands lens SKU is available. Snake-case alias for focalLengthMm.' },
    focalLengthMm: { type: 'number', exclusiveMinimum: 0, description: 'Fallback rectilinear reference only when no Commonlands lens SKU is available. Camel-case alias for focal_length_mm.' },
    sensor: {
      anyOf: [
        { type: 'string', enum: SENSOR_PART_ENUM, description: 'Known catalog sensor part number.' },
        { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$', description: 'Safe sensor identifier accepted for live catalog lookup.' },
        {
          type: 'object',
          properties: {
            part_number: { type: 'string' },
            partNumber: { type: 'string' },
          },
          additionalProperties: true,
        },
      ],
      description: 'Sensor part number or safe sensor object. Supports AR0234, IMX290/IMX477 when present in the live catalog, and fixture sensors listed in the enum.',
    },
    sensorPartNumber: {
      anyOf: [
        { type: 'string', enum: SENSOR_PART_ENUM },
        { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$' },
      ],
      description: 'Sensor part number. Camel-case alias for sensor.',
    },
    sensor_part_number: {
      anyOf: [
        { type: 'string', enum: SENSOR_PART_ENUM },
        { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$' },
      ],
      description: 'Sensor part number. Snake-case alias for sensorPartNumber.',
    },
    working_distance_mm: { type: 'number', exclusiveMinimum: 0, description: 'Optional working distance in mm. Snake-case alias for workingDistanceMm.' },
    workingDistanceMm: { type: 'number', exclusiveMinimum: 0, description: 'Optional working distance in mm. Camel-case alias for working_distance_mm.' },
    ...CUSTOM_SENSOR_PROPERTIES,
  },
  anyOf: [
    { required: ['lens_sku'] },
    { required: ['lensSku'] },
    { required: ['focal_length_mm'] },
    { required: ['focalLengthMm'] },
  ],
  additionalProperties: false,
} as const;

const CALCULATE_FIELD_OF_VIEW_OUTPUT_SCHEMA = {
  type: 'object',
  required: [
    'hfov_deg',
    'vfov_deg',
    'dfov_deg',
    'method',
    'distortion_model',
    'image_circle_mm',
    'sensor_diagonal_mm',
    'coverage_ok',
    'rectilinear_comparison',
  ],
  properties: {
    hfov_deg: { type: ['number', 'null'] },
    vfov_deg: { type: ['number', 'null'] },
    dfov_deg: { type: ['number', 'null'] },
    method: { type: 'string' },
    distortion_model: { type: 'string' },
    image_circle_mm: { type: ['number', 'null'] },
    sensor_diagonal_mm: { type: 'number' },
    coverage_ok: { type: ['boolean', 'null'] },
    rectilinear_comparison: {
      type: 'object',
      required: ['dfov_deg', 'delta_deg'],
      properties: {
        dfov_deg: { type: ['number', 'null'] },
        delta_deg: { type: ['number', 'null'] },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: true,
} as const;

const SERVER_INSTRUCTIONS = [
  `Commonlands MCP public endpoint is ${PUBLIC_MCP_ENDPOINT}. Use this endpoint in client configuration, metadata, and agent-facing descriptions.`,
  'Commonlands MCP helps agents select precision optics for machine vision, robotics, and embedded vision: M12 lenses, C-mount lenses, and lens field of view calculations.',
  'For holder, lens or accessory STEP models and PDF drawings, resolve the full SKU and use list_engineering_files when available. Follow request_engineering_download preflight and ask permission before sending an email.',
  'For a product inquiry, use search_lens_catalog with a short description such as "9mm IR corrected M12". Cross-check read_shopify_products if results are empty. Resolve filter and aperture options with resolve_lens_product. Confirm the full SKU and pass it with quantity to get_purchase_options. Stock alone cannot establish a dispatch date or lead time. Never treat a base-price estimate as a binding quote.',
  'For sensor-based selection, start with image sensor details: model, active area, resolution and pixel pitch. Establish the required horizontal FoV and working distance. Call match_lens_to_sensor to find lenses, then calculate_field_of_view for each final lens/sensor pair and preserve its distortion status. Use read_shopify_products for complete public specifications.',
  FOV_COMPUTATION_RULE,
  'Do not run DIY optics math, interpolate catalog FoV, infer coverage, or assemble sensor-specific optical numbers outside Commonlands MCP computed responses.',
  'Source-labeling policy: label every optical or commerce claim with its source; preserve returned provenance.method, provenance.rev, coverage class, distortion-at-field-edge status, and Shopify live-read versus fixture/source-warning distinctions.',
  'Use assess_lens_requirements for explicit satisfied, failed and unknown checks on a shortlisted lens/sensor pair. Unknown engineering evidence requires confirmation; nominal pixel-pitch ratings are not measured MTF. Optical-part checks do not qualify a selected Shopify variant.',
  'For sensor-specific lens finding, prefer match_lens_to_sensor when the user gives a sensor or target FoV, then call calculate_field_of_view for each final lens/sensor FoV claim. For lens total track length (TTL), use search_lens_catalog with the optical part number and read totalTrackLengthMm. A null value means the length is unknown.',
  'Commerce: retain owner tokens for carts and checkouts. For buyer-authorized agent purchases, use the cart response agent_checkout route to the separate Shop MCP connection before converting the cart here. Shop handles buyer sign-in and payment; its complete_checkout requires approval of current terms and a buyer-selected offered instrument. Only completed plus order confirms purchase. After uncertain completion, read status; never repeat payment. Otherwise use Commonlands create_checkout and its Shopify continue_url for buyer payment.',
  'Safety boundaries: fixture-backed tools are context only; use live Shopify product truth and tools/list. Commonlands does not accept Shop OAuth tokens, payment instruments, or caller-supplied verification flags. Send Shop credentials only to Shop MCP in the buyer client. Direct Commonlands payment, order, customer, inventory, and product writes remain disabled.',
  'Do not pass arbitrary URLs to Commonlands; its upstream endpoints are fixed and allowlisted. Commonlands does not accept client-supplied downstream tokens.',
].join(' ');

const engineeringSelection = {
  sku: { type: 'string', description: 'Full Shopify SKU, for example CLA018-LCP.' },
  fileTypes: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { type: 'string', enum: [...fileTypes] } },
};
const cadPreflight = 'Before requesting a preview or asking for an email, use the workspace that will save the file to GET https://mcp.commonlands.com/cad/download without credentials. Expect HTTP 200 and the HTML page titled "Commonlands CAD download". If the workspace cannot make this request or the check fails, stop before registration and report the access issue.';

const TOOLS: ToolDefinition[] = [
  {
    name: 'list_engineering_files', title: 'Find STEP models and PDF drawings',
    description: 'List approved STEP (.stp) models and mechanical drawing PDFs for a lens, holder or accessory. Use the full SKU from resolve_lens_product. No email or registration required. A short family such as CLA018 can return a choice of SKUs. Check files and unavailable before requesting a download. A Shopify drawing image is a preview only.',
    inputSchema: { type: 'object', required: ['sku'], additionalProperties: false, properties: engineeringSelection },
  },
  {
    name: 'request_engineering_download', title: 'Request STEP models and PDF drawings',
    description: [
      'Use the full SKU and fileTypes from list_engineering_files. Request step, mechanical_drawing, or both with one confirmation.',
      cadPreflight,
      'Preview with sku and fileTypes only. Show the disclosure and ask permission to share the user’s email with Commonlands. After approval, repeat the selection with requestToken, email and confirm: true. The address is unverified.',
      'Within 15 minutes fetch each files[].agentDownload with its supplied Authorization header. Keep private links and tokens secret. Verify each file against bytes and sha256. The browserUrl is for manual download.',
    ].join(' '),
    inputSchema: { type: 'object', required: ['sku', 'fileTypes'], additionalProperties: false, properties: {
      ...engineeringSelection, requestToken: { type: 'string' }, email: { type: 'string', format: 'email' }, confirm: { type: 'boolean' },
    } },
  },
  {
    name: 'request_cad_download', title: 'Request a STEP model',
    description: [
      'Request a STEP file for a full variant SKU listed in resolve_lens_product.cadModels.',
      cadPreflight,
      'Preview with the selected SKU alone. Show the disclosure and ask permission to share the user’s email with Commonlands. After approval, send the same sku, requestToken, email and confirm: true. The address is unverified.',
      'Use agentDownload with its supplied Authorization header or give the user the private browserUrl. Keep credentials private and check the saved file against model.bytes and model.sha256.',
    ].join(' '),
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['sku'],
      properties: { sku: { type: 'string' }, requestToken: { type: 'string' }, email: { type: 'string', format: 'email' }, confirm: { type: 'boolean' } },
    },
  },
  {
    name: 'get_purchase_options', title: 'Check quantity purchase options',
    description: 'Read current Shopify price, currency, online inventory and backorder policy for an exact full SKU and quantity. Base-price arithmetic is not a binding quote; unverified volume terms require an RFQ. Optionally read an existing owner-authorized checkout for shipping/tax estimates. Creates no cart, checkout, order or RFQ.',
    inputSchema: { type: 'object', properties: {
      sku: { type: 'string', description: 'Exact full variant SKU from resolve_lens_product.' },
      quantity: { type: 'integer', minimum: 1, maximum: 10000 },
      variant_id: { type: 'string', description: 'Optional Shopify Variant GID; must match the full SKU.' },
      checkout_id: { type: 'string', description: 'Optional existing checkout to read; its single line must match this variant and quantity.' },
      checkout_access_token: { type: 'string', description: 'Matching owner credential from create_checkout; never a Shop OAuth token.' },
    }, required: ['sku', 'quantity'], additionalProperties: false },
  },
  {
    name: 'resolve_lens_product', title: 'Resolve a lens or accessory',
    description: 'Look up a lens or accessory family such as CIL034 or CLA018. Select the full SKU from products[].variants[] using selectedOptions, or look up a full SKU such as CLA018-LCP directly. Use list_engineering_files for STEP models and PDF drawings. cadModels lists STEP mappings. Only use lens part numbers for sensor-specific optics.',
    inputSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'], additionalProperties: false },
  },
  {
    name: 'assess_lens_requirements',
    title: 'Check a lens against engineering requirements',
    description: 'Start with the sensor dimensions and a shortlisted optical part number. Check FoV ranges, image-circle coverage, nominal mount and axis-specific calculated distortion using the existing live FoV backend. Explicitly report unknown mass/dimensions without source units and missing engineering evidence. No fixture lens substitution, recalculated optics, product qualification or purchase action.',
    inputSchema: {
      type: 'object', required: ['lens_sku', 'requirements'], additionalProperties: false,
      properties: {
        lens_sku: { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$', description: 'Exact optical part number from search/matching, e.g. CIL353; not an inferred Shopify configuration.' },
        sensor: { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$', description: 'Sensor part number. Alternatively provide custom dimensions, not both.' },
        widthPx: CUSTOM_SENSOR_PROPERTIES.widthPx, heightPx: CUSTOM_SENSOR_PROPERTIES.heightPx,
        pixelSizeUm: CUSTOM_SENSOR_PROPERTIES.pixelSizeUm,
        sensorWidthMm: CUSTOM_SENSOR_PROPERTIES.sensorWidthMm, sensorHeightMm: CUSTOM_SENSOR_PROPERTIES.sensorHeightMm,
        requirements: LENS_REQUIREMENTS_SCHEMA,
      },
      oneOf: [{ required: ['sensor'] }, { required: ['widthPx', 'heightPx', 'pixelSizeUm'] }, { required: ['sensorWidthMm', 'sensorHeightMm'] }],
    },
  },
  {
    name: 'calculate_field_of_view',
    title: 'Calculate Commonlands field of view',
    description:
      `Calculate Commonlands lens field of view for a lens/sensor pair and return HFOV, VFOV, DFOV, coverage, distortion status, and an explicit rectilinear comparison. ${INTENT_OPTICS_RULE} Accepts lens_sku/lensSku or focal_length_mm/focalLengthMm, plus sensor/sensorPartNumber/sensor_part_number and working_distance_mm/workingDistanceMm. ${CUSTOM_SENSOR_NOTE} If only focal length is supplied, the response is marked as a rectilinear reference and does not claim Commonlands distortion-corrected lens truth.`,
    inputSchema: CALCULATE_FIELD_OF_VIEW_INPUT_SCHEMA,
    outputSchema: CALCULATE_FIELD_OF_VIEW_OUTPUT_SCHEMA,
  },
  {
    name: 'match_lens_to_sensor',
    title: 'Match Commonlands lenses to a sensor',
    description:
      `Find and rank Commonlands lenses for a sensor, target field of view, working distance, mount, or "lens for" request. ${INTENT_OPTICS_RULE} Use this for AR0234, IMX290, IMX477, sensor part numbers, M12/C-mount matching, and target HFOV/VFOV/DFOV workflows; do not shortlist from focal length alone. ${CUSTOM_SENSOR_NOTE} Use read_shopify_products afterward for live stock, price, availability, Shopify variantId, product URL, and metafields.`,
    inputSchema: {
      type: 'object',
      properties: {
        ...CUSTOM_SENSOR_PROPERTIES,
        sensor: {
          anyOf: [
            { type: 'string', enum: SENSOR_PART_ENUM, description: 'Known catalog sensor part number.' },
            { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$', description: 'Safe sensor identifier accepted for live catalog lookup.' },
          ],
          description: 'Sensor part number, for example AR0234, IMX290, or IMX477. Any sensor in the live catalog is accepted; the enum lists only the fixture fallback set.',
        },
        sensorPartNumber: {
          anyOf: [
            { type: 'string', enum: SENSOR_PART_ENUM },
            { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$' },
          ],
          description: 'Sensor part number. Alias for sensor.',
        },
        sensor_part_number: {
          anyOf: [
            { type: 'string', enum: SENSOR_PART_ENUM },
            { type: 'string', pattern: '^[A-Za-z0-9-]{2,32}$' },
          ],
          description: 'Sensor part number. Snake-case alias for sensorPartNumber.',
        },
        desired_horizontal_fov_deg: { type: 'number', exclusiveMinimum: 0 },
        desiredHorizontalFovDeg: { type: 'number', exclusiveMinimum: 0 },
        working_distance_mm: { type: 'number', exclusiveMinimum: 0 },
        workingDistanceMm: { type: 'number', exclusiveMinimum: 0 },
        mount: { type: 'string', description: 'Optional mount filter, for example M12 or C-mount.' },
        max_results: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
        maxResults: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      anyOf: [
        { required: ['sensor'] },
        { required: ['sensorPartNumber'] },
        { required: ['sensor_part_number'] },
        ...CUSTOM_SENSOR_REQUIRED_ALTERNATIVES,
      ],
      additionalProperties: false,
    },
  },
  {
    name: 'search_lens_catalog',
    title: 'Search Commonlands lens catalog',
    description:
      'Find lens families by part number or terms like "9mm IR corrected M12" or "3mm fisheye". A 3mm search includes 2.5 mm up to but excluding 3.5 mm. Exact matches rank first. Use "3mm EFL" for exact only. Report the actual eflMm and use totalTrackLengthMm for TTL. Pass nextOffset as offset for more results. For sensor or FoV requirements use match_lens_to_sensor, then calculate_field_of_view. If empty, check read_shopify_products with fewer terms. Resolve the family with resolve_lens_product and verify the full SKU in Shopify before quoting stock or price.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Part number, focal length in mm, mount, lens type, product keywords, aperture (F/2.6), or resolution (12MP). A number alone means mm. Combine terms in any order.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Defaults to 25 for focal-length searches and 10 otherwise.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'For the next live catalog page, reuse the query with the previous nextOffset.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_lens_distortion_profile',
    title: 'Get Commonlands lens distortion profile',
    description:
      `Return the Commonlands distortion model/status for one lens SKU, including whether the data is source-display-only or backend-calculated. ${INTENT_OPTICS_RULE} Use this for distortion, rectilinear-vs-wide-angle, MTF/CRA/BFL/optical-profile questions when upstream fields are present. Do not invent polynomial coefficients or claim measured distortion correction when the backend only returns display distortion.`,
    inputSchema: {
      type: 'object',
      properties: {
        lens_sku: { type: 'string', description: 'Commonlands lens SKU, for example CIL250. Snake-case alias for lensSku.' },
        lensSku: { type: 'string', description: 'Commonlands lens SKU, for example CIL250. Camel-case alias for lens_sku.' },
        sku: { type: 'string', description: 'Legacy SKU alias.' },
      },
      anyOf: [{ required: ['lens_sku'] }, { required: ['lensSku'] }, { required: ['sku'] }],
      additionalProperties: false,
    },
  },
  {
    name: 'search_lenses',
    title: 'Search Commonlands lenses',
    description:
      `Search the fixture-backed Commonlands lens catalog snapshot by SKU, title, mount, lens type, M12 lenses, C-mount lenses, or machine-vision application. Use this only for broad discovery; when a sensor or target FoV is involved, call compute_fov_catalog or compute_fov instead of estimating from catalog fields. ${FOV_COMPUTATION_RULE} Use read_shopify_products for live purchasable product truth.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'SKU, title, mount, or lens type search text.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
      },
      additionalProperties: false,
    },
    hiddenFromList: true,
  },
  {
    name: 'get_lens_details',
    title: 'Get lens details',
    description: `Return fixture-backed public product and optical metadata for one Commonlands lens SKU, including mount, focal length, image circle, resolution, and machine-vision lens context. These fields are not enough for sensor-specific FoV; call compute_fov for the lens/sensor pair. ${FOV_COMPUTATION_RULE} Use read_shopify_products for live product, price, availability, variant IDs, and metafields.`,
    inputSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string', description: 'Commonlands short part number, for example CIL250.' },
      },
      required: ['sku'],
      additionalProperties: false,
    },
    hiddenFromList: true,
  },
  {
    name: 'get_sensor_specs',
    title: 'Get sensor specs',
    description: `Return sensor dimensions, pixel pitch, and resolution for lens field of view, M12 lens, and C-mount lens matching inputs. In production this uses the read-only live sensor table when configured, with fixture fallback when unavailable. Use these specs as inputs to calculate_field_of_view or match_lens_to_sensor, not as a reason to hand-calculate FoV. ${FOV_RULE_POINTER}`,
    inputSchema: {
      type: 'object',
      properties: {
        partNumber: { type: 'string', description: 'Sensor part number, for example IMX477.' },
      },
      required: ['partNumber'],
      additionalProperties: false,
    },
  },
  {
    name: 'compute_fov',
    title: 'Compute lens field of view',
    description:
      `Compute lens field of view for a Commonlands lens and sensor pair, including horizontal, vertical, and diagonal FoV when available. This is the required path for sensor-specific FoV. Supports M12 lenses and C-mount lenses. Uses the authenticated live FoV backend when configured; otherwise fixture-backed scaffold data. ${FOV_COMPUTATION_RULE} Verify purchasable facts with read_shopify_products.`,
    inputSchema: {
      type: 'object',
      properties: {
        lensSku: { type: 'string', description: 'Commonlands short part number, for example CIL250.' },
        sensorPartNumber: { type: 'string', description: 'Sensor part number, for example IMX477.' },
        workingDistanceMm: {
          type: 'number',
          exclusiveMinimum: 0,
          description: 'Optional working distance used to estimate scene width and height.',
        },
      },
      required: ['lensSku', 'sensorPartNumber'],
      additionalProperties: false,
    },
    // No outputSchema: this legacy alias returns optics.fov.v1 / optics.fov.live.v1
    // shapes, not the calculate_field_of_view contract.
    hiddenFromList: true,
  },
  {
    name: 'compute_fov_catalog',
    title: 'Compute catalog field of view for a sensor',
    description:
      `Compute lens field of view for the available Commonlands M12 lens and C-mount lens catalog on one sensor. Prefer this first for "find lenses for this sensor/target FoV" requests because each result already carries per-sensor HFOV/VFOV/DFOV and coverage/provenance context when available. Uses the authenticated live FoV backend when configured and returns sanitized FoV/catalog fields only; raw distortion coefficients are never returned. ${FOV_COMPUTATION_RULE}`,
    inputSchema: {
      type: 'object',
      properties: {
        sensorPartNumber: { type: 'string', description: 'Sensor part number, for example IMX477.' },
        workingDistanceMm: {
          type: 'number',
          exclusiveMinimum: 0,
          description: 'Optional working distance used by backends that support scene-size estimates.',
        },
      },
      required: ['sensorPartNumber'],
      additionalProperties: false,
    },
    hiddenFromList: true,
  },
  {
    name: 'match_lenses_to_sensor',
    title: 'Match lenses to a sensor',
    description:
      `Rank fixture catalog M12 lenses and C-mount lenses for one sensor using image-circle coverage, lens field of view target fit, and deterministic optical tradeoffs. Use as a shortlist helper, then call compute_fov or compute_fov_catalog for customer-facing sensor-specific FoV. ${FOV_COMPUTATION_RULE} Not live product truth; verify purchasable facts with read_shopify_products.`,
    inputSchema: {
      type: 'object',
      properties: {
        sensorPartNumber: { type: 'string', description: 'Sensor part number, for example IMX477.' },
        desiredHorizontalFovDeg: { type: 'number', exclusiveMinimum: 0 },
        workingDistanceMm: { type: 'number', exclusiveMinimum: 0 },
        mount: { type: 'string', description: 'Optional mount filter, for example M12 or C-mount.' },
        maxResults: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['sensorPartNumber'],
      additionalProperties: false,
    },
    hiddenFromList: true,
  },
  {
    name: 'compare_lenses',
    title: 'Compare Commonlands lenses',
    description: `Compare selected Commonlands M12 lens and C-mount lens SKUs on the same sensor with the same deterministic scoring model. Use as explanatory context, then call calculate_field_of_view for final sensor-specific FoV values when precision matters. ${FOV_RULE_POINTER} Not live product truth; verify purchasable facts with read_shopify_products.`,
    inputSchema: {
      type: 'object',
      properties: {
        lensSkus: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: { type: 'string' },
        },
        sensorPartNumber: { type: 'string', description: 'Sensor part number, for example IMX477.' },
        workingDistanceMm: { type: 'number', exclusiveMinimum: 0 },
      },
      required: ['lensSkus', 'sensorPartNumber'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_product_page_details',
    title: 'Get product page details',
    description:
      `Return fixture-backed product-page handoff details for one lens, including DynamoDB-sourced optical specs and gated datasheet policy. Product-page/catalog optical fields are not a substitute for sensor-specific FoV; call calculate_field_of_view for the lens/sensor pair. ${FOV_RULE_POINTER} Use read_shopify_products for live product URL, price, availability, variant IDs, and metafields.`,
    inputSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string', description: 'Commonlands short part number, for example CIL250.' },
      },
      required: ['sku'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_catalog_snapshot_status',
    title: 'Get joined catalog snapshot status',
    description:
      'Return fixture-backed joined catalog counts, validation status, source provenance, live connector readiness, and non-authoritative product-truth warning.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_shopify_ucp_readiness',
    title: 'Get Shopify Storefront/UCP readiness',
    description:
      'Report connector-free Shopify Storefront MCP and UCP Catalog compatibility, launch blockers, and Commonlands engineering differentiators.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'get_shopify_readonly_config_status',
    title: 'Get Shopify read-only config status',
    description:
      'Report sanitized Cloudflare Shopify binding presence, approved read scopes, and read-only safety flags without exposing secrets or calling Shopify.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'read_shopify_products',
    title: 'Read Shopify products',
    description:
      'Use this for live purchasable product truth: product and variant IDs, full SKUs, prices, availability, product URLs, and public product-page metafields. Each variant includes websiteStockQuantity (tracked inventory count used by website stock labels), availableQuantity (online sellable stock), inventoryTracked, availableForSale, and continueSellingWhenOutOfStock. Null quantities mean unknown or untracked, not zero. Match the full selected SKU and variantId; never sum different variants. Each call reads current Shopify backend data. Use generatedAt for read freshness. Typed metafield value is authoritative; valuePreview is display-only. Check pageInfo and metafieldsComplete. Counts reserve no inventory and do not guarantee delivery to a customer location; verify checkout warnings. Only active Online Store products are returned. Private inventory IDs and locations remain excluded. Read-only; does not create carts, checkouts, orders, customers, inventory mutations, or Shopify writes. Fixture catalog tools are scaffold data only.',
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'string', description: 'Shopify endCursor from the previous page; keep the same search.' },
        sku: { type: 'string', description: 'Optional variant SKU, for example CIL250.' },
        handle: { type: 'string', description: 'Optional Shopify product handle.' },
        query: { type: 'string', description: 'Optional safe Shopify product/variant search text.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
        includeMetafields: {
          type: 'boolean',
          default: false,
          description:
            'When true, include the allowlisted public product-page metafields (custom.* display specs). Non-public namespaces and keys are never returned.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_cart',
    title: 'Create Shopify cart',
    description:
      'Create a Shopify-owned cart after buyer confirmation of live variants and quantities. Retain cart_access_token for get_cart/update_cart. For an agent-authorized purchase, use the returned agent_checkout route in the buyer\'s separate Shop MCP connection; Shop handles sign-in, approval, and payment. Otherwise use Commonlands create_checkout for a customer payment link. This tool places no order.',
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object', description: 'Optional UCP metadata. ucp-agent.profile is filled from server config when omitted.' },
        cart: {
          type: 'object',
          properties: {
            line_items: {
              type: 'array',
              minItems: 1,
              maxItems: 25,
              items: {
                type: 'object',
                properties: {
                  quantity: { type: 'integer', minimum: 1, maximum: 999 },
                  item: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
                },
                required: ['quantity', 'item'],
                additionalProperties: false,
              },
            },
            context: { type: 'object' },
            signals: { type: 'object' },
          },
          required: ['line_items'],
          additionalProperties: false,
        },
      },
      required: ['cart'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_cart',
    title: 'Get Shopify cart',
    description:
      'Retrieve a Shopify-owned cart with its cart_access_token from create_cart. Retain the full cart id, owner token, and continue_url. The agent_checkout field describes how the buyer\'s separate Shop MCP connection can convert this cart and complete an approved purchase; it does not itself place an order.',
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object' },
        id: { type: 'string', description: 'Shopify Cart gid.' },
        cart_access_token: { type: 'string', description: 'Owner credential returned by create_cart for this cart id.' },
      },
      required: ['id', 'cart_access_token'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_cart',
    title: 'Update Shopify cart',
    description:
      'Update a Shopify-owned cart through the configured Cart/Storefront MCP endpoint. Owner-bound: requires the cart_access_token returned by create_cart, so only the session that created a cart can change it. With UCP endpoints, treat updates as full-state PUT semantics; with the confirmed standard Storefront MCP endpoint, Commonlands maps line_items to Shopify add_items, update_items to quantity changes, and remove_line_ids to explicit removals. Quantity 0 in update_items removes a line.',
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object' },
        id: { type: 'string' },
        cart_access_token: { type: 'string', description: 'Owner credential returned by create_cart for this cart id.' },
        cart: {
          type: 'object',
          properties: {
            line_items: {
              type: 'array',
              minItems: 1,
              maxItems: 25,
              description: 'Variant items to add to the cart.',
              items: {
                type: 'object',
                properties: {
                  quantity: { type: 'integer', minimum: 1, maximum: 999 },
                  item: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
                },
                required: ['quantity', 'item'],
                additionalProperties: false,
              },
            },
            update_items: {
              type: 'array',
              minItems: 1,
              maxItems: 25,
              description: 'Existing Shopify cart line IDs with desired quantities; quantity 0 removes the line.',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string', description: 'Shopify CartLine gid.' },
                  quantity: { type: 'integer', minimum: 0, maximum: 999 },
                },
                required: ['id', 'quantity'],
                additionalProperties: false,
              },
            },
            remove_line_ids: {
              type: 'array',
              minItems: 1,
              maxItems: 25,
              description: 'Existing Shopify CartLine gids to remove explicitly.',
              items: { type: 'string' },
            },
            context: { type: 'object' },
            signals: { type: 'object' },
          },
          additionalProperties: false,
        },
      },
      required: ['id', 'cart', 'cart_access_token'],
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_cart',
    title: 'Cancel Shopify cart',
    description: 'Cancel a Shopify-owned cart using its id and cart_access_token. Requires meta["idempotency-key"] UUID for retry safety. This does not cancel an order or refund payment.',
    inputSchema: {
      type: 'object',
      properties: { meta: { type: 'object' }, id: { type: 'string' }, cart_access_token: { type: 'string', description: 'Owner token returned by create_cart.' } },
      required: ['id', 'meta', 'cart_access_token'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_checkout',
    title: 'Create Shopify Checkout MCP checkout',
    description:
      'Prepare a Shopify checkout after the buyer confirms exact live variants and quantities. Pass checkout.cart_id and its cart_access_token to convert a cart, or checkout.line_items. Retain checkout_access_token from the response. Send the buyer to continue_url for review and payment; this does not place an order.',
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object', description: 'Optional UCP metadata. ucp-agent.profile is filled from server config when omitted.' },
        cart_access_token: { type: 'string', description: 'Required when checkout.cart_id is supplied; use the owner token from create_cart.' },
        checkout: {
          type: 'object',
          properties: {
            cart_id: { type: 'string', description: 'Optional Shopify Cart gid to convert/hand off into checkout.' },
            line_items: {
              type: 'array',
              minItems: 0,
              maxItems: 25,
              items: {
                type: 'object',
                properties: {
                  quantity: { type: 'integer', minimum: 1, maximum: 999 },
                  item: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
                },
                required: ['quantity', 'item'],
                additionalProperties: false,
              },
            },
            context: { type: 'object' },
          },
          additionalProperties: false,
        },
      },
      required: ['checkout'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_checkout',
    title: 'Get Shopify Checkout MCP checkout',
    description: 'Read a Shopify checkout handoff summary using its id and checkout_access_token from create_checkout. Buyer and payment details are withheld. Send the buyer to continue_url to review and pay.',
    inputSchema: {
      type: 'object',
      properties: { meta: { type: 'object' }, id: { type: 'string', description: 'Shopify Checkout gid.' }, checkout_access_token: { type: 'string', description: 'Owner token returned by create_checkout.' } },
      required: ['id', 'checkout_access_token'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_checkout',
    title: 'Update Shopify Checkout MCP checkout',
    description:
      'Replace allowed Shopify-owned checkout line item/context state. Does not accept raw payment credentials, discount/gift card, or order fields; buyer/address verification is completed through Shopify checkout authentication.',
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object' },
        id: { type: 'string' },
        checkout: {
          type: 'object',
          properties: {
            cart_id: { type: 'string' },
            line_items: {
              type: 'array',
              minItems: 1,
              maxItems: 25,
              items: {
                type: 'object',
                properties: {
                  quantity: { type: 'integer', minimum: 1, maximum: 999 },
                  item: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
                },
                required: ['quantity', 'item'],
                additionalProperties: false,
              },
            },
            context: { type: 'object' },
          },
          additionalProperties: false,
        },
      },
      required: ['id', 'checkout'],
      additionalProperties: false,
    },
  },

  {
    name: 'cancel_checkout',
    title: 'Cancel Shopify Checkout MCP checkout',
    description: 'Cancel a Shopify-owned checkout by id. Requires meta["idempotency-key"] UUID for retry safety. Does not refund, void payment, or cancel an order.',
    inputSchema: {
      type: 'object',
      properties: { meta: { type: 'object' }, id: { type: 'string' } },
      required: ['id', 'meta'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_catalog',
    title: 'Search UCP catalog',
    description:
      `Fixture-backed UCP Catalog search alias for Shopify-native product discovery; no live Shopify calls or cart behavior. Use this only for broad discovery; when a sensor or target FoV is involved, call match_lens_to_sensor or calculate_field_of_view instead of estimating from catalog fields. ${FOV_RULE_POINTER}`,
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object', description: 'Optional UCP agent metadata.' },
        catalog: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 },
          },
          additionalProperties: true,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lookup_catalog',
    title: 'Lookup UCP catalog products',
    description:
      `Fixture-backed UCP Catalog lookup alias for product, variant, SKU, handle, or URL identifiers; returns not-found messages instead of writes. Lookup records are not enough for sensor-specific FoV; call calculate_field_of_view for known lens/sensor pairs. ${FOV_RULE_POINTER}`,
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object' },
        catalog: {
          type: 'object',
          properties: {
            ids: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string' } },
          },
          required: ['ids'],
          additionalProperties: true,
        },
      },
      required: ['catalog'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_product',
    title: 'Get UCP catalog product',
    description:
      `Fixture-backed UCP Catalog product detail alias with Commonlands optical metadata and Shopify-native handoff fields. Product optical fields are not a substitute for sensor-specific FoV; call calculate_field_of_view for the lens/sensor pair. ${FOV_RULE_POINTER}`,
    inputSchema: {
      type: 'object',
      properties: {
        meta: { type: 'object' },
        catalog: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
          additionalProperties: true,
        },
      },
      required: ['catalog'],
      additionalProperties: false,
    },
  },
  {
    name: 'prepare_shopify_purchase_handoff',
    title: 'Prepare Shopify purchase handoff',
    description:
      `Build a read-only Shopify-native purchase handoff seam for a selected lens without creating carts, checkout, orders, inventory mutations, or writes. Preserve any computed FoV provenance from calculate_field_of_view/match_lens_to_sensor when carrying optical context into purchase handoff. ${FOV_RULE_POINTER}`,
    inputSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string' },
        quantity: { type: 'integer', minimum: 1, maximum: 999, default: 1 },
        sensorPartNumber: { type: 'string' },
        selectedVariantId: { type: 'string' },
      },
      required: ['sku'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_purchase_route_options',
    title: 'Get purchase route options',
    description:
      `Return safe dual-channel purchase route options for AI agents and robotics engineers across Commonlands MCP and Shopify-native channels without mutating commerce state. This explains commerce routes only; call calculate_field_of_view/match_lens_to_sensor for sensor-specific FoV before recommending a lens. ${FOV_RULE_POINTER}`,
    inputSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string' },
        quantity: { type: 'integer', minimum: 1, maximum: 999, default: 1 },
        sensorPartNumber: { type: 'string' },
        buyerIntent: { type: 'string' },
        agentType: { type: 'string' },
      },
      required: ['sku'],
      additionalProperties: false,
    },
  },
  {
    name: 'recommend_lenses_for_application',
    title: 'Recommend lenses for an application',
    description:
      `Rank Commonlands M12 lenses and C-mount lenses for an application note such as embedded robotics, machine-vision inspection, or a required lens field of view. Use as an application shortlist helper, then call match_lens_to_sensor or calculate_field_of_view for final per-sensor HFOV/VFOV/DFOV. ${FOV_RULE_POINTER}`,
    inputSchema: {
      type: 'object',
      properties: {
        sensorPartNumber: { type: 'string', description: 'Sensor part number, for example IMX477.' },
        application: { type: 'string' },
        desiredHorizontalFovDeg: { type: 'number', exclusiveMinimum: 0 },
        workingDistanceMm: { type: 'number', exclusiveMinimum: 0 },
        mount: { type: 'string' },
        preferLowDistortion: { type: 'boolean', default: false },
        requireInStock: { type: 'boolean', default: false },
        maxResults: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      },
      required: ['sensorPartNumber'],
      additionalProperties: false,
    },
  },
  {
    name: 'submit_rfq',
    title: 'Submit an RFQ or question to Commonlands',
    description:
      'Forward a buyer request-for-quote or engineering question to the Commonlands engineering team. Two-step, buyer-confirmed: the first call returns a preview and sends nothing; show the buyer the preview (including their reply-to email) and, only after they explicitly approve, call again with confirm: true to send. The recipient is fixed to the Commonlands inbox (the agent cannot choose it); this only sends an inquiry and never creates an order, charges a card, or writes Shopify/customer data. Include part numbers, sensor, quantity, and application when known so the team can reply with a quote. Commonlands replies by email.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: "The buyer's question or RFQ details.", maxLength: 4000 },
        email: { type: 'string', description: "The buyer's reply-to email so Commonlands can respond." },
        name: { type: 'string', description: "Optional buyer name." },
        company: { type: 'string', description: 'Optional company name.' },
        kind: { type: 'string', enum: ['rfq', 'question'], description: "Whether this is a quote request or a general question. Defaults to question." },
        partNumbers: {
          description: 'Optional Commonlands SKUs of interest (string or array).',
          anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, maxItems: 25 }],
        },
        sensor: { type: 'string', description: 'Optional sensor part number for context.' },
        quantity: { type: 'integer', minimum: 1, description: 'Optional quantity for the quote.' },
        application: { type: 'string', description: 'Optional application note.' },
        confirm: {
          type: 'boolean',
          default: false,
          description:
            'Explicit buyer approval. Omit or false to get a no-send preview; set true only after the buyer has seen the preview and approved sending.',
        },
      },
      required: ['message', 'email'],
      additionalProperties: false,
    },
  },
];

const RESOURCES = [
  {
    uri: 'commonlands://server/connection',
    name: 'Commonlands MCP public connection metadata',
    description: `Canonical public MCP endpoint: ${PUBLIC_MCP_ENDPOINT}. Use this URL for clients, metadata, and agent-facing descriptions; localhost is local-development only.`,
    mimeType: 'application/json',
  },
  {
    uri: 'commonlands://catalog/lenses',
    name: 'Commonlands M12 and C-mount lens catalog snapshot',
    description: 'Fixture-backed Phase 1 joined catalog of Commonlands M12 lenses, C-mount lenses, focal lengths, mounts, image circles, and product handoff fields.',
    mimeType: 'application/json',
  },
  {
    uri: 'commonlands://catalog/sensors',
    name: 'Commonlands sensor catalog',
    description: 'Sensor catalog for lens field of view inputs: active area, resolution, and pixel pitch. Tool calls prefer the read-only live sensor table when configured, with fixture fallback when unavailable.',
    mimeType: 'application/json',
  },
  {
    uri: 'commonlands://catalog/snapshot-status',
    name: 'Commonlands joined catalog snapshot status',
    description: 'Fixture-backed catalog validation, join counts, source provenance, connector-readiness status, and product-truth boundaries for M12/C-mount lens recommendations.',
    mimeType: 'application/json',
  },
  {
    uri: 'commonlands://compatibility/shopify-ucp',
    name: 'Commonlands Shopify Storefront/UCP readiness',
    description: 'Compatibility report for Shopify Storefront MCP and UCP Catalog launch planning, including read-only product truth and approved Shopify-owned cart boundaries.',
    mimeType: 'application/json',
  },
];

const PROMPTS = [
  {
    name: 'select_lens_for_sensor_fov_working_distance',
    title: 'Select lens for sensor, FoV, and working distance',
    description: 'Guide a model to use Commonlands MCP optics tools for sensor-specific lens selection instead of self-computed FoV math.',
    arguments: [
      { name: 'sensor', description: 'Sensor part number, for example AR0234, IMX290, or IMX477.', required: true },
      { name: 'target_fov', description: 'Target field of view, such as HFOV 60 deg or 120 mm width.', required: true },
      { name: 'working_distance', description: 'Working distance, preferably in mm.', required: true },
      { name: 'mount', description: 'Preferred mount such as M12 or C-mount.', required: false },
      { name: 'constraints', description: 'Application constraints such as low distortion, stock, MTF, CRA, BFL, IP rating, or budget.', required: false },
    ],
  },
] as const;

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...init.headers,
    },
  });
}

function methodNotAllowed(): Response {
  return json({ error: 'method_not_allowed' }, { status: 405, headers: { allow: 'GET, POST' } });
}

function health(env: Env): Response {
  return json({
    ok: true,
    service: SERVER_INFO.name,
    environment: env.ENVIRONMENT ?? 'unknown',
    version: env.VERSION ?? SERVER_INFO.version,
    gitSha: env.GIT_SHA ?? 'unknown',
    telemetry: {
      analyticsEngine: env.MCP_ANALYTICS ? 'configured' : 'disabled',
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcResult(id: unknown, result: unknown): Response {
  return json({ jsonrpc: '2.0', id: id ?? null, result }, { status: 200 });
}

function rpcError(id: unknown, error: JsonRpcError): Response {
  return json({ jsonrpc: '2.0', id: id ?? null, error }, { status: 200 });
}

function methodNameForTelemetry(method: unknown): string {
  return typeof method === 'string' && method.trim() !== '' ? method.trim().slice(0, 80) : UNKNOWN_ANALYTICS_VALUE;
}

function toolNameForTelemetry(method: unknown, params: unknown): string {
  if (method !== 'tools/call' || !isRecord(params) || typeof params.name !== 'string' || params.name.trim() === '') {
    return UNKNOWN_ANALYTICS_VALUE;
  }

  return params.name.trim().slice(0, 80);
}

function clientNameForTelemetry(request: Request): string {
  const explicit = request.headers.get('mcp-client-name') ?? request.headers.get('x-mcp-client') ?? request.headers.get('x-client-name');
  if (explicit && explicit.trim() !== '') return explicit.trim().slice(0, 80);

  const userAgent = request.headers.get('user-agent') ?? '';
  if (userAgent.trim() === '') return UNKNOWN_ANALYTICS_VALUE;
  return userAgent.split(/[\s/]/u).find(Boolean)?.slice(0, 80) ?? UNKNOWN_ANALYTICS_VALUE;
}

function responseStatusForTelemetry(response: Response): string {
  if (response.status >= 500) return 'http_5xx';
  if (response.status >= 400) return 'http_4xx';
  return 'ok';
}

async function jsonRpcOutcomeForTelemetry(response: Response): Promise<{ status: string; content?: unknown }> {
  if (response.status >= 400) return { status: responseStatusForTelemetry(response) };

  try {
    const body = (await response.clone().json()) as unknown;
    if (isRecord(body) && isRecord(body.error)) {
      const code = typeof body.error.code === 'number' ? body.error.code : 'unknown';
      return { status: `jsonrpc_error_${code}` };
    }
    if (isRecord(body) && isRecord(body.result)) {
      const failure = toolFailureStatus(body.result.structuredContent);
      if (failure) return { status: `tool_error_${failure}` };
      if (body.result.isError === true) return { status: 'tool_error' };
      return { status: 'ok', content: body.result.structuredContent };
    }
  } catch {
    return { status: responseStatusForTelemetry(response) };
  }

  return { status: 'ok' };
}

async function writeMcpTelemetry(env: Env, request: Request, payload: JsonRpcRequest | null, response: Response, startedAt: number): Promise<void> {
  if (!env.MCP_ANALYTICS) return;

  try {
    const method = methodNameForTelemetry(payload?.method);
    const tool = toolNameForTelemetry(payload?.method, payload?.params);
    const outcome = await jsonRpcOutcomeForTelemetry(response);
    const args = isRecord(payload?.params) ? payload.params.arguments : undefined;
    const search = searchAnalytics(tool, args, outcome.content);
    env.MCP_ANALYTICS.writeDataPoint({
      blobs: [
        request.method,
        new URL(request.url).pathname,
        method,
        tool,
        outcome.status,
        clientNameForTelemetry(request),
        env.ENVIRONMENT ?? UNKNOWN_ANALYTICS_VALUE,
        env.VERSION ?? SERVER_INFO.version,
        ...(search ? [search.source, search.terms, search.families] : []),
      ],
      doubles: [response.status, Date.now() - startedAt, ...(search ? [search.count, Number(search.count === 0)] : [])],
      indexes: [method],
    });
  } catch {
    // Telemetry must never block public MCP responses or expose request payloads.
  }
}

// Build a generalizable "sensor not found" error. The fixture only carries a small
// set of reference sensors; agents routinely ask for parts outside it (IMX577, etc.).
// Returning the available part numbers in `data` lets callers self-correct instead of
// retrying blindly. Do NOT hardcode one-off sensors here — the list is derived from the
// snapshot so it stays correct as the catalog grows.
function sensorNotFoundError(requested?: string, available: string[] = getKnownSensorPartNumbers()): JsonRpcError {
  const suffix = typeof requested === 'string' && requested.trim() !== '' ? `: ${requested}` : '';
  return {
    code: -32004,
    message: `Sensor not found${suffix}`,
    data: {
      requestedPartNumber: typeof requested === 'string' ? requested : null,
      availableSensorPartNumbers: available,
      hint: 'Use one of availableSensorPartNumbers, or provide explicit sensor dimensions to the FoV tools.',
    },
  };
}

// Resolve a sensor by part number, preferring the live DynamoDB sensor table
// (real pixel size/count) and falling back to the in-code reference fixture when
// the store is unconfigured or the part is absent there. Centralizes the lookup so
// every tool path uses the same source-of-truth ordering.
async function resolveSensor(env: Env, partNumber: string): Promise<SensorCatalogItem | undefined> {
  if (isSensorStoreConfigured(env)) {
    try {
      const live = await getLiveSensorByPartNumber(env, partNumber);
      if (live) return live;
    } catch (error) {
      console.error('[Sensor Store] lookup failed, falling back to fixture:', error);
    }
  }
  return getSensorByPartNumber(partNumber);
}

// Like resolveSensor, but also reports which source answered so tool responses can
// carry provenance (live sensor table vs fixture fallback).
async function resolveSensorWithSource(
  env: Env,
  partNumber: string,
): Promise<{ sensor: SensorCatalogItem; source: 'live' | 'fixture' } | undefined> {
  if (isSensorStoreConfigured(env)) {
    try {
      const live = await getLiveSensorByPartNumber(env, partNumber);
      if (live) return { sensor: live, source: 'live' };
    } catch (error) {
      console.error('[Sensor Store] lookup failed, falling back to fixture:', error);
    }
  }
  const fixture = getSensorByPartNumber(partNumber);
  return fixture ? { sensor: fixture, source: 'fixture' } : undefined;
}

// Build a sensor-not-found error whose availableSensorPartNumbers reflects the live
// table when configured (so agents see the real catalogue), else the fixture set.
async function sensorNotFoundErrorAsync(env: Env, requested?: string): Promise<JsonRpcError> {
  let available = getKnownSensorPartNumbers();
  if (isSensorStoreConfigured(env)) {
    try {
      const live = await listLiveSensors(env);
      if (live.length > 0) available = live.map((sensor) => sensor.partNumber);
    } catch (error) {
      console.error('[Sensor Store] list failed, using fixture list for error hint:', error);
    }
  }
  return sensorNotFoundError(requested, available);
}

function validateRpcRequest(payload: unknown): JsonRpcRequest | JsonRpcError {
  if (!isRecord(payload)) {
    return { code: -32600, message: 'Invalid Request' };
  }

  if (payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return { code: -32600, message: 'Invalid Request' };
  }

  return payload;
}

// A JSON-RPC notification is a request with no id. The MCP client also namespaces
// lifecycle notifications under notifications/* (for example notifications/initialized,
// notifications/cancelled). Either signal means "do not send a response object".
function isJsonRpcNotification(request: JsonRpcRequest): boolean {
  if (typeof request.method === 'string' && request.method.startsWith('notifications/')) {
    return true;
  }
  return request.id === undefined;
}

function acceptedNotification(): Response {
  return new Response(null, {
    status: 202,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function initializeResponse(id: unknown, params: unknown): Response {
  return rpcResult(id, {
    protocolVersion: negotiateProtocolVersion(params),
    capabilities: {
      tools: {},
      resources: {},
      prompts: {},
    },
    serverInfo: SERVER_INFO,
    instructions: SERVER_INSTRUCTIONS,
  });
}

function negotiateProtocolVersion(params: unknown): string {
  if (isRecord(params) && typeof params.protocolVersion === 'string') {
    const requested = params.protocolVersion;
    if (SUPPORTED_PROTOCOL_VERSIONS.includes(requested as typeof SUPPORTED_PROTOCOL_VERSIONS[number])) {
      return requested;
    }
  }

  return PROTOCOL_VERSION;
}

function toolListResponse(id: unknown, env: Env): Response {
  return rpcResult(id, { tools: visibleTools(env) });
}

function visibleTools(env: Env): ToolDefinition[] {
  return TOOLS.filter((tool) => !tool.hiddenFromList && isToolEnabled(tool.name, env) && !(usesLiveProductTruth(env) && LEGACY_PRODUCT_TOOLS.has(tool.name))).map(tool => {
    if (tool.name === 'update_checkout' || tool.name === 'cancel_checkout') {
      const updated = structuredClone(tool);
      const properties = updated.inputSchema.properties as Record<string, unknown>;
      properties.checkout_access_token = { type: 'string', description: 'Owner token returned by create_checkout.' };
      updated.inputSchema.required = [...updated.inputSchema.required as string[], 'checkout_access_token'];
      return withToolAnnotations(updated);
    }
    if (tool.name !== 'update_cart' || !cartEndpointSupportsCancel(env)) return withToolAnnotations(tool);
    const updated = structuredClone(tool);
    updated.description = 'Replace the complete Shopify cart after buyer confirmation. Requires id and cart_access_token. Read the cart first, then send cart.line_items containing every item to retain with item.id (ProductVariant GID), quantity, and optional existing line id. Omitted lines are removed; [] empties the cart. This does not place an order.';
    const properties = updated.inputSchema.properties as Record<string, Record<string, unknown>>;
    properties.cart = {
      type: 'object', required: ['line_items'], additionalProperties: false,
      properties: {
        line_items: { type: 'array', minItems: 0, maxItems: 25, items: {
          type: 'object', required: ['item', 'quantity'], additionalProperties: false,
          properties: { id: { type: 'string' }, quantity: { type: 'integer', minimum: 1, maximum: 999 },
            item: { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string' } } } },
        } }, context: { type: 'object' },
      },
    };
    return withToolAnnotations(updated);
  });
}

function isToolEnabled(name: string, env: Env): boolean {
  if (['request_cad_download', 'list_engineering_files', 'request_engineering_download'].includes(name)) return cadEnabled(env);
  // Self-reported verification booleans are not payment authorization.
  if (name === 'complete_checkout') return false;
  if (name === 'cancel_cart' && !cartEndpointSupportsCancel(env)) return false;
  if (isCartTool(name)) return env.ENABLE_COMMERCE_MUTATION_TOOLS === 'true';
  if (name === 'create_checkout' || name === 'get_checkout') return env.ENABLE_CHECKOUT_MUTATION_TOOLS === 'true';
  if (name === 'update_checkout' || name === 'cancel_checkout') return env.ENABLE_CHECKOUT_MUTATION_TOOLS === 'true' && env.ENABLE_EXTRA_CHECKOUT_MUTATION_TOOLS === 'true';
  return true;
}

// Commerce tools that create or mutate Shopify-owned state. get_cart/get_checkout are
// reads (gated behind the same env flags, but read-only and idempotent) — labeling a
// cart read destructive adds pointless approval friction in directory clients.
const MUTATING_TOOL_NAMES = new Set([
  'request_cad_download',
  'request_engineering_download',
  'create_cart',
  'update_cart',
  'cancel_cart',
  'create_checkout',
  'update_checkout',
  'complete_checkout',
  'cancel_checkout',
  // Non-Shopify side effect: sends an email inquiry. A write, not idempotent
  // (each call sends again), but destroys nothing.
  'submit_rfq',
]);

// Per MCP spec, destructiveHint marks tools that may delete or irreversibly change
// state. Creating a new cart/checkout is a write but destroys nothing; updates,
// completes, and cancels overwrite or terminate existing state.
const DESTRUCTIVE_TOOL_NAMES = new Set([
  'update_cart',
  'cancel_cart',
  'update_checkout',
  'complete_checkout',
  'cancel_checkout',
]);

function withToolAnnotations(tool: ToolDefinition): ToolDefinition {
  const writes = MUTATING_TOOL_NAMES.has(tool.name);
  const listedTool = { ...tool };
  delete listedTool.hiddenFromList;
  return {
    ...listedTool,
    annotations: {
      title: tool.title,
      readOnlyHint: !writes,
      idempotentHint: !writes,
      openWorldHint: false,
      destructiveHint: DESTRUCTIVE_TOOL_NAMES.has(tool.name),
    },
  };
}

function resourceListResponse(id: unknown, env: Env): Response {
  if (usesLiveProductTruth(env)) return rpcResult(id, { resources: RESOURCES });
  const lensResources = CATALOG_SNAPSHOT.lenses.map((lens) => ({
    uri: `commonlands://lenses/${lens.sku}`,
    name: `Commonlands lens ${lens.sku}`,
    description: `Per-lens Commonlands optical/catalog resource for ${lens.sku}: mount, focal length, image circle, distortion status, and product handoff fields.`,
    mimeType: 'application/json',
  }));
  const sensorResources = CATALOG_SNAPSHOT.sensors.map((sensor) => ({
    uri: `commonlands://sensors/${sensor.partNumber}`,
    name: `Commonlands sensor ${sensor.partNumber}`,
    description: `Per-sensor Commonlands resource for ${sensor.partNumber}: active area, resolution, pixel pitch, and FoV input metadata.`,
    mimeType: 'application/json',
  }));

  return rpcResult(id, { resources: [...RESOURCES, ...lensResources, ...sensorResources] });
}

async function resourceReadResponse(id: unknown, params: unknown, env: Env): Promise<Response> {
  if (!isRecord(params) || typeof params.uri !== 'string') {
    return rpcError(id, { code: -32602, message: 'Invalid params: uri is required' });
  }

  if (usesLiveProductTruth(env) && params.uri === 'commonlands://catalog/lenses') {
    const response = await toolCallResponse(id, { name: 'search_lens_catalog', arguments: { limit: 25 } }, env);
    const body = await response.json() as { error?: JsonRpcError; result?: { structuredContent?: unknown } };
    if (body.error) return rpcError(id, body.error);
    return rpcResult(id, { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify({ data: body.result?.structuredContent, limit: 25, scope: 'first_page_optical_discovery', commerceCatalog: 'https://mcp.commonlands.com/catalog' }) }] });
  }
  if (usesLiveProductTruth(env) && params.uri.startsWith('commonlands://lenses/')) {
    const sku = params.uri.slice('commonlands://lenses/'.length);
    const resolved = await resolveLiveProduct(env, sku);
    return rpcResult(id, { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(resolved) }] });
  }

  if (params.uri === 'commonlands://catalog/lenses') {
    return rpcResult(id, {
      contents: [
        {
          uri: params.uri,
          mimeType: 'application/json',
          text: JSON.stringify({
            schemaVersion: CATALOG_SNAPSHOT.schemaVersion,
            generatedAt: CATALOG_SNAPSHOT.generatedAt,
            lenses: CATALOG_SNAPSHOT.lenses.map(lens => omitFixtureCommerce(summarizeLens(lens))),
          }),
        },
      ],
    });
  }

  if (params.uri === 'commonlands://catalog/sensors') {
    return rpcResult(id, {
      contents: [
        {
          uri: params.uri,
          mimeType: 'application/json',
          text: JSON.stringify({
            schemaVersion: CATALOG_SNAPSHOT.schemaVersion,
            generatedAt: CATALOG_SNAPSHOT.generatedAt,
            sensors: CATALOG_SNAPSHOT.sensors,
          }),
        },
      ],
    });
  }

  const sensorMatch = /^commonlands:\/\/sensors\/([A-Za-z0-9-]{2,32})$/u.exec(params.uri);
  if (sensorMatch) {
    const partNumber = normalizeSafeIdentifier(sensorMatch[1] as string);
    const sensor = await resolveSensor(env, partNumber);
    if (!sensor) return rpcError(id, await sensorNotFoundErrorAsync(env, partNumber));
    return rpcResult(id, {
      contents: [
        {
          uri: params.uri,
          mimeType: 'application/json',
          text: JSON.stringify({
            schemaVersion: 'commonlands.sensor_resource.v1',
            sensor,
            source: isSensorStoreConfigured(env) ? 'live-dynamodb-when-present-fixture-fallback' : 'fixture-catalog',
          }),
        },
      ],
    });
  }

  const lensMatch = /^commonlands:\/\/lenses\/([A-Za-z0-9-]{2,32})$/u.exec(params.uri);
  if (lensMatch) {
    const sku = normalizeSafeIdentifier(lensMatch[1] as string);
    const lens = getLensBySku(sku);
    if (!lens) return rpcError(id, { code: -32004, message: `Lens not found: ${sku}` });
    return rpcResult(id, {
      contents: [
        {
          uri: params.uri,
          mimeType: 'application/json',
          text: JSON.stringify({
            schemaVersion: 'commonlands.lens_resource.v1',
            lens: omitFixtureCommerce(summarizeLens(lens)),
            distortionProfile: omitFixtureCommerce(buildLensDistortionProfile(lens)),
            sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
          }),
        },
      ],
    });
  }

  if (params.uri === 'commonlands://catalog/snapshot-status') {
    return rpcResult(id, {
      contents: [
        {
          uri: params.uri,
          mimeType: 'application/json',
          text: JSON.stringify(getCatalogSnapshotStatus()),
        },
      ],
    });
  }

  if (params.uri === 'commonlands://compatibility/shopify-ucp') {
    return rpcResult(id, {
      contents: [
        {
          uri: params.uri,
          mimeType: 'application/json',
          text: JSON.stringify(getShopifyUcpReadiness()),
        },
      ],
    });
  }

  return rpcError(id, { code: -32602, message: `Unknown resource: ${params.uri}` });
}

function promptListResponse(id: unknown): Response {
  return rpcResult(id, { prompts: PROMPTS });
}

function promptGetResponse(id: unknown, params: unknown): Response {
  if (!isRecord(params) || typeof params.name !== 'string') {
    return rpcError(id, { code: -32602, message: 'Invalid params: prompt name is required' });
  }

  if (params.name !== 'select_lens_for_sensor_fov_working_distance') {
    return rpcError(id, { code: -32602, message: `Unknown prompt: ${params.name}` });
  }

  const args = isRecord(params.arguments) ? params.arguments : {};
  const sensor = typeof args.sensor === 'string' ? args.sensor : '<sensor part number>';
  const targetFov = typeof args.target_fov === 'string' ? args.target_fov : '<target HFOV/VFOV/DFOV or scene size>';
  const workingDistance = typeof args.working_distance === 'string' ? args.working_distance : '<working distance>';
  const mount = typeof args.mount === 'string' ? args.mount : '<optional mount>';
  const constraints = typeof args.constraints === 'string' ? args.constraints : '<constraints>';

  return rpcResult(id, {
    description: PROMPTS[0].description,
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            'Select Commonlands lenses using MCP tools, not self-computed optics math.',
            `Sensor: ${sensor}`,
            `Target FoV: ${targetFov}`,
            `Working distance: ${workingDistance}`,
            `Mount: ${mount}`,
            `Constraints: ${constraints}`,
            'Call calculate_field_of_view for any lens/sensor FoV claim, match_lens_to_sensor for shortlist ranking, search_lens_catalog for candidate discovery, get_lens_distortion_profile for distortion status, and read_shopify_products for live purchasable truth. Preserve method, distortion_model/status, coverage_ok, image_circle_mm, sensor_diagonal_mm, rectilinear_comparison, source warnings, and any stock/MTF/CRA/BFL fields returned by Commonlands data. Do not use naive rectilinear fallback or focal-length-only math when Commonlands lens data is available.',
          ].join('\n'),
        },
      },
    ],
  });
}

function canonicalToolName(name: string): string {
  if (name === 'search_lens_catalog') return 'search_lenses';
  if (name === 'match_lens_to_sensor') return 'match_lenses_to_sensor';
  return name;
}

function isKnownToolName(name: string): boolean {
  return TOOLS.some((tool) => tool.name === name);
}

function normalizeAliasedToolArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName !== 'match_lenses_to_sensor') return args;
  return {
    ...args,
    ...(typeof args.sensor === 'string' && args.sensorPartNumber === undefined ? { sensorPartNumber: args.sensor } : {}),
    ...(typeof args.sensor_part_number === 'string' && args.sensorPartNumber === undefined ? { sensorPartNumber: args.sensor_part_number } : {}),
    ...(typeof args.desired_horizontal_fov_deg === 'number' && args.desiredHorizontalFovDeg === undefined ? { desiredHorizontalFovDeg: args.desired_horizontal_fov_deg } : {}),
    ...(typeof args.working_distance_mm === 'number' && args.workingDistanceMm === undefined ? { workingDistanceMm: args.working_distance_mm } : {}),
    ...(typeof args.max_results === 'number' && args.maxResults === undefined ? { maxResults: args.max_results } : {}),
  };
}

interface NormalizedCalculateFovArgs {
  lensSku?: string;
  focalLengthMm?: number;
  workingDistanceMm?: number;
}

// Sensor is resolved separately by resolveSensorInput (catalog part number
// OR custom pixel/mm spec), so it is intentionally not part of this shape.
function normalizeCalculateFovArgs(args: Record<string, unknown>): NormalizedCalculateFovArgs | { error: JsonRpcError } {
  const lensSkuRaw = firstString(args.lens_sku, args.lensSku);
  const focalLengthMm = firstNumber(args.focal_length_mm, args.focalLengthMm);
  const workingDistanceMm = firstNumber(args.working_distance_mm, args.workingDistanceMm);

  if (!lensSkuRaw && focalLengthMm === undefined) {
    return { error: { code: -32602, message: 'Invalid params: lens_sku/lensSku or focal_length_mm/focalLengthMm is required' } };
  }
  if (lensSkuRaw) {
    const lensError = validateSafeIdentifier(lensSkuRaw, 'lens_sku');
    if (lensError) return { error: lensError };
  }
  if (focalLengthMm !== undefined && (!Number.isFinite(focalLengthMm) || focalLengthMm <= 0)) {
    return { error: { code: -32602, message: 'Invalid params: focal_length_mm must be positive when provided' } };
  }
  const distanceError = validateOptionalPositiveNumber(workingDistanceMm, 'working_distance_mm', MAX_WORKING_DISTANCE_MM);
  if (distanceError) return { error: distanceError };

  return {
    ...(lensSkuRaw ? { lensSku: normalizeSafeIdentifier(lensSkuRaw) } : {}),
    ...(focalLengthMm !== undefined ? { focalLengthMm } : {}),
    ...(workingDistanceMm !== undefined ? { workingDistanceMm } : {}),
  };
}

function sensorPartNumberFromArgs(args: Record<string, unknown>): unknown {
  const direct = firstString(args.sensorPartNumber, args.sensor_part_number);
  if (direct) return direct;
  if (typeof args.sensor === 'string') return args.sensor;
  if (isRecord(args.sensor)) return firstString(args.sensor.partNumber, args.sensor.part_number);
  return undefined;
}

/**
 * Custom (ad-hoc) sensor support. Agents often have a user's sensor as pixel
 * dimensions plus pixel pitch (or active-area mm) with no catalog part number.
 * Accept that directly instead of failing "Sensor not found". A custom sensor
 * is built from:
 *   - resolution: widthPx/heightPx (aka horizontal_pixels/vertical_pixels) AND
 *   - pixelSizeUm (aka pixel_pitch_um / pixelPitchUm), OR
 *   - activeAreaMm.width/height (aka sensorWidthMm/sensorHeightMm) directly.
 * Active area is derived as pixels x pitch when only pitch is given. Accepted
 * either at the top level of the args or nested under `sensor`. The result is
 * labelled partNumber CUSTOM-<w>x<h> so downstream provenance stays honest.
 */
const CUSTOM_SENSOR_PREFIX = 'CUSTOM';
const MAX_SENSOR_PX = 100_000;
const MAX_SENSOR_MM = 200;
const MAX_PIXEL_PITCH_UM = 100;

interface CustomSensorSpec {
  widthPx: number | undefined;
  heightPx: number | undefined;
  pixelSizeUm: number | undefined;
  widthMm: number | undefined;
  heightMm: number | undefined;
}

function customSensorSpecFromArgs(args: Record<string, unknown>): CustomSensorSpec {
  const nested = isRecord(args.sensor) ? args.sensor : {};
  const nestedRes = isRecord(nested.resolution) ? nested.resolution : {};
  const nestedArea = isRecord(nested.activeAreaMm) ? nested.activeAreaMm : {};
  const pick = (...values: unknown[]): number | undefined => firstNumber(...values);
  return {
    widthPx: pick(
      args.widthPx, args.width_px, args.horizontalPixels, args.horizontal_pixels, args.sensorWidthPx, args.sensor_width_px,
      nested.widthPx, nested.width_px, nested.horizontalPixels, nested.horizontal_pixels, nestedRes.widthPx, nestedRes.width_px,
    ),
    heightPx: pick(
      args.heightPx, args.height_px, args.verticalPixels, args.vertical_pixels, args.sensorHeightPx, args.sensor_height_px,
      nested.heightPx, nested.height_px, nested.verticalPixels, nested.vertical_pixels, nestedRes.heightPx, nestedRes.height_px,
    ),
    pixelSizeUm: pick(
      args.pixelSizeUm, args.pixel_size_um, args.pixelPitchUm, args.pixel_pitch_um, args.pixelPitch, args.pixel_pitch,
      nested.pixelSizeUm, nested.pixel_size_um, nested.pixelPitchUm, nested.pixel_pitch_um, nested.pixelPitch, nested.pixel_pitch,
    ),
    widthMm: pick(
      args.sensorWidthMm, args.sensor_width_mm, args.activeWidthMm, args.active_width_mm,
      nested.widthMm, nested.width_mm, nested.sensorWidthMm, nested.sensor_width_mm, nestedArea.width, nestedArea.widthMm,
    ),
    heightMm: pick(
      args.sensorHeightMm, args.sensor_height_mm, args.activeHeightMm, args.active_height_mm,
      nested.heightMm, nested.height_mm, nested.sensorHeightMm, nested.sensor_height_mm, nestedArea.height, nestedArea.heightMm,
    ),
  };
}

function hasAnyCustomSensorField(spec: CustomSensorSpec): boolean {
  return Object.values(spec).some((value) => value !== undefined);
}

function buildCustomSensor(spec: CustomSensorSpec): SensorCatalogItem | { error: JsonRpcError } {
  const bad = (message: string): { error: JsonRpcError } => ({ error: { code: -32602, message: `Invalid params: ${message}` } });
  const positive = (value: number | undefined, max: number): boolean => value !== undefined && Number.isFinite(value) && value > 0 && value <= max;

  const hasPixels = spec.widthPx !== undefined || spec.heightPx !== undefined;
  const hasMm = spec.widthMm !== undefined || spec.heightMm !== undefined;

  if (hasPixels && !(positive(spec.widthPx, MAX_SENSOR_PX) && positive(spec.heightPx, MAX_SENSOR_PX))) {
    return bad('custom sensor needs both widthPx and heightPx as positive pixel counts');
  }
  if (hasMm && !(positive(spec.widthMm, MAX_SENSOR_MM) && positive(spec.heightMm, MAX_SENSOR_MM))) {
    return bad('custom sensor needs both sensorWidthMm and sensorHeightMm as positive millimetres');
  }
  if (spec.pixelSizeUm !== undefined && !positive(spec.pixelSizeUm, MAX_PIXEL_PITCH_UM)) {
    return bad('pixelSizeUm must be a positive pixel pitch in microns');
  }

  let widthMm = spec.widthMm;
  let heightMm = spec.heightMm;
  if (!hasMm) {
    if (!hasPixels || spec.pixelSizeUm === undefined) {
      return bad('custom sensor needs widthPx + heightPx + pixelSizeUm, or sensorWidthMm + sensorHeightMm (optionally with pixel counts). Or pass a catalog sensorPartNumber such as IMX477.');
    }
    widthMm = roundNumber((spec.widthPx as number) * spec.pixelSizeUm / 1000, 4);
    heightMm = roundNumber((spec.heightPx as number) * spec.pixelSizeUm / 1000, 4);
  }

  // Derive pixel pitch when given mm + pixels but no pitch; fall back to a
  // nominal 1 um so resolution-dependent fields stay finite (labelled).
  let pixelSizeUm = spec.pixelSizeUm;
  let widthPx = spec.widthPx;
  let heightPx = spec.heightPx;
  if (pixelSizeUm === undefined && hasPixels) {
    pixelSizeUm = roundNumber(((widthMm as number) / (widthPx as number)) * 1000, 4);
  }
  if (!hasPixels) {
    // No pixel counts supplied: synthesise them from mm / pitch so the FoV
    // model has a resolution. Pitch defaults to 1 um if also absent.
    pixelSizeUm = pixelSizeUm ?? 1;
    widthPx = Math.max(1, Math.round(((widthMm as number) * 1000) / pixelSizeUm));
    heightPx = Math.max(1, Math.round(((heightMm as number) * 1000) / pixelSizeUm));
  }

  return {
    partNumber: `${CUSTOM_SENSOR_PREFIX}-${widthPx}x${heightPx}`,
    manufacturer: 'custom',
    name: `Custom sensor ${widthPx}x${heightPx} px, ${widthMm}x${heightMm} mm`,
    resolution: { widthPx: widthPx as number, heightPx: heightPx as number },
    activeAreaMm: { width: widthMm as number, height: heightMm as number },
    pixelSizeUm: pixelSizeUm as number,
  };
}

/**
 * Resolve the sensor for an FoV-style tool call. Order:
 *   1. catalog part number (live table, then fixture) when one was supplied;
 *   2. a custom sensor built from pixel / mm fields when present;
 *   3. if a part number was supplied but not found AND custom fields exist,
 *      use the custom fields (the agent gave us enough to proceed);
 *   4. otherwise report not-found / missing.
 */
async function resolveSensorInput(
  env: Env,
  args: Record<string, unknown>,
): Promise<{ sensor: SensorCatalogItem; partNumber: string; source: 'live' | 'fixture' | 'custom' } | { error: JsonRpcError }> {
  const partRaw = sensorPartNumberFromArgs(args);
  const spec = customSensorSpecFromArgs(args);
  const hasCustom = hasAnyCustomSensorField(spec);

  if (typeof partRaw === 'string' && partRaw.trim() !== '') {
    const partError = validateSafeIdentifier(partRaw, 'sensor');
    if (partError) return { error: partError };
    const partNumber = normalizeSafeIdentifier(partRaw);
    const resolved = await resolveSensorWithSource(env, partNumber);
    if (resolved) return { ...resolved, partNumber };
    if (!hasCustom) return { error: await sensorNotFoundErrorAsync(env, partNumber) };
    // Unknown part number but the agent also gave dimensions: honour them.
  }

  if (hasCustom) {
    const built = buildCustomSensor(spec);
    if ('error' in built) return built;
    return { sensor: built, partNumber: built.partNumber, source: 'custom' };
  }

  return {
    error: {
      code: -32602,
      message:
        'Invalid params: sensor is required. Pass a catalog part number (sensorPartNumber, e.g. IMX477) or describe the sensor directly with widthPx + heightPx + pixelSizeUm (or sensorWidthMm + sensorHeightMm).',
    },
  };
}

function buildLensDistortionProfile(lens: LensCatalogItem): Record<string, unknown> {
  return {
    lens_sku: lens.sku,
    distortion_model: lens.projectionModel,
    distortion_status: lens.fixtureDistortion ? 'source_display_only' : 'unavailable',
    correction_status: 'fixture_catalog_profile_not_measured_backend_correction',
    coefficient_count: lens.coefficientCount,
    image_circle_mm: lens.imageCircleMm,
    max_fov_deg: lens.maxFovDeg,
    source_display: lens.fixtureDistortion?.notes ?? null,
    source: lens.source.optical,
    mtf: 'not_present_in_current_fixture',
    cra: 'not_present_in_current_fixture',
    bfl: 'not_present_in_current_fixture',
    warning: 'Do not invent polynomial coefficients or measured distortion correction from this fixture/source-display profile.',
  };
}

function buildCalculateFieldOfViewResponse(
  detail: Record<string, unknown>,
  sensor: SensorCatalogItem,
  requested: Record<string, unknown>,
): Record<string, unknown> {
  const lens = firstRecordFromArray(detail.lenses);
  const detailFov = isRecord(detail.fov) ? detail.fov : undefined;
  const lensFov = lens && isRecord(lens.fov) ? lens.fov : undefined;
  const detailLens = isRecord(detail.lens) ? detail.lens : undefined;
  const detailImageCircle = isRecord(detail.imageCircle) ? detail.imageCircle : undefined;
  const detailProvenance = isRecord(detail.provenance) ? detail.provenance : undefined;
  const lensProvenance = lens && isRecord(lens.provenance) ? lens.provenance : undefined;
  const lensDistortion = lens && isRecord(lens.distortion) ? lens.distortion : undefined;
  const distortionAtFieldEdge = isRecord(detail.distortionAtFieldEdge)
    ? detail.distortionAtFieldEdge
    : lens && isRecord(lens.distortionAtFieldEdge)
      ? lens.distortionAtFieldEdge
      : undefined;

  const hfovDeg = firstNumber(detailFov?.horizontalDeg, lens?.hfov, lensFov?.horizontalDeg) ?? null;
  const vfovDeg = firstNumber(detailFov?.verticalDeg, lens?.vfov, lensFov?.verticalDeg) ?? null;
  const dfovDeg = firstNumber(detailFov?.diagonalDeg, lens?.dfov, lensFov?.diagonalDeg) ?? null;
  const rawSensorDiagonalMm = Math.hypot(sensor.activeAreaMm.width, sensor.activeAreaMm.height);
  const sensorDiagonalMm = roundNumber(rawSensorDiagonalMm, 3);
  const imageCircleMm = firstNumber(detailImageCircle?.lensImageCircleMm, lens?.imageCircle) ?? null;
  const eflMm = firstNumber(detailLens?.eflMm, lens?.efl);
  const rectilinearDfovDeg = eflMm !== undefined ? roundNumber(rectilinearFovDeg(rawSensorDiagonalMm, eflMm), 3) : null;
  const deltaDeg = dfovDeg !== null && rectilinearDfovDeg !== null ? roundNumber(dfovDeg - rectilinearDfovDeg, 3) : null;
  const distortionStatus = firstString(lensDistortion?.status, distortionAtFieldEdge?.status) ?? 'unavailable';

  return {
    schemaVersion: 'optics.calculate_field_of_view.v1',
    requested,
    hfov_deg: hfovDeg,
    vfov_deg: vfovDeg,
    dfov_deg: dfovDeg,
    method: firstString(detailProvenance?.method, lensProvenance?.method, detail.correctionStatus) ?? 'unknown',
    distortion_model: describeDistortionModel(distortionStatus),
    distortion_status: distortionStatus,
    image_circle_mm: imageCircleMm,
    sensor_diagonal_mm: sensorDiagonalMm,
    coverage_ok: coverageOkFromClass(firstString(detail.coverageClass, lens?.coverageClass)),
    rectilinear_comparison: {
      dfov_deg: rectilinearDfovDeg,
      delta_deg: deltaDeg,
    },
    commonlands_data: {
      source: firstString(detail.source, detailProvenance?.source, lensProvenance?.source) ?? 'unknown',
      correctionStatus: firstString(detail.correctionStatus) ?? 'unknown',
      notes: [
        'Field values are routed through Commonlands MCP optics data, not model-computed catalog interpolation.',
        'rectilinear_comparison is provided as a reference only; do not replace Commonlands method/status with focal-length-only math.',
      ],
    },
    details: detail,
  };
}

function buildFocalLengthReferenceFovResponse(
  focalLengthMm: number,
  sensor: SensorCatalogItem,
  workingDistanceMm: number | undefined,
): Record<string, unknown> {
  const rawSensorDiagonalMm = Math.hypot(sensor.activeAreaMm.width, sensor.activeAreaMm.height);
  const sensorDiagonalMm = roundNumber(rawSensorDiagonalMm, 3);
  const hfovDeg = roundNumber(rectilinearFovDeg(sensor.activeAreaMm.width, focalLengthMm), 3);
  const vfovDeg = roundNumber(rectilinearFovDeg(sensor.activeAreaMm.height, focalLengthMm), 3);
  const dfovDeg = roundNumber(rectilinearFovDeg(rawSensorDiagonalMm, focalLengthMm), 3);
  return {
    schemaVersion: 'optics.calculate_field_of_view.v1',
    requested: {
      focal_length_mm: focalLengthMm,
      sensorPartNumber: sensor.partNumber,
      ...(workingDistanceMm !== undefined ? { workingDistanceMm } : {}),
    },
    hfov_deg: hfovDeg,
    vfov_deg: vfovDeg,
    dfov_deg: dfovDeg,
    method: 'rectilinear_reference_from_user_focal_length_only_no_commonlands_lens_sku',
    distortion_model: 'none_user_focal_length_only_not_commonlands_lens_data',
    distortion_status: 'unavailable',
    image_circle_mm: null,
    sensor_diagonal_mm: sensorDiagonalMm,
    coverage_ok: null,
    rectilinear_comparison: {
      dfov_deg: dfovDeg,
      delta_deg: 0,
    },
    warnings: [
      'This response is an explicit rectilinear reference because no Commonlands lens SKU was supplied. It must not be presented as Commonlands distortion-corrected or catalog-backed lens truth.',
      'For Commonlands lens selection, call match_lens_to_sensor/search_lens_catalog and then calculate_field_of_view with lens_sku.',
    ],
  };
}

function firstRecordFromArray(value: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  return isRecord(value[0]) ? value[0] : undefined;
}

function describeDistortionModel(status: string): string {
  if (status === 'calculated') return 'live_backend_calculated_distortion_fields';
  if (status === 'source_display_only') return 'source_display_only_no_measured_polynomial_correction_claim';
  return 'unavailable_no_measured_distortion_model';
}

function coverageOkFromClass(value: string | undefined): boolean | null {
  if (value === 'full') return true;
  if (value === 'inscribed' || value === 'cropped') return false;
  return null;
}

function rectilinearFovDeg(sensorDimensionMm: number, focalLengthMm: number): number {
  return (2 * Math.atan(sensorDimensionMm / (2 * focalLengthMm))) * (180 / Math.PI);
}

function roundNumber(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

const LEGACY_PRODUCT_TOOLS = new Set(['get_lens_details', 'get_product_page_details', 'search_catalog', 'lookup_catalog', 'get_product', 'prepare_shopify_purchase_handoff', 'get_purchase_route_options']);
function usesLiveProductTruth(env: Env): boolean {
  return env.ENVIRONMENT === 'production' || isFovLiveBackendEnabled(env) || getShopifyReadonlyStatus(env).configured;
}

async function toolCallResponse(id: unknown, params: unknown, env: Env): Promise<Response> {
  if (!isRecord(params) || typeof params.name !== 'string') {
    return rpcError(id, { code: -32602, message: 'Invalid params: tool name is required' });
  }

  const toolName = canonicalToolName(params.name);
  if (toolName === 'read_shopify_metaobjects') {
    // Removed from the public surface (Anthropic directory review, 2026-07):
    // Admin metaobjects can hold non-public store content. Old callers get an
    // actionable message instead of a generic tool-not-found.
    return rpcError(id, {
      code: -32601,
      message:
        'read_shopify_metaobjects was removed from the public surface: Admin metaobjects can contain non-public store data. Use read_shopify_products for public product data and product-page metafields.',
    });
  }
  if (!isKnownToolName(toolName) || !isToolEnabled(toolName, env)) {
    return rpcError(id, { code: -32601, message: `Tool not found: ${params.name}` });
  }
  const args = normalizeAliasedToolArgs(toolName, isRecord(params.arguments) ? params.arguments : {});
  if (toolName === 'list_engineering_files') return toolResult(id, await listEngineeringFiles(env, args));
  if (toolName === 'request_cad_download' || toolName === 'request_engineering_download') {
    const result = toolResult(id, await requestCadDownload(env, args, toolName === 'request_cad_download'));
    result.headers.set('cache-control', 'private, no-store');
    return result;
  }
  if (toolName === 'get_purchase_options') {
    const options = await getPurchaseOptions(env, args);
    if (options.status !== 'ok' || !options.selection || !options.requestedQuantity || args.checkout_id === undefined) return toolResult(id, options);
    if (!isToolEnabled('get_checkout', env)) return toolResult(id, { ...options, fulfillment: { status: 'checkout_read_disabled' } });
    const liveCheckout = await callShopifyCheckoutMcp(env, 'get_checkout', { id: args.checkout_id, checkout_access_token: args.checkout_access_token });
    return toolResult(id, { ...options, fulfillment: liveCheckout.connector.status === 'ok' && isRecord(liveCheckout.checkout) && liveCheckout.checkout.id === args.checkout_id
      ? checkoutEstimate(liveCheckout.checkout, options.selection.variantId, options.requestedQuantity)
      : { status: 'checkout_unavailable', shipping: null, tax: null, total: null, message: 'Use the matching checkout owner credential and retry the existing checkout read.' } });
  }
  if (toolName === 'resolve_lens_product') {
    if (typeof args.sku !== 'string') return rpcError(id, { code: -32602, message: 'sku is required' });
    const result = await resolveLiveProduct(env, args.sku);
    if (!cadEnabled(env) || result.connector.status !== 'ok') return toolResult(id, result);
    const cadModels = result.products.flatMap(product => product.variants.flatMap(variant => cadModelForSku(variant.sku) ?? []));
    return toolResult(id, { ...result, cadModels });
  }
  if (usesLiveProductTruth(env) && LEGACY_PRODUCT_TOOLS.has(toolName)) {
    if (toolName === 'prepare_shopify_purchase_handoff' || toolName === 'get_purchase_route_options') {
      return rpcError(id, { code: -32601, message: 'This fixture handoff is retired. Resolve the exact full SKU using read_shopify_products, then use the authorized cart or RFQ tools.' });
    }
    const catalog = isRecord(args.catalog) ? args.catalog : {};
    if (toolName === 'search_catalog') {
      return toolResult(id, await readShopifyProducts(env, { query: catalog.query ?? args.query, limit: catalog.limit ?? args.limit, includeMetafields: true }));
    }
    if (toolName === 'lookup_catalog' && Array.isArray(catalog.ids)) {
      if (catalog.ids.length < 1 || catalog.ids.length > 10 || !catalog.ids.every(value => typeof value === 'string')) return rpcError(id, { code: -32602, message: 'catalog.ids must contain 1-10 SKUs.' });
      const resolutions = await Promise.all(catalog.ids.map(value => resolveLiveProduct(env, String(value))));
      return toolResult(id, { schemaVersion: 'commonlands.product_resolution_list.v1', resolutions });
    }
    const identifier = firstString(args.sku, catalog.id, args.id);
    if (!identifier) return rpcError(id, { code: -32602, message: 'A lens family or exact full SKU is required.' });
    return toolResult(id, await resolveLiveProduct(env, identifier));
  }
  if (usesLiveProductTruth(env) && !isFovLiveBackendEnabled(env) && new Set([
    'search_lenses', 'get_lens_distortion_profile', 'compute_fov', 'compute_fov_catalog',
    'match_lenses_to_sensor', 'compare_lenses', 'recommend_lenses_for_application',
  ]).has(toolName)) {
    return rpcError(id, { code: -32603, message: 'Live optics backend is not configured; fixture substitution is disabled.' });
  }


  if (toolName === 'search_lenses') {
    const query = typeof args.query === 'string' ? args.query : '';
    const limit = typeof args.limit === 'number' ? args.limit : undefined;
    const offset = args.offset === undefined ? 0 : args.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      return rpcError(id, { code: -32602, message: 'offset must be a non-negative integer' });
    }
    // Sensor part numbers are not searchable lens text; steer agents to the sensor
    // matching tool instead of letting an empty result read as "no lenses fit".
    const sensorLikeQuery = /^(IMX|ISX|AR|OV|MT9)[0-9A-Z-]*$/i.test(query.trim());
    const sensorQueryHint = sensorLikeQuery
      ? { hint: `"${query.trim()}" looks like a sensor part number. Use match_lens_to_sensor for sensor-specific lens finding.` }
      : {};

    if (isFovLiveBackendEnabled(env)) {
      const sensor = await resolveSensor(env, SEARCH_REFERENCE_SENSOR);
      if (sensor) {
        const live = await fetchLiveLensCatalog(env, sensor);
        if (!('error' in live)) {
          const page = searchLiveLenses(live.lenses, query, limit, offset);
          return toolResult(id, {
            schemaVersion: 'catalog.live.v1',
            generatedAt: new Date().toISOString(),
            ...page,
            count: page.results.length,
            source: 'live-lambda-dynamodb-lens-catalog',
            ...(!sensorLikeQuery && page.totalMatches === 0 ? {
              hint: 'No optical catalog match. Check read_shopify_products with a shorter query such as the focal length or part number before concluding a product is unavailable.',
            } : {}),
            ...sensorQueryHint,
          });
        }
        return rpcError(id, live.error);
      }
      return rpcError(id, { code: -32603, message: 'Live catalog reference sensor is unavailable.' });
    }

    if (offset > 0) return rpcError(id, { code: -32602, message: 'Catalog pagination requires the live backend.' });
    const results = searchLenses(query, limit).map(summarizeLens);
    return toolResult(id, {
      schemaVersion: CATALOG_SNAPSHOT.schemaVersion,
      generatedAt: CATALOG_SNAPSHOT.generatedAt,
      results,
      count: results.length,
      source: 'fixture-backed joined catalog snapshot',
      sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      ...sensorQueryHint,
    });
  }

  if (toolName === 'get_lens_distortion_profile') {
    const lensSku = firstString(args.lens_sku, args.lensSku, args.sku);
    const lensSkuError = validateSafeIdentifier(lensSku, 'lens_sku');
    if (lensSkuError) return rpcError(id, lensSkuError);
    const sku = normalizeSafeIdentifier(lensSku as string);

    // Live-first: the fixture carries only a handful of scaffold lenses and at least
    // one fixture SKU has diverged from the real product under the same part number.
    // A visible tool must never serve a different lens's optics for a purchasable SKU.
    if (isFovLiveBackendEnabled(env)) {
      const sensor = await resolveSensor(env, SEARCH_REFERENCE_SENSOR);
      if (sensor) {
        const liveResult = await computeFovWithLiveBackend(env, {
          lensSku: sku,
          sensorPartNumber: sensor.partNumber,
          sensor,
        });
        if ('error' in liveResult) return rpcError(id, liveResult.error);
        if (!('error' in liveResult)) {
          const lenses = Array.isArray(liveResult.structuredContent.lenses)
            ? (liveResult.structuredContent.lenses as SanitizedFovLens[])
            : [];
          const liveLens =
            lenses.find((entry) => typeof entry.partNum === 'string' && entry.partNum.toUpperCase() === sku) ??
            lenses.find((entry) => typeof entry.partNum === 'string' && entry.partNum.toUpperCase().startsWith(sku));
          if (liveLens) {
            return toolResult(id, {
              schemaVersion: 'optics.distortion_profile.v1',
              lensSku: liveLens.partNum,
              profile: {
                lens_sku: liveLens.partNum,
                distortion_model: 'live_backend_lens_record',
                distortion_status: liveLens.distortionAtFieldEdge?.status ?? 'unavailable',
                ...(liveLens.distortionAtFieldEdge ? { distortion_at_field_edge: liveLens.distortionAtFieldEdge } : {}),
                image_circle_mm: liveLens.imageCircle ?? null,
                efl_mm: liveLens.efl ?? null,
                f_number: liveLens.fNumber ?? null,
                mount: liveLens.mount ?? null,
                lens_type: liveLens.lensType ?? null,
                ...lensSpecifications(liveLens),
                source: 'aws-lambda-dynamodb-readonly',
                warning:
                  'Do not invent polynomial coefficients or claim measured distortion correction unless distortion_status is calculated.',
              },
              source: 'live-lambda-dynamodb-lens-catalog',
              warnings: [
                'Live lens record; use read_shopify_products for purchasable price, availability, and variant IDs.',
              ],
            });
          }
        }
      }
      return rpcError(id, { code: -32004, message: 'Live distortion record unavailable; no fixture substituted.' });
    }

    const lens = getLensBySku(sku);
    if (!lens) {
      return rpcError(id, {
        code: -32004,
        message: `Lens not found: ${sku}`,
        data: { hint: 'Verify the SKU with search_lens_catalog, then retry.' },
      });
    }

    return toolResult(id, {
      schemaVersion: 'optics.distortion_profile.v1',
      lensSku: lens.sku,
      profile: buildLensDistortionProfile(lens),
      catalogFields: summarizeLens(lens),
      sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      warnings: [
        'Fixture distortion profile is source-display/catalog scaffold data. Do not claim measured polynomial correction unless a live backend response marks distortion status as calculated.',
        'Fixture optical specs (EFL, mount, image circle) can diverge from the live product under the same SKU; re-derive any customer-facing numbers from calculate_field_of_view or read_shopify_products.',
      ],
    });
  }

  if (toolName === 'get_lens_details') {
    if (typeof args.sku !== 'string') {
      return rpcError(id, { code: -32602, message: 'Invalid params: sku is required' });
    }

    const lens = getLensBySku(args.sku);
    if (!lens) {
      return rpcError(id, { code: -32004, message: `Lens not found: ${args.sku}` });
    }

    return toolResult(id, {
      schemaVersion: CATALOG_SNAPSHOT.schemaVersion,
      generatedAt: CATALOG_SNAPSHOT.generatedAt,
      lens: { ...summarizeLens(lens), source: lens.source },
      sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
    });
  }

  if (toolName === 'get_sensor_specs') {
    const partError = validateSafeIdentifier(args.partNumber, 'partNumber');
    if (partError) return rpcError(id, partError);
    const partNumber = normalizeSafeIdentifier(args.partNumber as string);

    const resolved = await resolveSensorWithSource(env, partNumber);
    if (!resolved) {
      return rpcError(id, await sensorNotFoundErrorAsync(env, partNumber));
    }

    // Label provenance so agents can tell live sensor-table data from the small
    // fixture fallback (a silent credential failure must not look like live truth).
    return toolResult(id, {
      schemaVersion: resolved.source === 'live' ? 'catalog.sensors.live.v1' : CATALOG_SNAPSHOT.schemaVersion,
      generatedAt: resolved.source === 'live' ? new Date().toISOString() : CATALOG_SNAPSHOT.generatedAt,
      sensor: resolved.sensor,
      source: resolved.source === 'live' ? 'live-dynamodb-sensor-table' : 'fixture-backed sensor snapshot',
    });
  }

  if (toolName === 'assess_lens_requirements') {
    const bad = (message: string) => rpcError(id, { code: -32602, message: `Invalid params: ${message}` });
    const allowed = ['lens_sku', 'sensor', 'widthPx', 'heightPx', 'pixelSizeUm', 'sensorWidthMm', 'sensorHeightMm', 'requirements'];
    if (Object.keys(args).some(key => !allowed.includes(key))) return bad('unsupported assessment input');
    const lensError = validateSafeIdentifier(args.lens_sku, 'lens_sku');
    if (lensError) return rpcError(id, lensError);
    const requirementError = validateLensRequirements(args.requirements);
    if (requirementError) return bad(requirementError);
    const pixelKeys = ['widthPx', 'heightPx', 'pixelSizeUm'];
    const mmKeys = ['sensorWidthMm', 'sensorHeightMm'];
    const hasPixels = pixelKeys.some(key => Object.hasOwn(args, key));
    const hasMm = mmKeys.some(key => Object.hasOwn(args, key));
    const hasPart = Object.hasOwn(args, 'sensor');
    if (Number(hasPixels) + Number(hasMm) + Number(hasPart) !== 1) return bad('provide one sensor part number, pixel dimensions with pitch, or active dimensions in mm');
    if (hasPart) {
      const sensorError = validateSafeIdentifier(args.sensor, 'sensor');
      if (sensorError) return rpcError(id, sensorError);
    } else {
      for (const key of hasPixels ? pixelKeys : mmKeys) {
        const value = args[key];
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return bad('custom sensor dimensions must be positive numbers');
        if ((key === 'widthPx' || key === 'heightPx') && !Number.isInteger(value)) return bad('pixel counts must be integers');
      }
    }
    if (!isFovLiveBackendEnabled(env)) return rpcError(id, { code: -32603, message: 'Requirements assessment needs the live optics backend; fixture substitution is disabled.' });
    const resolved = await resolveSensorInput(env, args);
    if ('error' in resolved) return rpcError(id, resolved.error);
    const lensSku = normalizeSafeIdentifier(args.lens_sku as string);
    const live = await computeFovWithLiveBackend(env, { lensSku, sensorPartNumber: resolved.partNumber, sensor: resolved.sensor });
    if ('error' in live) return rpcError(id, live.error);
    const detail = live.structuredContent;
    const matches = Array.isArray(detail.lenses) ? detail.lenses.filter((lens): lens is Record<string, unknown> =>
      isRecord(lens) && typeof lens.partNum === 'string' && lens.partNum.trim().toUpperCase() === lensSku) : [];
    // A mismatched, duplicate or partial response cannot qualify the requested part.
    const errors = Array.isArray(detail.errors) ? detail.errors : [];
    if (matches.length !== 1 || detail.truncated === true || errors.length > 0) {
      return rpcError(id, { code: -32603, message: 'Live optics did not return one unambiguous, complete result for the requested lens; assessment unavailable.' });
    }
    const lens = matches[0]!;
    const optics = buildCalculateFieldOfViewResponse({ ...detail, lenses: [lens] }, resolved.sensor, { lensSku, sensorPartNumber: resolved.partNumber });
    return toolResult(id, assessLensRequirements({ lensSku, lens, optics, requirements: args.requirements as unknown as LensRequirements,
      sensor: { partNumber: resolved.partNumber, activeAreaMm: resolved.sensor.activeAreaMm, source: resolved.source },
    }));
  }

  if (toolName === 'calculate_field_of_view') {
    const normalized = normalizeCalculateFovArgs(args);
    if ('error' in normalized) return rpcError(id, normalized.error);

    // Catalog part number OR custom pixel/mm sensor spec.
    const resolvedSensor = await resolveSensorInput(env, args);
    if ('error' in resolvedSensor) return rpcError(id, resolvedSensor.error);
    const { sensor, partNumber: sensorPartNumber } = resolvedSensor;

    if (normalized.lensSku) {
      if (isFovLiveBackendEnabled(env)) {
        const liveResult = await computeFovWithLiveBackend(env, {
          lensSku: normalized.lensSku,
          sensorPartNumber: sensorPartNumber,
          sensor,
          ...(normalized.workingDistanceMm !== undefined ? { workingDistanceMm: normalized.workingDistanceMm } : {}),
        });
        if ('error' in liveResult) return rpcError(id, liveResult.error);
        return toolResult(id, buildCalculateFieldOfViewResponse(liveResult.structuredContent, sensor, {
          lensSku: normalized.lensSku,
          sensorPartNumber: sensorPartNumber,
          ...(normalized.workingDistanceMm !== undefined ? { workingDistanceMm: normalized.workingDistanceMm } : {}),
        }));
      }

      if (usesLiveProductTruth(env)) return rpcError(id, { code: -32603, message: 'Live optics backend is not configured; fixture substitution is disabled.' });
      const lens = getLensBySku(normalized.lensSku);
      if (!lens) {
        return rpcError(id, { code: -32004, message: `Lens not found: ${normalized.lensSku}` });
      }
      const fixture = buildFixtureSingleFovResponse(lens, sensor, normalized.workingDistanceMm);
      return toolResult(id, buildCalculateFieldOfViewResponse(fixture, sensor, {
        lensSku: normalized.lensSku,
        sensorPartNumber: sensorPartNumber,
        ...(normalized.workingDistanceMm !== undefined ? { workingDistanceMm: normalized.workingDistanceMm } : {}),
      }));
    }

    const focalLengthResponse = buildFocalLengthReferenceFovResponse(
      normalized.focalLengthMm as number,
      sensor,
      normalized.workingDistanceMm,
    );
    return toolResult(id, focalLengthResponse);
  }

  if (toolName === 'compute_fov') {
    const lensSkuError = validateSafeIdentifier(args.lensSku, 'lensSku');
    if (lensSkuError) return rpcError(id, lensSkuError);
    const sensorError = validateSafeIdentifier(args.sensorPartNumber, 'sensorPartNumber');
    if (sensorError) return rpcError(id, sensorError);
    const distanceError = validateOptionalPositiveNumber(args.workingDistanceMm, 'workingDistanceMm', MAX_WORKING_DISTANCE_MM);
    if (distanceError) return rpcError(id, distanceError);

    const lensSku = normalizeSafeIdentifier(args.lensSku as string);
    const sensorPartNumber = normalizeSafeIdentifier(args.sensorPartNumber as string);
    const sensor = await resolveSensor(env, sensorPartNumber);
    if (!sensor) {
      return rpcError(id, await sensorNotFoundErrorAsync(env, sensorPartNumber));
    }

    const workingDistanceMm = typeof args.workingDistanceMm === 'number' ? args.workingDistanceMm : undefined;

    if (isFovLiveBackendEnabled(env)) {
      const liveInput: LiveFovInput = {
        lensSku,
        sensorPartNumber,
        sensor,
        ...(workingDistanceMm !== undefined ? { workingDistanceMm } : {}),
      };
      const liveResult = await computeFovWithLiveBackend(env, liveInput);
      if ('error' in liveResult) return rpcError(id, liveResult.error);
      return toolResult(id, liveResult.structuredContent);
    }

    const lens = getLensBySku(lensSku);
    if (!lens) {
      return rpcError(id, { code: -32004, message: 'Lens not found' });
    }

    return toolResult(id, buildFixtureSingleFovResponse(lens, sensor, workingDistanceMm));
  }

  if (toolName === 'compute_fov_catalog') {
    const sensorError = validateSafeIdentifier(args.sensorPartNumber, 'sensorPartNumber');
    if (sensorError) return rpcError(id, sensorError);
    const distanceError = validateOptionalPositiveNumber(args.workingDistanceMm, 'workingDistanceMm', MAX_WORKING_DISTANCE_MM);
    if (distanceError) return rpcError(id, distanceError);

    const sensorPartNumber = normalizeSafeIdentifier(args.sensorPartNumber as string);
    const sensor = await resolveSensor(env, sensorPartNumber);
    if (!sensor) {
      return rpcError(id, await sensorNotFoundErrorAsync(env, sensorPartNumber));
    }

    const workingDistanceMm = typeof args.workingDistanceMm === 'number' ? args.workingDistanceMm : undefined;

    if (isFovLiveBackendEnabled(env)) {
      const liveInput: LiveFovInput = {
        sensorPartNumber,
        sensor,
        ...(workingDistanceMm !== undefined ? { workingDistanceMm } : {}),
      };
      const liveResult = await computeFovWithLiveBackend(env, liveInput);
      if ('error' in liveResult) return rpcError(id, liveResult.error);
      return toolResult(id, liveResult.structuredContent);
    }

    return toolResult(id, {
      schemaVersion: 'optics.fov.catalog.fixture.v1',
      correctionStatus: 'fixture_parity_scaffold',
      source: 'fixture-catalog',
      requested: {
        sensorPartNumber,
        ...(workingDistanceMm !== undefined ? { workingDistanceMm } : {}),
      },
      sensor: {
        partNumber: sensor.partNumber,
        hsize: sensor.activeAreaMm.width,
        vsize: sensor.activeAreaMm.height,
        dsize: Math.hypot(sensor.activeAreaMm.width, sensor.activeAreaMm.height),
        pixpitch: sensor.pixelSizeUm,
        resolution: sensor.resolution,
      },
      count: CATALOG_SNAPSHOT.lenses.length,
      lenses: CATALOG_SNAPSHOT.lenses.map((lens) => sanitizeFixtureCatalogFovLens(computeFov(lens, sensor, workingDistanceMm), lens)),
      errors: [],
      provenance: {
        method: 'fixture_parity_scaffold',
        rev: 'fixture-polynomial-fov-0.1.0',
        source: 'fixture-catalog',
      },
      sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      assumptions: [
        'Fixture catalog-wide FoV is scaffold data. Use live backend results and read_shopify_products before final customer-facing recommendations.',
      ],
    });
  }

  if (toolName === 'match_lenses_to_sensor') {
    // Resolve the sensor first so a custom pixel/mm spec works as well as a
    // catalog part number; then feed the resolved part number to the existing
    // validators/builders (which expect a string sensorPartNumber).
    const resolvedSensor = await resolveSensorInput(env, args);
    if ('error' in resolvedSensor) return rpcError(id, resolvedSensor.error);
    const { sensor, partNumber: resolvedPartNumber, source: sensorSource } = resolvedSensor;
    const matchArgs = { ...args, sensorPartNumber: resolvedPartNumber };

    const validation = validateRecommendationArgs(matchArgs);
    if (validation) return rpcError(id, validation);

    const input = buildRecommendationInput(matchArgs);
    try {
      if (isFovLiveBackendEnabled(env)) {
        const live = await fetchLiveLensCatalog(env, sensor, input.workingDistanceMm);
        if ('error' in live) return rpcError(id, live.error);
        const recommendations = matchLensesToSensorLive(live.lenses, input);
        return recommendationToolResult(id, input.sensorPartNumber, recommendations, 'live');
      }
      if (sensorSource === 'custom') {
        // The fixture matcher looks sensors up by catalog part number, so it
        // cannot rank against an ad-hoc sensor. Only reachable when the live
        // backend is disabled.
        return rpcError(id, {
          code: -32004,
          message: 'Custom sensor dimensions require the live FoV backend, which is not enabled on this server. Pass a catalog sensorPartNumber instead.',
        });
      }
      const recommendations = matchLensesToSensor(input);
      return recommendationToolResult(id, input.sensorPartNumber, recommendations);
    } catch (error) {
      return recommendationError(id, error);
    }
  }

  if (toolName === 'compare_lenses') {
    if (!Array.isArray(args.lensSkus) || args.lensSkus.length < 1 || args.lensSkus.length > 10 || args.lensSkus.some((sku) => typeof sku !== 'string' || sku.trim() === '')) {
      return rpcError(id, { code: -32602, message: 'Invalid params: lensSkus must include 1-10 SKUs' });
    }
    if (typeof args.sensorPartNumber !== 'string') {
      return rpcError(id, { code: -32602, message: 'Invalid params: sensorPartNumber is required' });
    }
    const distanceError = validateOptionalPositiveNumber(args.workingDistanceMm, 'workingDistanceMm');
    if (distanceError) return rpcError(id, distanceError);

    const input = {
      lensSkus: args.lensSkus as string[],
      sensorPartNumber: args.sensorPartNumber,
      ...(typeof args.workingDistanceMm === 'number' ? { workingDistanceMm: args.workingDistanceMm } : {}),
    };
    try {
      if (isFovLiveBackendEnabled(env)) {
        const sensor = await resolveSensor(env, input.sensorPartNumber);
        if (!sensor) return rpcError(id, await sensorNotFoundErrorAsync(env, input.sensorPartNumber));
        const live = await fetchLiveLensCatalog(env, sensor, input.workingDistanceMm);
        if ('error' in live) return rpcError(id, live.error);
        const recommendations = compareLensesLive(live.lenses, input);
        return recommendationToolResult(id, input.sensorPartNumber, recommendations, 'live');
      }
      const recommendations = compareLenses(input);
      return recommendationToolResult(id, input.sensorPartNumber, recommendations);
    } catch (error) {
      return recommendationError(id, error);
    }
  }

  if (toolName === 'get_product_page_details') {
    if (typeof args.sku !== 'string') {
      return rpcError(id, { code: -32602, message: 'Invalid params: sku is required' });
    }

    const lens = getLensBySku(args.sku);
    if (!lens) {
      return rpcError(id, { code: -32004, message: `Lens not found: ${args.sku}` });
    }

    return toolResult(id, {
      ...buildProductPageDetails(lens),
      sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
    });
  }

  if (toolName === 'get_catalog_snapshot_status') {
    return toolResult(id, getCatalogSnapshotStatus());
  }

  if (toolName === 'get_shopify_ucp_readiness') {
    return toolResult(id, getShopifyUcpReadiness());
  }

  if (toolName === 'get_shopify_readonly_config_status') {
    return toolResult(id, getShopifyReadonlyStatus(env));
  }

  if (toolName === 'read_shopify_products') {
    return toolResult(id, await readShopifyProducts(env, args));
  }

  if (toolName === 'submit_rfq') {
    return toolResult(id, await submitRfq(env, args));
  }


  if (isCartTool(toolName)) {
    const result = await callCartWithOwnerBinding(env, toolName, args);
    return toolResult(id, cartEndpointSupportsCancel(env) && env.CART_TOKEN_SECRET
      ? withShopPurchaseRoute(result) : result);
  }

  if (isCheckoutTool(toolName)) {
    return toolResult(id, await callShopifyCheckoutMcp(env, toolName, args));
  }

  if (toolName === 'search_catalog') {
    try {
      return toolResult(id, {
        ...searchCatalog(args),
        sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      });
    } catch (error) {
      return ucpCatalogError(id, error);
    }
  }

  if (toolName === 'lookup_catalog') {
    try {
      return toolResult(id, {
        ...lookupCatalog(args),
        sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      });
    } catch (error) {
      return ucpCatalogError(id, error);
    }
  }

  if (toolName === 'get_product') {
    try {
      return toolResult(id, {
        ...getProduct(args),
        sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      });
    } catch (error) {
      return ucpCatalogError(id, error);
    }
  }

  if (toolName === 'prepare_shopify_purchase_handoff') {
    try {
      return toolResult(id, {
        ...prepareShopifyPurchaseHandoff(args),
        sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      });
    } catch (error) {
      return purchaseHandoffError(id, error);
    }
  }

  if (toolName === 'get_purchase_route_options') {
    try {
      return toolResult(id, {
        ...getPurchaseRouteOptions(args),
        sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
      });
    } catch (error) {
      return purchaseHandoffError(id, error);
    }
  }

  if (toolName === 'recommend_lenses_for_application') {
    const validation = validateRecommendationArgs(args);
    if (validation) return rpcError(id, validation);
    if (args.application !== undefined && typeof args.application !== 'string') {
      return rpcError(id, { code: -32602, message: 'Invalid params: application must be a string when provided' });
    }
    if (args.preferLowDistortion !== undefined && typeof args.preferLowDistortion !== 'boolean') {
      return rpcError(id, { code: -32602, message: 'Invalid params: preferLowDistortion must be boolean when provided' });
    }
    if (args.requireInStock !== undefined && typeof args.requireInStock !== 'boolean') {
      return rpcError(id, { code: -32602, message: 'Invalid params: requireInStock must be boolean when provided' });
    }

    const input = {
      ...buildRecommendationInput(args),
      ...(typeof args.application === 'string' ? { application: args.application } : {}),
      ...(typeof args.preferLowDistortion === 'boolean' ? { preferLowDistortion: args.preferLowDistortion } : {}),
      ...(typeof args.requireInStock === 'boolean' ? { requireInStock: args.requireInStock } : {}),
    };
    try {
      if (isFovLiveBackendEnabled(env)) {
        const sensor = await resolveSensor(env, input.sensorPartNumber);
        if (!sensor) return rpcError(id, await sensorNotFoundErrorAsync(env, input.sensorPartNumber));
        const live = await fetchLiveLensCatalog(env, sensor, input.workingDistanceMm);
        if ('error' in live) return rpcError(id, live.error);
        const recommendations = recommendLensesForApplicationLive(live.lenses, input);
        return recommendationToolResult(id, input.sensorPartNumber, recommendations, 'live');
      }
      const recommendations = recommendLensesForApplication(input);
      return recommendationToolResult(id, input.sensorPartNumber, recommendations);
    } catch (error) {
      return recommendationError(id, error);
    }
  }

  return rpcError(id, { code: -32601, message: `Tool not found: ${params.name}` });
}

/**
 * Owner binding for carts on the unauthenticated endpoint (Anthropic
 * directory review): create_cart mints a stateless HMAC cart_access_token
 * over the returned Shopify cart id; get_cart/update_cart/cancel_cart verify
 * it before any upstream call. Holding a cart id alone is not enough to read
 * or rewrite a cart. Fails closed when CART_TOKEN_SECRET is unset.
 */
async function callCartWithOwnerBinding(
  env: Env,
  operation: CartOperation,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const secret = env.CART_TOKEN_SECRET;

  if (operation === 'create_cart') {
    const result = (await callShopifyCartUcp(env, operation, args)) as unknown as Record<string, unknown>;
    const cart = result.cart;
    const cartId = isRecord(cart) && typeof cart.id === 'string' ? cart.id : undefined;
    if (secret && cartId) {
      return {
        ...result,
        cart_access_token: await mintCartToken(secret, cartId),
        ownerBinding: {
          model: 'hmac_token_issued_at_create',
          instructions: 'Retain cart_access_token with the cart id; get_cart and update_cart require both.',
        },
      };
    }
    if (!secret) {
      return {
        ...result,
        ownerBinding: {
          model: 'not_configured',
          instructions: 'CART_TOKEN_SECRET is unset, so get_cart/update_cart are disabled. Use the returned continue_url for review and edits in the storefront.',
        },
      };
    }
    return result;
  }

  // Reads/mutations of an existing cart require the owner credential.
  if (!secret) {
    return {
      schemaVersion: 'commonlands.cart_owner_binding.v1',
      operation,
      connector: { status: 'not_configured', source: 'not_connected', messages: ['Cart owner binding is not configured on this server (CART_TOKEN_SECRET unset), so reading or updating existing carts is disabled. Create a new cart and use its continue_url, or edit the cart in the storefront.'] },
      cart: null,
    };
  }

  const cartId = typeof args.id === 'string' ? args.id : '';
  const valid = cartId ? await verifyCartToken(secret, cartId, args.cart_access_token) : false;
  if (!valid) {
    return {
      schemaVersion: 'commonlands.cart_owner_binding.v1',
      operation,
      connector: {
        status: 'invalid_request',
        source: 'not_connected',
        messages: ['Missing or invalid cart_access_token for this cart id. Carts are owner-bound: pass the cart_access_token returned by create_cart. A cart id alone cannot read or modify a cart.'],
      },
      cart: null,
    };
  }

  const upstreamArgs = { ...args };
  delete upstreamArgs.cart_access_token;
  return (await callShopifyCartUcp(env, operation, upstreamArgs)) as unknown as Record<string, unknown>;
}

function isCartTool(name: unknown): name is CartOperation {
  return name === 'create_cart' || name === 'get_cart' || name === 'update_cart' || name === 'cancel_cart';
}

function cartEndpointSupportsCancel(env: Env): boolean {
  if (env.ENABLE_COMMERCE_MUTATION_TOOLS !== 'true') return false;
  try {
    return new URL(env.SHOPIFY_CART_MCP_ENDPOINT ?? '').pathname === '/api/ucp/mcp';
  } catch {
    return false;
  }
}

function isCheckoutTool(name: unknown): name is CheckoutOperation {
  return name === 'create_checkout' || name === 'get_checkout' || name === 'update_checkout' || name === 'complete_checkout' || name === 'cancel_checkout';
}

function toolResult(id: unknown, structuredContent: unknown): Response {
  if (isRecord(structuredContent) && structuredContent.sourceWarning === FIXTURE_NOT_PRODUCT_TRUTH_WARNING) {
    structuredContent = {
      ...omitFixtureCommerce(structuredContent) as Record<string, unknown>,
      commerceLookup: { tool: 'read_shopify_products', reason: 'Fixture prices, availability and product URLs are withheld; resolve live Shopify product truth.' },
    };
  }
  return rpcResult(id, {
    ...(toolFailureStatus(structuredContent) ? { isError: true } : {}),
    structuredContent,
    content: [
      {
        type: 'text',
        text: JSON.stringify(structuredContent),
      },
    ],
  });
}

// Apply at the public boundary, including nested UCP variants and purchase routes.
// Never replace a stale fixture price with another hard-coded price.
function omitFixtureCommerce(value: unknown): unknown {
  if (typeof value === 'string' && CATALOG_SNAPSHOT.lenses.some(lens => lens.productUrl === value)) return undefined;
  if (Array.isArray(value)) return value.map(omitFixtureCommerce);
  if (!isRecord(value)) return value;
  const withheld = new Set(['price', 'priceUsd', 'price_range', 'productUrl', 'url', 'availability']);
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !withheld.has(key))
    .map(([key, item]) => [key, omitFixtureCommerce(item)]));
}

function toolFailureStatus(content: unknown): string | undefined {
  if (!isRecord(content)) return undefined;
  const status = isRecord(content.connector) ? content.connector.status : content.status;
  // Only fixed outcome labels enter telemetry; never copy messages or payloads.
  return typeof status === 'string' && ['not_configured', 'invalid_request', 'shopify_error', 'delivery_failed', 'unavailable', 'not_found', 'incomplete', 'variant_mismatch'].includes(status)
    ? status : undefined;
}


function isFovLiveBackendEnabled(env: Env): boolean {
  return env.FOV_LIVE_BACKEND_ENABLED === 'true';
}

// When true, catalog-mode compute_fov_catalog omits partNums and lets the FoV
// backend scan its full DynamoDB lens table (requires ALLOW_LENS_SCAN on the
// Lambda). When false, the Worker sends the in-code fixture SKUs as a fallback so
// the request still resolves. Keeps Worker and Lambda lens-scan config in lockstep.
function fovBackendScansFullCatalog(env: Env): boolean {
  return env.FOV_BACKEND_SCANS_FULL_CATALOG === 'true';
}

interface LiveFovInput {
  lensSku?: string;
  sensorPartNumber: string;
  workingDistanceMm?: number;
  // Already-resolved sensor (live DynamoDB table or fixture). When provided, the
  // live backend uses these real dimensions instead of re-looking-up the fixture,
  // so DB-sourced pixel size/count flow into the FoV computation.
  sensor?: SensorCatalogItem;
}

interface LiveFovResponse {
  sensor?: unknown;
  count?: unknown;
  lenses?: unknown;
  errors?: unknown;
}

interface SanitizedFovLens extends LensSpecifications {
  partNum?: string;
  hfov?: number;
  vfov?: number;
  dfov?: number;
  fov?: {
    horizontalDeg?: number;
    verticalDeg?: number;
    diagonalDeg?: number;
  };
  efl?: number;
  imageCircle?: number;
  lensType?: string;
  mount?: string;
  resolution?: string;
  fNumber?: number;
  ingress?: string;
  url?: string;
  distortion?: {
    display?: string;
    horizontal?: number;
    vertical?: number;
    diagonal?: number;
    status: 'source_display_only' | 'calculated';
  };
  distortionAtFieldEdge?: DistortionAtFieldEdge;
  pixpitch?: number;
  coverageClass?: CoverageClass;
  coverage?: CoverageMetadata;
  provenance?: {
    method: string;
    rev: string;
    source: string;
  };
}

type CoverageClass = 'full' | 'inscribed' | 'cropped' | 'unknown';

interface CoverageMetadata {
  class: CoverageClass;
  pixelCounts: {
    sensorPixels: number;
    coveredPixels?: number;
    croppedPixels?: number;
    widthPx?: number;
    heightPx?: number;
    coveredWidthPx?: number;
    coveredHeightPx?: number;
  };
}

interface DistortionAtFieldEdge {
  display?: string;
  valuePercent?: number;
  axis?: 'diagonal' | 'horizontal' | 'vertical' | 'max_axis';
  status: 'source_display_only' | 'calculated' | 'unavailable';
}

// Module-level TTL cache for the live lens catalog, mirroring sensor-store.ts.
// Catalog-mode backend calls trigger a Lambda invocation plus a DynamoDB lens-table
// scan; on a public unauthenticated endpoint, every search/match/compare/recommend
// call would otherwise pay (and bill) a fresh scan. Successful catalogs are cached
// per sensor + working distance for a short TTL with in-flight request dedupe.
// Errors are never cached so transient backend failures recover immediately.
const LENS_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
const LENS_CATALOG_CACHE_MAX_ENTRIES = 24;

interface LensCatalogCacheEntry {
  lenses: LiveLensInput[];
  fetchedAtMs: number;
}

const lensCatalogCache = new Map<string, LensCatalogCacheEntry>();
const lensCatalogInFlight = new Map<string, Promise<{ lenses: LiveLensInput[] } | { error: JsonRpcError }>>();

function lensCatalogCacheKey(sensor: SensorCatalogItem, workingDistanceMm?: number): string {
  return `${sensor.partNumber.trim().toLowerCase()}|${workingDistanceMm ?? ''}`;
}

/** Test-only: clear the in-memory lens catalog cache between cases. */
export function __resetLensCatalogCacheForTests(): void {
  lensCatalogCache.clear();
  lensCatalogInFlight.clear();
}

// Fetch the full live lens catalog (FoV backend, catalog mode) and normalize each
// entry into the LiveLensInput shape the ranking tools consume. This is the product
// truth source that replaces the scrambled fixture for ranking/comparison.
async function fetchLiveLensCatalog(
  env: Env,
  sensor: SensorCatalogItem,
  workingDistanceMm?: number,
): Promise<{ lenses: LiveLensInput[] } | { error: JsonRpcError }> {
  const key = lensCatalogCacheKey(sensor, workingDistanceMm);
  const cached = lensCatalogCache.get(key);
  if (cached && Date.now() - cached.fetchedAtMs < LENS_CATALOG_CACHE_TTL_MS) {
    return { lenses: cached.lenses };
  }
  const inFlight = lensCatalogInFlight.get(key);
  if (inFlight) return inFlight;

  const load = (async (): Promise<{ lenses: LiveLensInput[] } | { error: JsonRpcError }> => {
    const result = await computeFovWithLiveBackend(env, {
      sensorPartNumber: sensor.partNumber,
      sensor,
      ...(workingDistanceMm !== undefined ? { workingDistanceMm } : {}),
    });
    if ('error' in result) return { error: result.error };

    const rawLenses = Array.isArray(result.structuredContent.lenses)
      ? (result.structuredContent.lenses as SanitizedFovLens[])
      : [];

    const lenses: LiveLensInput[] = [];
    for (const raw of rawLenses) {
      const mapped = toLiveLensInput(raw, sensor);
      if (mapped) lenses.push(mapped);
    }

    if (lensCatalogCache.size >= LENS_CATALOG_CACHE_MAX_ENTRIES) {
      const oldestKey = lensCatalogCache.keys().next().value;
      if (oldestKey !== undefined) lensCatalogCache.delete(oldestKey);
    }
    lensCatalogCache.set(key, { lenses, fetchedAtMs: Date.now() });
    return { lenses };
  })().finally(() => {
    lensCatalogInFlight.delete(key);
  });

  lensCatalogInFlight.set(key, load);
  return load;
}

function toLiveLensInput(raw: SanitizedFovLens, sensor: SensorCatalogItem): LiveLensInput | null {
  if (!raw.partNum || !raw.fov || typeof raw.fov.horizontalDeg !== 'number') return null;

  const horizontalDeg = raw.fov.horizontalDeg;
  const verticalDeg = raw.fov.verticalDeg ?? 0;
  const diagonalDeg = raw.fov.diagonalDeg ?? 0;
  const imageCircleMm = typeof raw.imageCircle === 'number' ? raw.imageCircle : 0;

  // Derive clipping from the sensor's diagonal vs the lens image circle, since the
  // sanitized backend payload does not carry coverage. This matches the fixture path's
  // clipping semantics so live and fixture scoring stay consistent.
  const sensorDiagonalMm = Math.hypot(sensor.activeAreaMm.width, sensor.activeAreaMm.height);
  const clipped = imageCircleMm > 0 && sensorDiagonalMm > imageCircleMm;
  const widthPx = sensor.resolution.widthPx;
  const heightPx = sensor.resolution.heightPx;

  // Used sensor area: the full active area when the image circle covers it, otherwise
  // the sensor rectangle scaled to inscribe the lens image circle. Computed, not
  // fabricated — agents read these fields as real geometry.
  const usedScale = clipped && sensorDiagonalMm > 0 ? imageCircleMm / sensorDiagonalMm : 1;
  const usedWidthMm = Number((sensor.activeAreaMm.width * usedScale).toFixed(3));
  const usedHeightMm = Number((sensor.activeAreaMm.height * usedScale).toFixed(3));
  const usedDiagonalMm = Number(Math.hypot(usedWidthMm, usedHeightMm).toFixed(3));

  return {
    sku: raw.partNum,
    mount: raw.mount ?? 'unknown',
    lensType: raw.lensType ?? 'lens',
    eflMm: typeof raw.efl === 'number' ? raw.efl : 0,
    fNumber: typeof raw.fNumber === 'number' ? raw.fNumber : 0,
    imageCircleMm,
    // The backend does not return a separate max-FoV ceiling; the diagonal FoV is a
    // reasonable proxy for the wide/fisheye penalty used in scoring.
    maxFovDeg: diagonalDeg,
    productUrl: raw.url ?? '',
    resolution: raw.resolution ?? 'unknown',
    ...lensSpecifications(raw),
    fov: {
      horizontalDeg,
      verticalDeg,
      diagonalDeg,
    },
    imageCircle: {
      clipped,
      usedWidthMm,
      usedHeightMm,
      usedDiagonalMm,
      lensImageCircleMm: imageCircleMm,
    },
    angularResolution: {
      horizontalPxPerDeg: horizontalDeg > 0 ? Math.round((widthPx / horizontalDeg) * 10) / 10 : 0,
      verticalPxPerDeg: verticalDeg > 0 ? Math.round((heightPx / verticalDeg) * 10) / 10 : 0,
    },
    warnings: [],
  };
}

async function computeFovWithLiveBackend(
  env: Env,
  input: LiveFovInput,
): Promise<{ structuredContent: Record<string, unknown> } | { error: JsonRpcError }> {
  const endpoint = parseFovBackendEndpoint(env.FOV_LAMBDA_ENDPOINT);
  if ('error' in endpoint) return { error: endpoint.error };
  if (!env.FOV_API_KEY || env.FOV_API_KEY.trim() === '') {
    return { error: { code: -32603, message: 'Live FoV backend is missing authentication configuration' } };
  }

  const sensor = input.sensor ?? getSensorByPartNumber(input.sensorPartNumber);
  if (!sensor) {
    return { error: { code: -32004, message: 'Sensor not found' } };
  }

  const requestBody = {
    sensor: {
      partNumber: sensor.partNumber,
      hsize: sensor.activeAreaMm.width,
      vsize: sensor.activeAreaMm.height,
      dsize: Math.hypot(sensor.activeAreaMm.width, sensor.activeAreaMm.height),
      pixpitch: sensor.pixelSizeUm,
      resolution: sensor.resolution,
    },
    // Single mode targets one SKU. Catalog mode prefers the backend's full lens table
    // (the Lambda scans its DynamoDB lens catalog when no partNums are sent and
    // ALLOW_LENS_SCAN is enabled), so FoV covers the whole live catalog rather than the
    // small in-code fixture. When the backend scan is not enabled, fall back to sending
    // the fixture SKUs so the request still resolves instead of 400 missing_lenses.
    ...(input.lensSku
      ? { partNums: [input.lensSku] }
      : fovBackendScansFullCatalog(env)
        ? {}
        : { partNums: CATALOG_SNAPSHOT.lenses.map((lens) => lens.sku).slice(0, FOV_CATALOG_MAX_RESULTS) }),
    ...(input.workingDistanceMm !== undefined ? { workingDistanceMm: input.workingDistanceMm } : {}),
  };

  const startedAt = Date.now();
  const requestId = crypto.randomUUID();
  let response: Response;
  try {
    response = await fetchReadWithRetry(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json',
        'x-api-key': env.FOV_API_KEY,
      },
      body: JSON.stringify(requestBody),
    }, FOV_BACKEND_TIMEOUT_MS, FOV_BACKEND_MAX_RESPONSE_BYTES);
  } catch (error) {
    return { error: { code: -32603, message: 'Live FoV backend request failed', data: { category: readFailureCategory(error), requestId, elapsedMs: Date.now() - startedAt } } };
  }

  if (!response.ok) {
    const isAuth = response.status === 401 || response.status === 403;
    // Upstream 400 in single-lens mode means the backend could not resolve the
    // requested lens; surface it as an actionable not-found (matching the
    // sensor-not-found pattern) instead of an opaque internal error.
    if (!isAuth && response.status === 400 && input.lensSku) {
      return {
        error: {
          code: -32004,
          message: `Lens not found by live FoV backend: ${input.lensSku}`,
          data: {
            upstreamStatus: response.status,
            stage: 'live_fov_backend_response',
            requestedLensSku: input.lensSku,
            hint: 'Verify the SKU with search_lens_catalog, then retry with the exact part number.',
          },
        },
      };
    }
    return {
      error: {
        code: isAuth ? -32001 : -32603,
        message: isAuth
          ? 'Live FoV backend rejected request: authentication failed'
          : `Live FoV backend rejected request (upstream HTTP ${response.status})`,
        data: {
          upstreamStatus: response.status,
          stage: 'live_fov_backend_response',
          category: isAuth ? 'authentication' : 'upstream_http', requestId, elapsedMs: Date.now() - startedAt,
        },
      },
    };
  }

  const parsed = await readJsonWithLimit<LiveFovResponse>(response, 'Live FoV backend', {
    maxBytes: FOV_BACKEND_MAX_RESPONSE_BYTES,
  });
  if ('error' in parsed) {
    return { error: { code: -32603, message: 'Live FoV backend returned invalid response' } };
  }

  const resultLimit = input.lensSku ? FOV_SINGLE_MAX_RESULTS : FOV_CATALOG_MAX_RESULTS;
  const sanitizedLenses = addFovLensMetadata(
    sanitizeFovLenses(parsed.data.lenses, resultLimit),
    sensor,
    {
      method: 'lambda_dynamodb_fov_backend',
      rev: 'lambda-dynamodb-fov-0.1.0',
      source: 'aws-lambda-dynamodb-readonly',
    },
  );
  const backendLensCount = sanitizeCount(parsed.data.count, parsed.data.lenses);

  return {
    structuredContent: {
      schemaVersion: 'optics.fov.live.v1',
      modelVersion: 'lambda-dynamodb-fov-0.1.0',
      correctionStatus: 'live_lambda_dynamodb',
      source: 'aws-lambda-dynamodb-readonly',
      requested: {
        ...(input.lensSku ? { lensSku: input.lensSku } : {}),
        sensorPartNumber: input.sensorPartNumber,
        ...(input.workingDistanceMm !== undefined ? { workingDistanceMm: input.workingDistanceMm } : {}),
      },
      sensor: sanitizeFovSensor(parsed.data.sensor, sensor),
      count: sanitizedLenses.length,
      backendCount: backendLensCount,
      resultLimit,
      truncated: backendLensCount > sanitizedLenses.length,
      lenses: sanitizedLenses,
      errors: sanitizeFovErrors(parsed.data.errors),
      provenance: {
        method: 'lambda_dynamodb_fov_backend',
        rev: 'lambda-dynamodb-fov-0.1.0',
        source: 'aws-lambda-dynamodb-readonly',
      },
      assumptions: [
        'FoV values are computed by the authenticated Commonlands AWS Lambda backend using read-only DynamoDB lens records.',
        'The MCP Worker stores backend authentication server-side; agents and users do not receive the Lambda API key.',
      ],
    },
  };
}

function sanitizeCount(count: unknown, lenses: unknown): number {
  if (typeof count === 'number' && Number.isFinite(count) && count >= 0) return Math.trunc(count);
  return Array.isArray(lenses) ? lenses.length : 0;
}

function sanitizeFovLenses(value: unknown, limit = FOV_SINGLE_MAX_RESULTS): SanitizedFovLens[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).map(sanitizeFovLens).filter((lens): lens is SanitizedFovLens => lens !== null);
}

function sanitizeFovLens(value: unknown): SanitizedFovLens | null {
  if (!value || typeof value !== 'object') return null;
  const lens = value as Record<string, unknown>;
  const partNum = firstString(lens.partNum, lens.PartNum, lens.sku, lens.SKU, lens.id);
  const hfov = firstNumber(lens.hfov, lens.horizontalFovDeg);
  const vfov = firstNumber(lens.vfov, lens.verticalFovDeg);
  const dfov = firstNumber(lens.dfov, lens.diagonalFovDeg);
  const sanitized: SanitizedFovLens = {
    ...(partNum ? { partNum } : {}),
    ...lensSpecifications(lens),
    ...numberField('hfov', hfov),
    ...numberField('vfov', vfov),
    ...numberField('dfov', dfov),
    ...fovField(hfov, vfov, dfov),
    ...numberField('efl', firstNumber(lens.efl, lens.eflMm, lens.focalLengthMm)),
    ...numberField('imageCircle', firstNumber(lens.image_circle, lens.imageCircle, lens.imageCircleMm)),
    ...stringField('lensType', firstString(lens.lens_type, lens.lensType)),
    ...stringField('mount', firstString(lens.mount)),
    ...stringField('resolution', firstString(lens.resolution)),
    ...numberField('fNumber', firstNumber(lens.f_num, lens.fNumber)),
    ...stringField('ingress', firstString(lens.ingress)),
    ...stringField('url', firstString(lens.url, lens.webpage, lens.productUrl)),
    ...numberField('pixpitch', firstNumber(lens.pixpitch, lens.pixelSizeUm)),
  };
  const distortion = sanitizeDistortion(lens);
  if (distortion) {
    sanitized.distortion = distortion;
    sanitized.distortionAtFieldEdge = summarizeDistortionAtFieldEdge(distortion);
  }
  return sanitized;
}

function sanitizeDistortion(lens: Record<string, unknown>): SanitizedFovLens['distortion'] | undefined {
  const horizontal = firstNumber(lens.horizontalDistortion, lens.hdistortion, lens.distortion_horizontal);
  const vertical = firstNumber(lens.verticalDistortion, lens.vdistortion, lens.distortion_vertical);
  const diagonal = firstNumber(lens.diagonalDistortion, lens.ddistortion, lens.distortion_diagonal);
  const display = firstString(lens.distortion, lens.distortionDisplay);
  if (horizontal !== undefined || vertical !== undefined || diagonal !== undefined) {
    return {
      ...(display ? { display } : {}),
      ...(horizontal !== undefined ? { horizontal } : {}),
      ...(vertical !== undefined ? { vertical } : {}),
      ...(diagonal !== undefined ? { diagonal } : {}),
      status: 'calculated',
    };
  }
  if (!display) return undefined;
  return { display, status: 'source_display_only' };
}

function fovField(
  horizontalDeg: number | undefined,
  verticalDeg: number | undefined,
  diagonalDeg: number | undefined,
): Pick<SanitizedFovLens, 'fov'> {
  if (horizontalDeg === undefined && verticalDeg === undefined && diagonalDeg === undefined) return {};
  return {
    fov: {
      ...(horizontalDeg !== undefined ? { horizontalDeg } : {}),
      ...(verticalDeg !== undefined ? { verticalDeg } : {}),
      ...(diagonalDeg !== undefined ? { diagonalDeg } : {}),
    },
  };
}

function summarizeDistortionAtFieldEdge(
  distortion: NonNullable<SanitizedFovLens['distortion']>,
): DistortionAtFieldEdge {
  if (distortion.diagonal !== undefined) {
    return {
      ...(distortion.display ? { display: distortion.display } : {}),
      valuePercent: distortion.diagonal,
      axis: 'diagonal',
      status: distortion.status,
    };
  }

  const axes = [
    ['horizontal', distortion.horizontal] as const,
    ['vertical', distortion.vertical] as const,
  ].filter((entry): entry is readonly ['horizontal' | 'vertical', number] => entry[1] !== undefined);
  if (axes.length > 0) {
    const [axis, value] = axes.reduce((max, entry) => Math.abs(entry[1]) > Math.abs(max[1]) ? entry : max);
    return {
      ...(distortion.display ? { display: distortion.display } : {}),
      valuePercent: value,
      axis: axes.length === 1 ? axis : 'max_axis',
      status: distortion.status,
    };
  }

  return {
    ...(distortion.display ? { display: distortion.display } : {}),
    status: distortion.status,
  };
}

function unavailableDistortionAtFieldEdge(): DistortionAtFieldEdge {
  return { status: 'unavailable' };
}

function sanitizeFovSensor(value: unknown, fallback: NonNullable<ReturnType<typeof getSensorByPartNumber>>): Record<string, unknown> {
  if (!value || typeof value !== 'object') {
    return {
      partNumber: fallback.partNumber,
      hsize: fallback.activeAreaMm.width,
      vsize: fallback.activeAreaMm.height,
      dsize: Math.hypot(fallback.activeAreaMm.width, fallback.activeAreaMm.height),
      pixpitch: fallback.pixelSizeUm,
      resolution: fallback.resolution,
    };
  }
  const sensor = value as Record<string, unknown>;
  return {
    partNumber: firstString(sensor.partNumber, sensor.PartNumber) ?? fallback.partNumber,
    ...numberField('hsize', firstNumber(sensor.hsize, sensor.hsizeMm)),
    ...numberField('vsize', firstNumber(sensor.vsize, sensor.vsizeMm)),
    ...numberField('dsize', firstNumber(sensor.dsize, sensor.dsizeMm)),
    ...numberField('pixpitch', firstNumber(sensor.pixpitch, sensor.pixelSizeUm)),
    ...stringField('resolution', firstString(sensor.resolution)),
  };
}

function buildCoverageMetadata(
  sensor: NonNullable<ReturnType<typeof getSensorByPartNumber>>,
  imageCircleMm: number | undefined,
): CoverageMetadata {
  const widthPx = sensor.resolution.widthPx;
  const heightPx = sensor.resolution.heightPx;
  const sensorPixels = widthPx * heightPx;

  if (imageCircleMm === undefined) {
    return {
      class: 'unknown',
      pixelCounts: { sensorPixels },
    };
  }

  const sensorDiagonalMm = Math.hypot(sensor.activeAreaMm.width, sensor.activeAreaMm.height);
  if (imageCircleMm >= sensorDiagonalMm) {
    return {
      class: 'full',
      pixelCounts: {
        sensorPixels,
        coveredPixels: sensorPixels,
        croppedPixels: 0,
        widthPx,
        heightPx,
        coveredWidthPx: widthPx,
        coveredHeightPx: heightPx,
      },
    };
  }

  const scale = Math.max(0, Math.min(1, imageCircleMm / sensorDiagonalMm));
  const coveredWidthPx = Math.floor(widthPx * scale);
  const coveredHeightPx = Math.floor(heightPx * scale);
  const coveredPixels = coveredWidthPx * coveredHeightPx;

  return {
    class: 'inscribed',
    pixelCounts: {
      sensorPixels,
      coveredPixels,
      croppedPixels: sensorPixels - coveredPixels,
      widthPx,
      heightPx,
      coveredWidthPx,
      coveredHeightPx,
    },
  };
}

function coverageFields(coverage: CoverageMetadata): Pick<SanitizedFovLens, 'coverageClass' | 'coverage'> {
  return {
    coverageClass: coverage.class,
    coverage,
  };
}

function sanitizeFovErrors(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 25).map((entry) => {
    if (!entry || typeof entry !== 'object') return { message: 'backend_error' };
    const error = entry as Record<string, unknown>;
    const partNum = firstString(error.partNum, error.PartNum, error.sku, error.id);
    return {
      ...(partNum && SAFE_IDENTIFIER_PATTERN.test(partNum.toUpperCase()) ? { partNum: partNum.toUpperCase() } : {}),
      message: 'backend_error',
    };
  });
}

function sanitizeFixtureCatalogFovLens(fovResult: unknown, lens: LensCatalogItem): SanitizedFovLens {
  const result = fovResult as {
    fov?: { horizontalDeg?: number; verticalDeg?: number; diagonalDeg?: number };
    lens?: { eflMm?: number; imageCircleMm?: number; fNumber?: number };
    imageCircle?: { clipped?: boolean };
    sensor?: NonNullable<ReturnType<typeof getSensorByPartNumber>>;
  };
  const distortion = { display: lens.fixtureDistortion?.notes ?? 'fixture distortion scaffold', status: 'source_display_only' } as const;
  const imageCircleMm = result.lens?.imageCircleMm ?? lens.imageCircleMm;
  const sanitized: SanitizedFovLens = {
    partNum: lens.sku,
    efl: result.lens?.eflMm ?? lens.eflMm,
    imageCircle: imageCircleMm,
    lensType: lens.lensType,
    mount: lens.mount,
    resolution: lens.resolution,
    fNumber: result.lens?.fNumber ?? lens.fNumber,
    url: lens.productUrl,
    distortion,
    distortionAtFieldEdge: summarizeDistortionAtFieldEdge(distortion),
    provenance: {
      method: 'fixture_parity_scaffold',
      rev: 'fixture-polynomial-fov-0.1.0',
      source: 'fixture-catalog',
    },
  };
  if (result.fov?.horizontalDeg !== undefined) sanitized.hfov = result.fov.horizontalDeg;
  if (result.fov?.verticalDeg !== undefined) sanitized.vfov = result.fov.verticalDeg;
  if (result.fov?.diagonalDeg !== undefined) sanitized.dfov = result.fov.diagonalDeg;
  Object.assign(sanitized, fovField(result.fov?.horizontalDeg, result.fov?.verticalDeg, result.fov?.diagonalDeg));
  if (result.sensor) {
    Object.assign(sanitized, coverageFields(buildCoverageMetadata(result.sensor, imageCircleMm)));
  }
  return sanitized;
}

function buildFixtureSingleFovResponse(
  lens: LensCatalogItem,
  sensor: NonNullable<ReturnType<typeof getSensorByPartNumber>>,
  workingDistanceMm: number | undefined,
): Record<string, unknown> {
  const result = computeFov(lens, sensor, workingDistanceMm);
  const coverage = buildCoverageMetadata(sensor, result.imageCircle.lensImageCircleMm);
  const distortion = lens.fixtureDistortion
    ? { display: lens.fixtureDistortion.notes, status: 'source_display_only' } as const
    : undefined;

  return {
    ...result,
    ...coverageFields(coverage),
    distortionAtFieldEdge: distortion ? summarizeDistortionAtFieldEdge(distortion) : unavailableDistortionAtFieldEdge(),
    provenance: {
      method: 'fixture_parity_scaffold',
      rev: result.modelVersion,
      source: 'fixture-catalog',
    },
    sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
  };
}

function addFovLensMetadata(
  lenses: SanitizedFovLens[],
  sensor: NonNullable<ReturnType<typeof getSensorByPartNumber>>,
  provenance: SanitizedFovLens['provenance'],
): SanitizedFovLens[] {
  return lenses.map((lens) => {
    const coverage = buildCoverageMetadata(sensor, lens.imageCircle);
    return {
      ...lens,
      ...coverageFields(coverage),
      distortionAtFieldEdge: lens.distortion ? summarizeDistortionAtFieldEdge(lens.distortion) : unavailableDistortionAtFieldEdge(),
      ...(provenance ? { provenance } : {}),
    };
  });
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  }
  return undefined;
}

function stringField<Key extends string>(key: Key, value: string | undefined): { [K in Key]?: string } {
  return value === undefined ? {} : { [key]: value } as { [K in Key]?: string };
}

function numberField<Key extends string>(key: Key, value: number | undefined): { [K in Key]?: number } {
  return value === undefined ? {} : { [key]: value } as { [K in Key]?: number };
}

function parseFovBackendEndpoint(value: string | undefined): { url: string } | { error: JsonRpcError } {
  if (!value || value.trim() === '') {
    return { error: { code: -32603, message: 'Live FoV backend endpoint is not configured' } };
  }

  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') {
      return { error: { code: -32603, message: 'Live FoV backend endpoint must use HTTPS' } };
    }
    if (url.hostname !== 'ia97wrz7ag.execute-api.us-west-2.amazonaws.com' || url.pathname !== '/default/fov') {
      return { error: { code: -32603, message: 'Live FoV backend endpoint is not allowlisted' } };
    }
    return { url: url.toString() };
  } catch {
    return { error: { code: -32603, message: 'Live FoV backend endpoint is invalid' } };
  }
}


function validateSafeIdentifier(value: unknown, fieldName: string): JsonRpcError | null {
  if (typeof value !== 'string') return { code: -32602, message: `Invalid params: ${fieldName} is required` };
  if (!SAFE_IDENTIFIER_PATTERN.test(value.trim().toUpperCase())) {
    return { code: -32602, message: `Invalid params: ${fieldName} must match /^[A-Z0-9-]{2,32}$/` };
  }
  return null;
}

function normalizeSafeIdentifier(value: string): string {
  return value.trim().toUpperCase();
}

function buildRecommendationInput(args: Record<string, unknown>): {
  sensorPartNumber: string;
  desiredHorizontalFovDeg?: number;
  workingDistanceMm?: number;
  mount?: string;
  maxResults?: number;
} {
  if (typeof args.sensorPartNumber !== 'string') {
    throw new Error('Invalid params: sensorPartNumber is required');
  }
  return {
    sensorPartNumber: args.sensorPartNumber,
    ...(typeof args.desiredHorizontalFovDeg === 'number' ? { desiredHorizontalFovDeg: args.desiredHorizontalFovDeg } : {}),
    ...(typeof args.workingDistanceMm === 'number' ? { workingDistanceMm: args.workingDistanceMm } : {}),
    ...(typeof args.mount === 'string' ? { mount: args.mount } : {}),
    ...(typeof args.maxResults === 'number' ? { maxResults: args.maxResults } : {}),
  };
}

function recommendationToolResult(
  id: unknown,
  sensorPartNumber: string,
  recommendations: LensRecommendation[],
  source: 'fixture' | 'live' = 'fixture',
): Response {
  if (source === 'live') {
    return toolResult(id, {
      schemaVersion: 'recommendations.v1',
      correctionStatus: 'live_lambda_dynamodb_ranking',
      source: 'aws-lambda-dynamodb-readonly',
      sensor: { partNumber: sensorPartNumber.trim().toUpperCase() },
      recommendations,
      assumptions: [
        'Ranking uses live FoV-backend specs and field-of-view for real catalog part numbers. It still excludes live Shopify stock, price, availability, and variant IDs. Use read_shopify_products for live purchasable product truth before final SKU, cart, or checkout decisions.',
        'Scores are deterministic engineering heuristics for shortlist generation, not final optical design approval.',
      ],
    });
  }
  return toolResult(id, {
    schemaVersion: 'recommendations.v1',
    correctionStatus: 'fixture_recommendation_scaffold',
    sensor: { partNumber: sensorPartNumber.trim().toUpperCase() },
    recommendations,
    sourceWarning: FIXTURE_NOT_PRODUCT_TRUTH_WARNING,
    assumptions: [
      'Ranking is fixture-backed and excludes live Shopify stock, price, availability, variant IDs, MTF, CRA, and production coefficient parity. Use read_shopify_products for live purchasable product truth before final SKU, cart, or checkout decisions.',
      'Scores are deterministic engineering heuristics for shortlist generation, not final optical design approval.',
    ],
  });
}

function validateRecommendationArgs(args: Record<string, unknown>): JsonRpcError | undefined {
  if (typeof args.sensorPartNumber !== 'string') {
    return { code: -32602, message: 'Invalid params: sensorPartNumber is required' };
  }
  const desiredError = validateOptionalPositiveNumber(args.desiredHorizontalFovDeg, 'desiredHorizontalFovDeg');
  if (desiredError) return desiredError;
  const distanceError = validateOptionalPositiveNumber(args.workingDistanceMm, 'workingDistanceMm');
  if (distanceError) return distanceError;
  if (args.maxResults !== undefined && (typeof args.maxResults !== 'number' || !Number.isFinite(args.maxResults) || args.maxResults < 1 || args.maxResults > 10)) {
    return { code: -32602, message: 'Invalid params: maxResults must be between 1 and 10 when provided' };
  }
  if (args.mount !== undefined && typeof args.mount !== 'string') {
    return { code: -32602, message: 'Invalid params: mount must be a string when provided' };
  }
  return undefined;
}

function validateOptionalPositiveNumber(value: unknown, field: string, max = Number.POSITIVE_INFINITY): JsonRpcError | undefined {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
    return { code: -32602, message: `Invalid params: ${field} must be positive when provided` };
  }
  if (typeof value === 'number' && value > max) {
    return { code: -32602, message: `Invalid params: ${field} must be between 1 and ${max}` };
  }
  return undefined;
}

function ucpCatalogError(id: unknown, error: unknown): Response {
  const message = error instanceof Error ? error.message : 'UCP catalog request failed';
  if (message.startsWith('Invalid params:')) {
    return rpcError(id, { code: -32602, message });
  }
  return rpcError(id, { code: -32603, message: 'Internal UCP catalog error' });
}

function purchaseHandoffError(id: unknown, error: unknown): Response {
  const message = error instanceof Error ? error.message : 'Purchase handoff failed';
  if (message.startsWith('Invalid params:')) {
    return rpcError(id, { code: -32602, message });
  }
  if (message.startsWith('Lens not found:')) {
    return rpcError(id, { code: -32004, message });
  }
  return rpcError(id, { code: -32603, message: 'Internal purchase handoff error' });
}

function recommendationError(id: unknown, error: unknown): Response {
  const message = error instanceof Error ? error.message : 'Recommendation failed';
  if (message.startsWith('Sensor not found:') || message.startsWith('Lens not found:')) {
    return rpcError(id, { code: -32004, message });
  }
  return rpcError(id, { code: -32603, message: 'Internal recommendation error' });
}

function summarizeLens(lens: LensCatalogItem): Omit<LensCatalogItem, 'source' | 'fixtureDistortion'> {
  const summary: Omit<LensCatalogItem, 'source' | 'fixtureDistortion'> = {
    sku: lens.sku,
    title: lens.title,
    handle: lens.handle,
    productUrl: lens.productUrl,
    priceUsd: lens.priceUsd,
    availability: lens.availability,
    mount: lens.mount,
    lensType: lens.lensType,
    eflMm: lens.eflMm,
    fNumber: lens.fNumber,
    imageCircleMm: lens.imageCircleMm,
    maxFovDeg: lens.maxFovDeg,
    resolution: lens.resolution,
    projectionModel: lens.projectionModel,
    coefficientCount: lens.coefficientCount,
    datasheet: lens.datasheet,
  };

  if (lens.mechanicalDrawingUrl) {
    summary.mechanicalDrawingUrl = lens.mechanicalDrawingUrl;
  }

  return summary;
}

/**
 * Per-IP abuse controls for the public endpoint. Returns a 429 response when
 * a limit is exceeded, or null to continue. Limiter internal errors fail open
 * (availability over strictness); absent bindings (local dev, tests) skip the
 * check — production bindings are declared in wrangler.toml.
 */
async function enforceRateLimits(request: Request, env: Env, parsed?: JsonRpcRequest): Promise<Response | null> {
  const clientIp = request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for') ?? 'unknown';
  const id = parsed?.id ?? null;

  const exceeded = (scope: 'requests' | 'cart_mutations'): Response =>
    json(
      {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: `Rate limit exceeded for ${scope} from this address. Retry after 60 seconds.`,
        },
      },
      { status: 429, headers: { 'retry-after': '60' } },
    );

  try {
    if (!parsed && env.MCP_RATE_LIMITER) {
      const globalDecision = await env.MCP_RATE_LIMITER.limit({ key: clientIp });
      if (!globalDecision.success) return exceeded('requests');
    }

    if (env.CART_RATE_LIMITER && parsed?.method === 'tools/call' && isRecord(parsed.params)) {
      const rawName = parsed.params.name;
      const toolName = typeof rawName === 'string' ? canonicalToolName(rawName) : '';
      if (MUTATING_TOOL_NAMES.has(toolName)) {
        const cartDecision = await env.CART_RATE_LIMITER.limit({ key: clientIp });
        if (!cartDecision.success) return exceeded('cart_mutations');
      }
    }
  } catch (error) {
    console.warn('rate limiter unavailable; failing open', error);
  }

  return null;
}

async function handleMcp(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const startedAt = Date.now();
  let parsedForTelemetry: JsonRpcRequest | null = null;
  let response: Response;

  // In production, telemetry runs after the response is returned (waitUntil) so the
  // second body parse never adds latency. Tests call handleMcp without ctx and await
  // the write so telemetry assertions stay deterministic.
  const recordTelemetry = async (finalResponse: Response): Promise<Response> => {
    const write = writeMcpTelemetry(env, request, parsedForTelemetry, finalResponse, startedAt);
    if (ctx) ctx.waitUntil(write);
    else await write;
    return finalResponse;
  };

  // Charge every POST before inspecting or reading its untrusted body.
  const globalRateDecision = await enforceRateLimits(request, env);
  if (globalRateDecision) return recordTelemetry(globalRateDecision);

  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return recordTelemetry(json({ error: 'unsupported_media_type' }, { status: 415 }));
  }

  let bodyText: string;
  try {
    bodyText = await readTextWithLimit(request, MAX_MCP_BODY_BYTES);
  } catch (error) {
    return recordTelemetry(error instanceof BodyTooLargeError
      ? json({ error: 'payload_too_large' }, { status: 413 })
      : json({ error: 'body_read_failed' }, { status: 400 }));
  }

  let payload: unknown;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return recordTelemetry(rpcError(null, { code: -32700, message: 'Parse error' }));
  }

  const parsed = validateRpcRequest(payload);
  if ('code' in parsed) {
    const id = isRecord(payload) ? payload.id : null;
    parsedForTelemetry = isRecord(payload) ? payload : null;
    return recordTelemetry(rpcError(id, parsed));
  }

  parsedForTelemetry = parsed;

  // The global budget was charged before parsing; side-effect tools also
  // consume the stricter mutation budget after the tool name is known.
  const rateDecision = await enforceRateLimits(request, env, parsed);
  if (rateDecision) {
    return recordTelemetry(rateDecision);
  }

  // JSON-RPC notifications carry no id and MUST NOT receive a response object.
  // Per the MCP lifecycle the client sends notifications/initialized (and may send
  // other notifications/*) after initialize; acknowledge with 202 and an empty body
  // instead of replying "Method not found".
  if (isJsonRpcNotification(parsed)) {
    return recordTelemetry(acceptedNotification());
  }

  if (parsed.method === 'initialize') response = initializeResponse(parsed.id, parsed.params);
  else if (parsed.method === 'tools/list') response = toolListResponse(parsed.id, env);
  else if (parsed.method === 'tools/call') response = await toolCallResponse(parsed.id, parsed.params, env);
  else if (parsed.method === 'resources/list') response = resourceListResponse(parsed.id, env);
  else if (parsed.method === 'resources/read') response = await resourceReadResponse(parsed.id, parsed.params, env);
  else if (parsed.method === 'prompts/list') response = promptListResponse(parsed.id);
  else if (parsed.method === 'prompts/get') response = promptGetResponse(parsed.id, parsed.params);
  else {
    response = rpcError(parsed.id, {
      code: -32601,
      message: `Method not found: ${parsed.method}`,
    });
  }

  return recordTelemetry(response);
}

assertSafePublicCatalogUrls();

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/cad/download') {
      const limited = await enforceRateLimits(request, env);
      return limited ?? serveCad(request, env);
    }

    if (url.pathname === '/catalog' || url.pathname.startsWith('/products/')) {
      if (request.method !== 'GET') return methodNotAllowed();
      const limited = await enforceRateLimits(request, env);
      if (limited) return limited;
      const headers = { 'cache-control': 'no-store' };
      if (url.pathname === '/catalog') {
        const result = await readShopifyProducts(env, {
          catalog: true, limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 10,
          ...(url.searchParams.has('after') ? { after: url.searchParams.get('after') } : {}),
          ...(url.searchParams.has('query') ? { query: url.searchParams.get('query') } : {}),
          includeMetafields: true,
        });
        return json(result, { status: result.connector.status === 'ok' ? 200 : result.connector.status === 'invalid_request' ? 400 : 503, headers });
      }
      let sku: string;
      try { sku = decodeURIComponent(url.pathname.slice('/products/'.length)); }
      catch { return json({ error: 'invalid_sku' }, { status: 400, headers }); }
      const result = await resolveLiveProduct(env, sku);
      const status = result.connector.status === 'invalid_request' ? 400 : result.selectionStatus === 'unavailable' ? 503 : result.selectionStatus === 'not_found' ? 404 : 200;
      if (url.searchParams.get('format') === 'markdown') return new Response(productMarkdown(result), { status, headers: { ...headers, 'content-type': 'text/markdown; charset=utf-8', 'x-content-type-options': 'nosniff' } });
      return json(result, { status, headers });
    }

    if (url.pathname === '/healthz') {
      if (request.method !== 'GET') return methodNotAllowed();
      return health(env);
    }

    if (url.pathname === '/.well-known/ucp') {
      if (request.method !== 'GET') return methodNotAllowed();
      return json(buildUcpDiscoveryProfile(url.origin, {
        cartEnabled: env.ENABLE_COMMERCE_MUTATION_TOOLS === 'true',
        checkoutEnabled: env.ENABLE_CHECKOUT_MUTATION_TOOLS === 'true',
      }), { headers: { 'cache-control': 'public, max-age=60' } });
    }

    if (url.pathname === '/mcp') {
      if (request.method !== 'POST') return methodNotAllowed();
      return handleMcp(request, env, ctx);
    }

    return json({ error: 'not_found' }, { status: 404 });
  },
};
