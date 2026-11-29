import { readTextWithLimit, BodyTooLargeError } from './http-safety';

/** One engineering file can be mapped to additional SKUs after compatibility is confirmed. */
const pilot = {
  sku: 'CIL034-F2.7-M12A660',
  revision: 'v3',
  units: 'mm',
  filename: 'CIL034-F2.7-M12A660 v3.stp',
  bytes: 68845,
  sha256: 'ef14048fb394333025f10cf8f5c0368594c4478263df9af2aad4c401328d5f9c',
};
const objectKey = `CIL034/${pilot.sha256}/${pilot.filename}`;
const etag = '78d0d53bf035b9ba2f308a9b446a53d4';
const consent = 'Commonlands will record your email and the lens model you requested to provide this CAD download and register your interest. May I share your email with Commonlands?';
const consentVersion = 'cad-interest-v1';
const downloadUrl = 'https://mcp.commonlands.com/cad/download';
const tokenPattern = /^[a-f0-9]{64}$/;

export interface CadEnv {
  ENABLE_CAD_DOWNLOADS?: string;
  CAD_DB?: D1Database;
  CAD_MODELS?: R2Bucket;
}

export function cadEnabled(env: CadEnv): env is CadEnv & { CAD_DB: D1Database; CAD_MODELS: R2Bucket } {
  return env.ENABLE_CAD_DOWNLOADS === 'true' && !!env.CAD_DB && !!env.CAD_MODELS;
}

export function cadModelForSku(sku: string) {
  return sku.toUpperCase() === pilot.sku ? pilot : null;
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

async function digest(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}

function matchesModel(obj: R2Object | null) {
  return obj?.etag === etag && obj.size === pilot.bytes;
}

export async function requestCadDownload(env: CadEnv, args: Record<string, unknown>) {
  if (!cadEnabled(env)) return { status: 'unavailable' };
  if (typeof args.sku !== 'string' || !cadModelForSku(args.sku)) return { status: 'not_found', message: 'No approved CAD mapping for this exact variant.' };
  try {
    if (!matchesModel(await env.CAD_MODELS.head(objectKey))) return { status: 'unavailable' };
    if (args.confirm !== true) {
      if (args.email !== undefined || args.requestToken !== undefined) return { status: 'invalid_request', message: 'Preview with the SKU alone before sharing an email.' };
      const token = hex(crypto.getRandomValues(new Uint8Array(32)));
      await env.CAD_DB.batch([
        env.CAD_DB.prepare('DELETE FROM cad_requests WHERE confirmed_at IS NULL AND expires_at <= unixepoch()'),
        env.CAD_DB.prepare('INSERT INTO cad_requests(request_hash, sku, model_sha256, expires_at) VALUES (?, ?, ?, unixepoch() + 900)').bind(await digest(token), pilot.sku, pilot.sha256),
      ]);
      return { status: 'pending_confirmation', model: pilot, disclosure: consent, requestToken: token };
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
        AND (email IS NULL OR email = ?)
      RETURNING expires_at`).bind(email, consentVersion, await digest(grant), await digest(token), pilot.sku, pilot.sha256, email).first<{ expires_at: number }>();
    if (!saved) return { status: 'invalid_request', message: 'Invalid or expired CAD request. Start a new preview.' };
    return { status: 'ready', model: pilot, expiresAt: new Date(saved.expires_at * 1000).toISOString(),
      agentDownload: { url: downloadUrl, method: 'GET', headers: { Authorization: 'Bearer ' + grant } },
      browserUrl: downloadUrl + '#' + grant };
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
  <button disabled>Download STEP file</button>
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
  const auth = request.headers.get('authorization');
  if (request.method === 'GET' && !auth) return new Response(landing, { headers: { ...privateHeaders, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" } });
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
    const filter = 'WHERE grant_hash = ? AND sku = ? AND model_sha256 = ? AND revoked = 0 AND confirmed_at IS NOT NULL AND expires_at > unixepoch()';
    const values = [await digest(grant), pilot.sku, pilot.sha256];
    if (!await db.prepare('SELECT 1 FROM cad_requests ' + filter).bind(...values).first()) return empty(403);
    const obj = request.method === 'HEAD' ? await env.CAD_MODELS.head(objectKey) : await env.CAD_MODELS.get(objectKey);
    if (!obj || !matchesModel(obj)) return empty(503);
    if (request.method !== 'HEAD') {
      const logged = await db.prepare('UPDATE cad_requests SET first_served_at = COALESCE(first_served_at, unixepoch()) ' + filter + ' RETURNING 1').bind(...values).first();
      if (!logged) return empty(403);
    }
    return new Response('body' in obj ? (obj as R2ObjectBody).body : null, { headers: { ...privateHeaders, 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${pilot.filename}"`, 'content-length': String(obj.size) } });
  } catch (error) {
    return empty(error instanceof BodyTooLargeError ? 413 : 503);
  }
}
