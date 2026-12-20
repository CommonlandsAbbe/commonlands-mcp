import { readTextWithLimit, BodyTooLargeError } from './http-safety';
import { filesForSku, matchesObject, pilotSku, publishedVariant, selectedTypes, type StoredFile } from './engineering-files';
import type { ShopifyReadAdapterEnv } from './shopify-read-adapter';

const consent = 'Commonlands will record your email and the lens model you requested to provide this CAD download and register your interest. May I share your email with Commonlands?';
const fileConsent = 'Commonlands will record your email and the product and engineering files you requested to provide the download and register your interest. May I share your email with Commonlands?';
const downloadUrl = 'https://mcp.commonlands.com/cad/download';
const tokenPattern = /^[a-f0-9]{64}$/;

export interface CadEnv {
  ENABLE_CAD_DOWNLOADS?: string;
  CAD_DB?: D1Database;
  CAD_MODELS?: R2Bucket;
}

export function cadEnabled<T extends CadEnv>(env: T): env is T & { CAD_DB: D1Database; CAD_MODELS: R2Bucket } {
  return env.ENABLE_CAD_DOWNLOADS === 'true' && !!env.CAD_DB && !!env.CAD_MODELS;
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

async function digest(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}

// Keep the existing D1 row format for single files. A two-file grant binds both
// revisions, so a later mapping change cannot authorize a replacement object.
async function selectionHash(files: readonly StoredFile[]) {
  if (files.length === 1) return files[0]!.file.sha256;
  const members = files.map(({ file }) => file.fileType + ':' + file.sha256).sort();
  return digest('engineering-files-v1/' + members.join('/'));
}

function delivery(entry: StoredFile, grant: string) {
  const url = entry.file.fileType === 'step' ? downloadUrl : downloadUrl + '?fileType=mechanical_drawing';
  return {
    agentDownload: { url, method: 'GET', headers: { Authorization: 'Bearer ' + grant } },
    browserUrl: url + '#' + grant,
  };
}

export async function requestCadDownload(env: CadEnv & ShopifyReadAdapterEnv, args: Record<string, unknown>, legacy = true) {
  if (!cadEnabled(env)) return { status: 'unavailable' };
  const sku = typeof args.sku === 'string' ? args.sku.trim().toUpperCase() : '';
  const types = selectedTypes(legacy ? ['step'] : args.fileTypes);
  const allowed = ['sku', 'confirm', 'email', 'requestToken', ...(legacy ? [] : ['fileTypes'])];
  if (!sku || !types || Object.keys(args).some(k => !allowed.includes(k))) return { status: 'invalid_request' };
  const selected = filesForSku(sku).filter(entry => types.includes(entry.file.fileType));
  if (selected.length !== types.length) return { status: 'not_found', message: 'No approved mapping for this exact SKU and file selection. Check list_engineering_files.' };
  const preview = args.confirm === undefined || args.confirm === false;
  if (preview && (args.email !== undefined || args.requestToken !== undefined)) return { status: 'invalid_request', message: 'Preview before sharing an email.' };
  if (!preview && args.confirm !== true) return { status: 'invalid_request' };
  try {
    // Preserve the pilot's independent availability for original STEP clients.
    if (!legacy || sku !== pilotSku) {
      const published = await publishedVariant(env, sku);
      if (published.status !== 'ok') return published;
    }
    for (const entry of selected) {
      if (!matchesObject(entry, await env.CAD_MODELS.head(entry.key))) return { status: 'unavailable' };
    }
    const fingerprint = await selectionHash(selected);
    const version = legacy && sku === pilotSku ? 'cad-interest-v1' : 'engineering-interest-v1';
    const metadata = legacy ? { model: selected[0]!.file } : { sku, files: selected.map(entry => entry.file) };
    if (preview) {
      const token = hex(crypto.getRandomValues(new Uint8Array(32)));
      await env.CAD_DB.batch([
        env.CAD_DB.prepare('DELETE FROM cad_requests WHERE confirmed_at IS NULL AND expires_at <= unixepoch()'),
        env.CAD_DB.prepare('INSERT INTO cad_requests(request_hash, sku, model_sha256, consent_version, expires_at) VALUES (?, ?, ?, ?, unixepoch() + 900)').bind(await digest(token), sku, fingerprint, version),
      ]);
      return { status: 'pending_confirmation', ...metadata, disclosure: version === 'cad-interest-v1' ? consent : fileConsent, requestToken: token };
    }
    const email = typeof args.email === 'string' ? args.email.trim() : '';
    const token = args.requestToken;
    if (typeof token !== 'string' || !tokenPattern.test(token) || email.length > 254 || !/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u.test(email)) return { status: 'invalid_request' };
    // Separate capabilities: a download recipient cannot change or confirm the lead.
    const grant = await digest('cad-file-v1/' + token);
    const saved = await env.CAD_DB.prepare(`
      UPDATE cad_requests SET email = ?, consent_version = ?, grant_hash = ?,
        expires_at = CASE WHEN confirmed_at IS NULL THEN unixepoch() + 900 ELSE expires_at END,
        confirmed_at = COALESCE(confirmed_at, unixepoch())
      WHERE request_hash = ? AND sku = ? AND model_sha256 = ? AND revoked = 0 AND expires_at > unixepoch()
        AND (consent_version = ? OR (consent_version IS NULL AND ? = 'cad-interest-v1'))
        AND (email IS NULL OR email = ?)
      RETURNING expires_at`).bind(email, version, await digest(grant), await digest(token), sku, fingerprint, version, version, email).first<{ expires_at: number }>();
    if (!saved) return { status: 'invalid_request', message: 'Invalid or expired CAD request. Start a new preview.' };
    const expiresAt = new Date(saved.expires_at * 1000).toISOString();
    if (legacy) return { status: 'ready', expiresAt, ...metadata, ...delivery(selected[0]!, grant) };
    return { status: 'ready', sku, expiresAt, files: selected.map(entry => ({ ...entry.file, ...delivery(entry, grant) })) };
  } catch {
    return { status: 'unavailable', message: 'CAD registration or storage is temporarily unavailable.' };
  }
}

const privateHeaders = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
function empty(status: number) { return new Response(null, { status, headers: privateHeaders }); }

// A URL fragment stays in the browser. The form sends the grant in a POST body so
// browser handoffs and agent requests both keep credentials out of invocation URLs.
const landing = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Commonlands CAD download</title>
<h1>Commonlands CAD download</h1>
<form method="post" action="/cad/download">
  <input type="hidden" name="grant">
  <button disabled>Download file</button>
</form>
<p>Open the private link from Commonlands MCP within 15 minutes.</p>
<script>
  const grant = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  if (/^[a-f0-9]{64}$/.test(grant)) {
    document.querySelector('input').value = grant;
    document.querySelector('button').disabled = false;
  }
</script>
</html>`;

export async function serveCad(request: Request, env: CadEnv): Promise<Response> {
  if (!cadEnabled(env)) return empty(404);
  const type = new URL(request.url).searchParams.get('fileType') ?? 'step';
  if (type !== 'step' && type !== 'mechanical_drawing') return empty(404);
  const page = type === 'step' ? landing : landing.replace('action="/cad/download"', 'action="/cad/download?fileType=mechanical_drawing"');
  const auth = request.headers.get('authorization');
  if (request.method === 'GET' && !auth) return new Response(page, { headers: { ...privateHeaders, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
  if (!['GET', 'POST', 'HEAD'].includes(request.method)) return empty(405);
  try {
    let grant = auth?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
    if (request.method === 'POST') {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/x-www-form-urlencoded') return empty(415);
      const form = new URLSearchParams(await readTextWithLimit(request, 256));
      grant = form.get('grant') ?? undefined;
    }
    if (!grant || !tokenPattern.test(grant)) return empty(403);
    const db = env.CAD_DB;
    const filter = 'WHERE grant_hash = ? AND revoked = 0 AND confirmed_at IS NOT NULL AND expires_at > unixepoch()';
    const grantHash = await digest(grant);
    const row = await db.prepare('SELECT sku, model_sha256 FROM cad_requests ' + filter).bind(grantHash).first<{ sku: string; model_sha256: string }>();
    if (!row) return empty(403);
    const files = filesForSku(row.sku);
    const entry = files.find(item => item.file.fileType === type);
    if (!entry || (row.model_sha256 !== entry.file.sha256 && row.model_sha256 !== await selectionHash(files))) return empty(403);
    const obj = request.method === 'HEAD' ? await env.CAD_MODELS.head(entry.key) : await env.CAD_MODELS.get(entry.key);
    if (!obj || !matchesObject(entry, obj)) return empty(503);
    if (request.method !== 'HEAD') {
      const logged = await db.prepare('UPDATE cad_requests SET first_served_at = COALESCE(first_served_at, unixepoch()) ' + filter + ' RETURNING 1').bind(grantHash).first();
      if (!logged) return empty(403);
    }
    return new Response('body' in obj ? (obj as R2ObjectBody).body : null, { headers: {
      ...privateHeaders,
      'content-type': type === 'step' ? 'model/step' : 'application/pdf',
      'content-disposition': `attachment; filename="${entry.file.filename}"`,
      'content-length': String(obj.size),
    } });
  } catch (error) {
    return empty(error instanceof BodyTooLargeError ? 413 : 503);
  }
}
