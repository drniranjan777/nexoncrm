import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { testDbConfigured } from './db.js';

// Customer pickers (invoice, quote, proforma, payments...) search the whole customer list on the server.
const run = testDbConfigured();
const H = { 'x-requested-with': 'nexonweb' };
const PASSWORD = 'Test-Password-123';
let app: Express;
let prisma: typeof import('../src/lib/db.js')['prisma'];

type Agent = { cookie: string; tenantId: string };
let n = 0;
async function register(company: string): Promise<Agent> {
  const res = await request(app).post('/api/v1/auth/register').set(H).send({ name: `${company} Owner`, email: `custopt-${Date.now()}-${++n}@test.local`, password: PASSWORD, companyName: company });
  expect(res.status).toBe(201);
  return { cookie: res.headers['set-cookie'][0].split(';')[0], tenantId: res.body.memberships[0].tenant.id };
}
const get = (ag: Agent, url: string) => request(app).get(`/api/v1${url}`).set('Cookie', ag.cookie).set('x-tenant-id', ag.tenantId);
const post = (ag: Agent, url: string, body: object) => request(app).post(`/api/v1${url}`).set(H).set('Cookie', ag.cookie).set('x-tenant-id', ag.tenantId).send(body);
type Option = { id: string; code: string; name: string };
const names = (r: { body: Option[] }) => r.body.map((c) => c.name);

describe.skipIf(!run)('customer picker search', () => {
  let a: Agent;
  let b: Agent;
  let mio: { id: string; code: string };

  beforeAll(async () => {
    app = (await import('../src/app.js')).createApp();
    prisma = (await import('../src/lib/db.js')).prisma;
    await prisma.plan.upsert({ where: { code: 'starter' }, create: { code: 'starter', name: 'Starter', maxUsers: 20, modules: [] }, update: {} });
    a = await register('Options Co A');
    b = await register('Options Co B');
    // 60 customers that sort before "Miopharma", so it falls outside the first 50.
    const rows = Array.from({ length: 60 }, (_, i) => `Alpha Client ${String(i + 1).padStart(2, '0')}`);
    expect((await post(a, '/customers/import', { csv: ['name', ...rows].join('\n') })).body.created).toBe(60);
    const c = await post(a, '/customers', { name: 'Miopharma Labs Pvt Ltd', gstin: '36AABCM1234D1Z5', phone: '9876543210' });
    expect(c.status).toBe(201);
    mio = { id: c.body.id, code: c.body.code };
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it('lists only the first 50 without a search, which is why new customers went missing', async () => {
    const r = await get(a, '/customers/options');
    expect(r.body).toHaveLength(50);
    expect(names(r)).not.toContain('Miopharma Labs Pvt Ltd');
  });

  it('finds a customer by part of the name, GSTIN, phone or code', async () => {
    for (const q of ['miopharma', 'MIO', 'AABCM1234', '9876543210', mio.code]) {
      expect(names(await get(a, `/customers/options?q=${encodeURIComponent(q)}`))).toContain('Miopharma Labs Pvt Ltd');
    }
    expect((await get(a, '/customers/options?q=nothing-like-this')).body).toEqual([]);
  });

  it('looks up the selected customer by id, only within the workspace', async () => {
    expect(names(await get(a, `/customers/options?id=${mio.id}`))).toEqual(['Miopharma Labs Pvt Ltd']);
    expect((await get(b, `/customers/options?id=${mio.id}`)).body).toEqual([]);
    expect((await get(b, '/customers/options?q=miopharma')).body).toEqual([]);
  });
});
