import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { testDbConfigured } from './db.js';

// Document PDFs opened as a plain link in a new tab: the workspace comes from ?tenant= and the browser gets the
// document number as the file name.
const run = testDbConfigured();
const H = { 'x-requested-with': 'nexonweb' };
const PASSWORD = 'Test-Password-123';
let app: Express;
let prisma: typeof import('../src/lib/db.js')['prisma'];

type Agent = { cookie: string; tenantId: string };
let n = 0;
async function register(company: string): Promise<Agent> {
  const res = await request(app).post('/api/v1/auth/register').set(H).send({ name: `${company} Owner`, email: `pdflink-${Date.now()}-${++n}@test.local`, password: PASSWORD, companyName: company });
  expect(res.status).toBe(201);
  return { cookie: res.headers['set-cookie'][0].split(';')[0], tenantId: res.body.memberships[0].tenant.id };
}
const post = (ag: Agent, url: string, body: object) => request(app).post(`/api/v1${url}`).set(H).set('Cookie', ag.cookie).set('x-tenant-id', ag.tenantId).send(body);
const link = (ag: Agent, url: string, tenant: string) => request(app).get(`/api/v1${url}?tenant=${tenant}`).set('Cookie', ag.cookie);

describe.skipIf(!run)('PDF links', () => {
  let a: Agent;
  let b: Agent;
  let quoteId: string;
  let quoteNumber: string;

  beforeAll(async () => {
    app = (await import('../src/app.js')).createApp();
    prisma = (await import('../src/lib/db.js')).prisma;
    await prisma.plan.upsert({ where: { code: 'starter' }, create: { code: 'starter', name: 'Starter', maxUsers: 20, modules: [] }, update: {} });
    a = await register('PDF Link A');
    b = await register('PDF Link B');
    const customerId = (await post(a, '/customers', { name: 'Link Customer' })).body.id;
    const q = await post(a, '/quotations', { customerId, items: [{ description: 'Website', quantity: 1, rate: 1000, taxRate: 18 }] });
    expect(q.status).toBe(201);
    [quoteId, quoteNumber] = [q.body.id, q.body.number];
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it('opens with the workspace in ?tenant= and names the file after the document number', async () => {
    const res = await link(a, `/quotations/${quoteId}/pdf`, a.tenantId);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(`inline; filename="${quoteNumber}.pdf"`);
  });

  it('still checks membership and never lets ?tenant= reach another workspace', async () => {
    expect((await link(b, `/quotations/${quoteId}/pdf`, a.tenantId)).status).toBe(403);
    expect((await link(b, `/quotations/${quoteId}/pdf`, b.tenantId)).status).toBe(404);
    expect((await request(app).get(`/api/v1/quotations/${quoteId}/pdf?tenant=${a.tenantId}`)).status).toBe(401);
  });

  it('only read-only requests may use ?tenant=', async () => {
    const res = await request(app).post(`/api/v1/customers?tenant=${a.tenantId}`).set(H).set('Cookie', a.cookie).send({ name: 'Should not be created' });
    expect(res.status).toBe(400);
  });
});
