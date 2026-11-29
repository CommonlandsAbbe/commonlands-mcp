import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
const { Request, URL, URLSearchParams } = globalThis;

const sku = 'CIL034-F2.7-M12A660';
const migration = readFileSync(new URL('../migrations/0001_cad_requests.sql', import.meta.url), 'utf8');
let sqlite, env, obj;
function prepare(sql, args = []) {
  return { bind: (...values) => prepare(sql, values), first: async () => sqlite.prepare(sql).get(...args) ?? null, run: () => sqlite.prepare(sql).run(...args) };
}
async function call(params, method = 'tools/call') {
  const response = await worker.fetch(new Request('https://mcp.commonlands.com/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({jsonrpc:'2.0', id:1, method, params}) }), env);
  return (await response.json());
}
async function cad(args) {
  return (await call({name:'request_cad_download', arguments: {sku, ...args}})).result.structuredContent;
}
const get = (grant, method = 'GET') => worker.fetch(new Request('https://mcp.commonlands.com/cad/download', {method, headers:{authorization:grant}}), env);
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(migration);
  obj = {etag:'78d0d53bf035b9ba2f308a9b446a53d4', size:68845};
  env = { ENABLE_CAD_DOWNLOADS:'true', CAD_DB:{prepare,batch: async stmts => stmts.map(s=>s.run())}, CAD_MODELS:{ head:async()=>obj,get:async()=>({...obj,body:'pilot fixture'}) } };
});
afterEach(() => sqlite.close());
describe('CAD pilot', () => {
  it('hides tools and delivery when off', async () => {
    env.ENABLE_CAD_DOWNLOADS = 'false';
    expect((await call({}, 'tools/list')).result.tools.some(t=>t.name==='request_cad_download')).toBe(false);
    expect((await call({name:'request_cad_download',arguments:{sku}})).error.code).toBe(-32601);
    expect((await get('Bearer private')).status).toBe(404);
  });
  it('only previews the mapped SKU, records no email until approved and fails closed on stale storage', async () => {
    expect((await cad({sku:'CIL034-F2.7-M12ANIR'})).status).toBe('not_found');
    expect((await cad({email:'pilot@example.invalid'})).status).toBe('invalid_request');
    const p = await cad({});
    const confirm = {requestToken:p.requestToken,confirm:true,email:'pilot@example.invalid'};
    expect((await get('Bearer '+p.requestToken)).status).toBe(403);
    obj.etag = 'replaced-object';
    expect((await cad(confirm)).status).toBe('unavailable');
    expect(sqlite.prepare('SELECT count(email) AS n FROM cad_requests').get().n).toBe(0);
  });
  it('issues one consented lead on retry and enforces download expiry and revocation', async () => {
    const p = await cad({});
    const confirm = {requestToken:p.requestToken,confirm:true,email:'pilot@example.invalid'};
    const result = await cad(confirm);
    expect(result.status).toBe('ready');
    expect((await cad(confirm)).agentDownload).toEqual(result.agentDownload);
    expect((await cad({...confirm,email:'different@example.invalid'})).status).toBe('invalid_request');
    expect(sqlite.prepare('SELECT count(email) AS n FROM cad_requests').get().n).toBe(1);
    const auth = result.agentDownload.headers.Authorization;
    const landing = await worker.fetch(new Request(result.agentDownload.url), env);
    expect(landing.headers.get('cache-control')).toContain('no-store');
    expect(await landing.text()).toContain('<form method="post" action="/cad/download">');
    expect((await get(auth,'HEAD')).status).toBe(200);
    expect(sqlite.prepare('SELECT first_served_at FROM cad_requests').get().first_served_at).toBeNull();
    expect(await (await get(auth)).text()).toBe('pilot fixture');
    const browser = await worker.fetch(new Request(result.agentDownload.url,{method:'POST', body:new URLSearchParams({grant:new URL(result.browserUrl).hash.slice(1)})}),env);
    expect(browser.headers.get('content-disposition')).toContain(result.model.filename);
    expect(sqlite.prepare('SELECT first_served_at FROM cad_requests').get().first_served_at).toBeGreaterThan(0);
    sqlite.exec('UPDATE cad_requests SET revoked = 1');
    expect((await get(auth)).status).toBe(403);
    sqlite.exec('UPDATE cad_requests SET revoked = 0, expires_at = unixepoch()-1');
    expect((await get(auth)).status).toBe(403);
    expect((await cad(confirm)).status).toBe('invalid_request');
  });
  it('returns no grant when the database write fails', async () => {
    const p = await cad({});
    sqlite.exec('DROP TABLE cad_requests');
    const result = await cad({requestToken:p.requestToken,confirm:true,email:'pilot@example.invalid'});
    expect(result.status).toBe('unavailable');
    expect(result.agentDownload).toBeUndefined();
  });
});
