import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { engineeringFileIndex } from '../src/engineering-file-index';
import { filesForSku } from '../src/engineering-files';
const { Request, Response, URL, URLSearchParams } = globalThis;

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
    const tools = (await call({}, 'tools/list')).result.tools;
    for (const name of ['request_cad_download', 'list_engineering_files', 'request_engineering_download']) {
      expect(tools.some(t => t.name === name)).toBe(false);
      expect((await call({name,arguments:{sku}})).error.code).toBe(-32601);
    }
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
  it('honors a pilot preview created before the disclosure version was saved at preview time', async () => {
    const { requestToken } = await cad({});
    sqlite.exec('UPDATE cad_requests SET consent_version = NULL');
    expect((await cad({requestToken,confirm:true,email:'pilot@example.invalid'})).status).toBe('ready');
  });
  it('returns no grant when the database write fails', async () => {
    const p = await cad({});
    sqlite.exec('DROP TABLE cad_requests');
    const result = await cad({requestToken:p.requestToken,confirm:true,email:'pilot@example.invalid'});
    expect(result.status).toBe('unavailable');
    expect(result.agentDownload).toBeUndefined();
  });
});

describe('engineering file release', () => {
  const holder = 'CLA018-LCP';
  const both = ['step', 'mechanical_drawing'];
  const list = async (args = {}) => (await call({ name: 'list_engineering_files', arguments: {sku:holder, ...args} })).result.structuredContent;
  const request = async (args = {}) => (await call({ name: 'request_engineering_download', arguments: {sku:holder, fileTypes:both, ...args} })).result.structuredContent;
  const approved = preview => ({confirm:true, email:'test@example.invalid', requestToken:preview.requestToken});
  const fetchFile = ({agentDownload: {url, headers}}, method = 'GET') => worker.fetch(new Request(url, {method, headers}), env);
  let objects, nodes;
  beforeEach(() => {
    objects = new Map([holder, 'CLA017-PC'].flatMap(id => filesForSku(id).map(({file, key, etag}) =>
      [key, {size:file.bytes, etag, body:file.fileType}])));
    Object.assign(env, {
      SHOPIFY_CLIENT_ID:'engineering-test', SHOPIFY_CLIENT_SECRET:'local', SHOPIFY_SCOPES:'read_products,read_inventory',
      SHOPIFY_SHOP_DOMAIN:'commonlands-store.myshopify.com',
      CAD_MODELS:{head:async key => objects.get(key) ?? null, get:async key => objects.get(key) ?? null},
    });
    nodes = [holder, 'CLA017-PC'].map((sku, i) => ({
      id:'gid://shopify/ProductVariant/'+(123+i), sku, price:'15.00', title:'Default Title',
      product:{id:'gid://shopify/Product/'+(456+i), title:'Lens holder', handle:'holder', status:'ACTIVE',
        onlineStoreUrl:'https://commonlands.com/products/holder', metafields:{nodes:[]}},
    }));
    vi.spyOn(globalThis,'fetch').mockImplementation(async url => String(url).includes('oauth')
      ? Response.json({access_token:'test-token', expires_in:86400})
      : Response.json({data:{productVariants:{nodes, pageInfo:{hasNextPage:false, endCursor:null}}}}));
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps one checked filename per full SKU and format, excluding unresolved holders', () => {
    const seen = new Set();
    for (const [id, name, , , bytes, sha256, etag] of engineeringFileIndex) {
      expect(id).toMatch(/^[A-Z0-9.]+-[A-Z0-9.-]+$/);
      expect(name).toMatch(/^[a-z0-9 .()_-]+\.(pdf|ste?p)$/i);
      expect(bytes).toBeGreaterThan(0);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(etag).toMatch(/^[0-9a-f]{32}$/);
      const key = id + (name.endsWith('.pdf') ? '/pdf' : '/step');
      expect(seen.has(key),key).toBe(false);
      seen.add(key);
    }
    for (const id of ['CLA017-PC', holder, 'CLA021-LCP', 'CLA022-PC']) expect(filesForSku(id)).toHaveLength(2);
    for (const id of ['CLA019-LCP','CLA020-PC','CLA024-LCP']) expect(filesForSku(id)).toHaveLength(0);
  });

  it('resolves a family, lists public metadata and keeps discovery free of registrations', async () => {
    const tools = (await call({}, 'tools/list')).result.tools;
    expect(tools.find(t => t.name === 'list_engineering_files').annotations.readOnlyHint).toBe(true);
    expect(tools.find(t => t.name === 'request_engineering_download').annotations.readOnlyHint).toBe(false);
    expect(await list({sku:'CLA018'})).toMatchObject({status:'requires_variant_selection', skus:[holder]});
    const resolved = (await call({name:'resolve_lens_product', arguments:{sku:'CLA018'}})).result.structuredContent;
    expect(resolved.cadModels).toMatchObject([{sku:holder, fileType:'step'}]);
    const result = await list({sku:' cla018-lcp '});
    expect(result).toMatchObject({status:'ok', sku:holder, nextTool:'request_engineering_download'});
    expect(result.files.map(f => f.fileType).sort()).toEqual([...both].sort());
    expect(JSON.stringify(result)).not.toMatch(/etag|"key"|named\/|requestToken|Authorization/i);
    expect((await list({fileTypes:['mechanical_drawing']})).files).toHaveLength(1);
    expect((await list({email:'test@example.invalid'})).status).toBe('invalid_request');
    expect(sqlite.prepare('SELECT count(*) AS n FROM cad_requests').get().n).toBe(0);
  });

  it('distinguishes a listed SKU without approved files from a Shopify lookup failure', async () => {
    nodes[0].sku = 'CLA024-LCP';
    expect(await list({sku:'CLA024-LCP'})).toMatchObject({sku:'CLA024-LCP', status:'not_found', files:[], message:expect.stringContaining('Shopify lists this SKU')});
    globalThis.fetch.mockRejectedValue(new Error('upstream unavailable'));
    expect((await list()).status).toBe('unavailable');
    expect((await request()).status).toBe('unavailable');
    expect(sqlite.prepare('SELECT count(*) AS n FROM cad_requests').get().n).toBe(0);
  });

  it('rejects invalid selections, nonpublic variants and changed objects before collecting email', async () => {
    for (const fileTypes of [undefined, [], ['step','step'], ['zip']]) {
      expect((await request({fileTypes})).status).toBe('invalid_request');
    }
    expect((await request({email:'test@example.invalid'})).status).toBe('invalid_request');
    expect((await request({sku:'CLA018'})).status).toBe('not_found');
    const preview = await request();
    const step = filesForSku(holder).find(e => e.file.fileType === 'step');
    objects.get(step.key).etag = 'replaced';
    expect(await list()).toMatchObject({status:'partial', unavailable:['step'], files:[{fileType:'mechanical_drawing'}]});
    expect((await request(approved(preview))).status).toBe('unavailable');
    nodes[0].product.status = 'DRAFT';
    expect((await list()).status).toBe('not_found');
    expect((await request({fileTypes:['mechanical_drawing']})).status).toBe('not_found');
    expect(sqlite.prepare('SELECT count(email) AS n FROM cad_requests').get().n).toBe(0);
  });

  it('binds approval to one SKU and selection, serving both files with one idempotent registration', async () => {
    const preview = await request();
    expect(preview.status).toBe('pending_confirmation');
    expect(preview.disclosure).toContain('email');
    expect(preview.files.every(f => !f.agentDownload)).toBe(true);
    const confirm = approved(preview);
    expect((await request({...confirm, sku:'CLA017-PC'})).status).toBe('invalid_request');
    expect((await request({...confirm, fileTypes:['step']})).status).toBe('invalid_request');
    const ready = await request({...confirm, fileTypes:[...both].reverse()});
    expect(ready.status).toBe('ready');
    expect(await request(confirm)).toEqual(ready);
    expect(sqlite.prepare('SELECT count(email) AS n FROM cad_requests').get().n).toBe(1);
    const pdf = ready.files.find(f => f.fileType === 'mechanical_drawing');
    const step = ready.files.find(f => f.fileType === 'step');
    for (const file of [step,pdf]) {
      expect((await fetchFile(file,'HEAD')).status).toBe(200);
      const response = await fetchFile(file);
      expect(response.headers.get('content-type')).toBe(file === pdf ? 'application/pdf' : 'model/step');
      expect(response.headers.get('content-disposition')).toContain(file.filename);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.text()).toBe(file.fileType);
    }
    const page = await worker.fetch(new Request(pdf.agentDownload.url),env);
    expect(await page.text()).toContain('action="/cad/download?fileType=mechanical_drawing"');
    const browser = await worker.fetch(new Request(pdf.agentDownload.url, {method:'POST',
      body:new URLSearchParams({grant:new URL(pdf.browserUrl).hash.slice(1)})}),env);
    expect(await browser.text()).toBe('mechanical_drawing');
    objects.clear();
    expect((await fetchFile(pdf)).status).toBe(503);
    sqlite.exec('UPDATE cad_requests SET revoked = 1');
    for (const file of ready.files) expect((await fetchFile(file)).status).toBe(403);
  });

  it('prevents single-file grants from accessing the other type, including through the legacy tool', async () => {
    const fileTypes = ['mechanical_drawing'];
    const confirm = approved(await request({fileTypes}));
    expect((await request(confirm)).status).toBe('invalid_request');
    const [pdf] = (await request({...confirm,fileTypes})).files;
    expect((await fetchFile(pdf)).status).toBe(200);
    expect((await get(pdf.agentDownload.headers.Authorization)).status).toBe(403);
    const legacy = await cad({sku:holder, ...approved(await cad({sku:holder}))});
    expect((await fetchFile(legacy)).status).toBe(200);
    expect((await worker.fetch(new Request(pdf.agentDownload.url,{headers:legacy.agentDownload.headers}),env)).status).toBe(403);
    sqlite.exec('UPDATE cad_requests SET expires_at = unixepoch()-1');
    expect((await fetchFile(pdf)).status).toBe(403);
  });
});
