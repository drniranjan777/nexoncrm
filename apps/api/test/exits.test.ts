import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import sharp from 'sharp';
import type { Express } from 'express';
import { testDbConfigured } from './db.js';

// Leaving a job through the HTTP API: resignation, checklist, final settlement, letters and emails.
const run = testDbConfigured();
const H = { 'x-requested-with': 'nexonweb' };
const PASSWORD = 'Test-Password-123';
let app: Express;
let prisma: typeof import('../src/lib/db.js')['prisma'];

type Agent = { cookie: string; tenantId: string };
let seq = 0;
const mail = (p: string) => `${p}-${Date.now()}-${process.pid}-${++seq}@test.local`;
const as = (ag: Agent, tenantId = ag.tenantId) => {
  const send = (m: 'get' | 'post' | 'patch' | 'put' | 'delete') => (url: string, body?: object) => {
    const r = request(app)[m](`/api/v1${url}`).set(H).set('Cookie', ag.cookie).set('x-tenant-id', tenantId);
    return body ? r.send(body) : r;
  };
  return { get: send('get'), post: send('post'), patch: send('patch'), put: send('put'), delete: send('delete') };
};
const upload = (ag: Agent, url: string, buf: Buffer, name = 'x.png', type = 'image/png') => request(app).post(`/api/v1${url}`).set(H).set('Cookie', ag.cookie).set('x-tenant-id', ag.tenantId).attach('file', buf, { filename: name, contentType: type });
const binary = (r: request.Test) => r.buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });

async function register(company: string): Promise<Agent> {
  const res = await request(app).post('/api/v1/auth/register').set(H).send({ name: `${company} Owner`, email: mail('pay'), password: PASSWORD, companyName: company });
  expect(res.status).toBe(201);
  const a = { cookie: res.headers['set-cookie'][0].split(';')[0], tenantId: res.body.memberships[0].tenant.id };
  await prisma.tenant.update({ where: { id: a.tenantId }, data: { planId: null, stateCode: '27', legalName: `${company} Pvt Ltd` } }); // no plan: every module
  return a;
}
async function member(owner: Agent, roleKey: string): Promise<Agent> {
  const roles = await as(owner).get('/roles');
  const role = roles.body.roles.find((r: { key: string }) => r.key === roleKey);
  const inv = await as(owner).post('/invitations', { email: mail(roleKey), roleId: role.id });
  expect(inv.status).toBe(201);
  const acc = await request(app).post(`/api/v1/auth/invitations/${new URL(inv.body.inviteLink).searchParams.get('token')}/accept`).set(H).send({ name: roleKey, password: PASSWORD });
  return { cookie: acc.headers['set-cookie'][0].split(';')[0], tenantId: owner.tenantId };
}

describe.skipIf(!run)('employee exit', () => {
  let owner: Agent, hr: Agent, accountant: Agent, other: Agent;
  let positionId: string, leadId: string;
  const hire = async (name: string, gross: number, extra: object = {}) => {
    const e = await as(hr).post('/employees', { name, mobile: '9876543210', gender: 'MALE', joiningDate: '2025-06-10', positionId, personalEmail: mail('emp'), ...extra });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    if (gross) expect((await as(hr).post(`/employees/${e.body.id}/salary`, { effectiveFrom: '2025-06', gross })).status).toBe(201);
    return e.body as { id: string; code: string; personalEmail: string };
  };
  const leave = async (id: string, lastWorkingDay = '2026-11-20') => {
    const r = await as(hr).post(`/employees/${id}/exit`, { type: 'RESIGNATION', noticeDate: '2026-10-20', lastWorkingDay, reason: 'Private reason' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const exit = async (id: string, ag = hr) => (await as(ag).get(`/hr/exits/${id}`)).body;
  const approve = async (id: string, extra: object = { reason: 'Checked by phone' }) => as(owner).post(`/hr/exits/${id}/approve`, { net: (await exit(id)).settlement.calc.net, ...extra });
  const month = async (m: string) => {
    const r = await as(hr).post('/payroll/runs', { month: m });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const codes = async (runId: string) => (await as(hr).get(`/payroll/runs/${runId}`)).body.payslips.map((s: { employee: { code: string } }) => s.employee.code) as string[];

  beforeAll(async () => {
    app = (await import('../src/app.js')).createApp();
    prisma = (await import('../src/lib/db.js')).prisma;
    await prisma.plan.upsert({ where: { code: 'starter' }, create: { code: 'starter', name: 'Starter', maxUsers: 20, modules: [] }, update: {} });
    [owner, other] = [await register('Exit A'), await register('Exit B')];
    [hr, accountant] = [await member(owner, 'hr'), await member(owner, 'accountant')];
    const p = (await as(hr).get('/hr/positions')).body.positions as { id: string; title: string }[];
    positionId = p.find((x) => x.title === 'Web Developer')!.id;
    leadId = p.find((x) => x.title === 'Team Lead')!.id;
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: { r: 10, g: 60, b: 120, alpha: 0.5 } } }).png().toBuffer();
    expect((await upload(owner, '/payroll/authorization/signature', png)).status).toBe(201);
    expect((await upload(owner, '/payroll/authorization/seal', png)).status).toBe(201);
    await as(owner).patch('/payroll/authorization', { hrSignatoryName: 'Neha HR', hrSignatoryDesignation: 'HR Manager' });
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it('takes one employee from joining to relieved, with an unchangeable letter', async () => {
    const asha = await hire('Asha Rao', 30_000);
    const stays = await hire('Ravi Joshi', 20_000);
    await as(hr).patch(`/employees/${asha.id}`, { positionId: leadId, positionFrom: '2026-04-01' });

    // October is paid as usual.
    const oct = await month('2026-10');
    const id = await leave(asha.id);
    expect((await as(hr).get(`/employees/${asha.id}`)).body).toMatchObject({ status: 'NOTICE', exit: { id, status: 'OPEN' } });
    expect((await as(hr).post(`/employees/${asha.id}/exit`, { type: 'OTHER', lastWorkingDay: '2026-11-25' })).status).toBe(409);
    expect((await as(hr).patch(`/employees/${asha.id}`, { status: 'ACTIVE' })).status).toBe(409);
    expect((await as(hr).patch(`/employees/${asha.id}`, { status: 'NOTICE', lastWorkingDay: '2026-11-20', city: 'Pune' })).status).toBe(200);

    let x = await exit(id);
    expect(x.dueDate.slice(0, 10)).toBe('2026-11-23'); // Friday → Saturday, Monday
    expect(x.settlement).toMatchObject({ salarySource: 'SETTLEMENT', calc: { net: 18_525 } });
    expect(x.settlement.warnings.join()).toMatch(/October 2026/);
    const saved = await as(hr).patch(`/hr/exits/${id}/settlement`, { leaveDays: 5, noticeDays: 1, advance: 2_000 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    x = await exit(id);
    expect(x.settlement.calc.net).toBe(18_525 + 5_000 - 1_000 - 2_000);

    // Approval: only by an admin, after October, with the checklist or a reason, and only for the figures on screen.
    expect((await as(hr).post(`/hr/exits/${id}/approve`, { net: 20_525, reason: 'ok then' })).status).toBe(403);
    expect((await approve(id)).body.error).toMatch(/October 2026/);
    expect((await as(owner).post(`/payroll/runs/${oct}/approve`)).status).toBe(200);
    for (const t of x.tasks.slice(1)) await as(hr).patch(`/hr/exits/${id}/tasks/${t.id}`, { done: true });
    expect((await approve(id, {})).body.error).toMatch(/1 checklist item is not done/);
    expect((await as(owner).post(`/hr/exits/${id}/approve`, { net: 1, reason: 'Later' })).status).toBe(409);
    expect((await as(hr).post(`/hr/exits/${id}/letters`, { kind: 'COMBINED', body: 'Too early for this letter' })).status).toBe(409);

    // A November draft holds her slip until the settlement takes that month over.
    const nov = await month('2026-11');
    expect(await codes(nov)).toContain(asha.code);
    const ok = await approve(id, { reason: 'Work handed over by email' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await codes(nov)).toEqual([stays.code]);
    expect((await as(hr).post(`/payroll/runs/${nov}/recalculate`)).body).toMatchObject({ changed: [], missing: [] });
    expect((await as(owner).post(`/payroll/runs/${nov}/approve`)).status).toBe(200);
    expect((await as(hr).get(`/employees/${asha.id}`)).body.status).toBe('RELIEVED');

    // Frozen: later changes do not reach the settlement or the letter.
    const settlement = async () => (await exit(id)).settlement.calc;
    const before = await settlement();
    expect((await as(hr).patch(`/hr/exits/${id}/settlement`, { leaveDays: 9 })).status).toBe(409);
    const draft = await as(hr).post(`/hr/exits/${id}/letter-draft`, { kind: 'COMBINED', work: 'client websites' });
    expect(draft.body.body).toContain('from 10 June 2025 to 20 November 2026');
    expect(draft.body.body).toContain('Team Lead');
    expect(draft.body.body).not.toMatch(/Private reason|₹|30,?000|salary/i);
    const preview = await as(hr).post(`/hr/exits/${id}/letters/preview`, { kind: 'COMBINED', body: draft.body.body });
    expect(preview.headers['content-type']).toBe('application/pdf');
    const issued = await as(hr).post(`/hr/exits/${id}/letters`, { kind: 'COMBINED', body: draft.body.body });
    expect(issued.body.number).toBe('EXP-0001');
    expect((await as(hr).post(`/hr/exits/${id}/letters`, { kind: 'COMBINED', body: draft.body.body })).status).toBe(409);
    // Without the creation time, and in any object order: images are compressed in parallel, so their numbers can swap.
    const strip = (b: Buffer) => b.toString('latin1').replace(/\(D:\d{14}Z\)/g, '').replace(/\/ID \[[^\]]*\]/g, '').replace(/^xref[\s\S]*$/m, '').replace(/\d+ 0 (obj|R)/g, '$1').split('endobj').sort().join('endobj');
    const letter = async () => strip((await binary(as(hr).get(`/hr/letters/${issued.body.id}/pdf`))).body);
    const first = await letter();
    expect(first).toContain('%PDF');
    await as(owner).patch('/payroll/authorization', { hrSignatoryName: 'Someone Else' });
    await as(hr).patch(`/employees/${asha.id}`, { name: 'Asha Changed' });
    expect(await letter()).toBe(first);
    expect(await settlement()).toEqual(before);

    // Correcting: the letter is cancelled first, then the exit reopened.
    expect((await as(owner).post(`/hr/exits/${id}/reopen`, { reason: 'Wrong leave' })).status).toBe(409);
    expect((await as(hr).post(`/hr/letters/${issued.body.id}/cancel`, { reason: 'Wrong leave' })).status).toBe(200);
    expect((await as(hr).post(`/hr/letters/${issued.body.id}/email`)).status).toBe(409);
    expect((await as(hr).post(`/hr/exits/${id}/reopen`, { reason: 'Wrong leave' })).status).toBe(403);
    expect((await as(owner).post(`/hr/exits/${id}/reopen`, { reason: 'Wrong leave' })).status).toBe(200);
    expect((await as(hr).post(`/hr/exits/${id}/withdraw`)).status).toBe(409); // November is locked without her
    expect((await approve(id)).status).toBe(200);
    expect((await as(hr).post(`/hr/exits/${id}/letters`, { kind: 'COMBINED', body: draft.body.body })).body.number).toBe('EXP-0002');
    expect((await as(hr).post(`/hr/exits/${id}/paid`, { paidAt: '2026-11-23', reference: 'UTR1' })).status).toBe(200);
    expect((await as(hr).post(`/hr/exits/${id}/paid`, { paidAt: '2026-11-23' })).status).toBe(409);
    expect((await as(hr).delete(`/employees/${asha.id}`)).status).toBe(409);
  });

  it('does not pay the last month twice when its slip is already approved', async () => {
    const e = await hire('Late Notice', 30_000, { joiningDate: '2025-06-10' });
    const run = (await prisma.payrollRun.findFirstOrThrow({ where: { tenantId: owner.tenantId, month: '2026-11' } })).id;
    expect((await as(owner).post(`/payroll/runs/${run}/reopen`, { reason: 'Add employee' })).status).toBe(200);
    await as(hr).post(`/payroll/runs/${run}/recalculate`);
    expect((await as(owner).post(`/payroll/runs/${run}/approve`)).status).toBe(200);
    const id = await leave(e.id);
    const x = await exit(id);
    expect(x.settlement).toMatchObject({ salarySource: 'PAID', calc: { salary: null, net: 0 } });
    expect(x.settlement.warnings.join()).toMatch(/paid 30 days, but only 20 are due/);
    expect((await approve(id)).status).toBe(200);
    expect((await prisma.employeeExit.findUniqueOrThrow({ where: { id } })).salaryMonth).toBeNull();
  });

  it('can be withdrawn, and an old record can still get a letter', async () => {
    const e = await hire('Changed Mind', 25_000);
    const id = await leave(e.id);
    expect((await as(hr).post(`/hr/exits/${id}/withdraw`)).status).toBe(200);
    expect((await as(hr).get(`/employees/${e.id}`)).body).toMatchObject({ status: 'ACTIVE', lastWorkingDay: null, exit: null });
    expect((await approve(await leave(e.id, '2099-01-01'))).body.error).toMatch(/last working day/);

    const old = await hire('Left Long Ago', 0, { joiningDate: '2020-01-01', status: 'RELIEVED', lastWorkingDay: '2025-06-30' });
    const oldExit = (await as(hr).post(`/employees/${old.id}/exit`, { type: 'RESIGNATION', lastWorkingDay: '2025-06-30' })).body.id;
    expect((await as(hr).get(`/employees/${old.id}`)).body.status).toBe('RELIEVED');
    const x = await exit(oldExit);
    expect(x.settlement).toMatchObject({ salarySource: 'NONE', calc: { net: 0 } });
    expect(x.settlement.warnings.join()).toMatch(/Gratuity/);
    expect((await approve(oldExit)).status).toBe(200);
    expect((await as(hr).post(`/hr/exits/${oldExit}/letters`, { kind: 'EXPERIENCE', body: 'This is to certify the employment.' })).status).toBe(201);
  });

  it('emails slips, settlements and letters only to the employee', async () => {
    const e = await hire('Mail Me', 30_000);
    const nobody = await hire('No Address', 30_000, { personalEmail: null });
    const run = (await prisma.payrollRun.findFirstOrThrow({ where: { tenantId: owner.tenantId, month: '2026-11' } })).id;
    await as(owner).post(`/payroll/runs/${run}/reopen`, { reason: 'More people' });
    await as(hr).post(`/payroll/runs/${run}/recalculate`);
    const slip = async (code: string) => (await as(hr).get(`/payroll/runs/${run}`)).body.payslips.find((s: { employee: { code: string } }) => s.employee.code === code);
    expect((await as(hr).post(`/payroll/payslips/${(await slip(e.code)).id}/email`)).status).toBe(409); // draft
    expect((await as(owner).post(`/payroll/runs/${run}/approve`)).status).toBe(200);
    // An address in the request is ignored.
    const sent = await as(hr).post(`/payroll/payslips/${(await slip(e.code)).id}/email`, { to: 'thief@test.local' });
    expect(sent.body).toEqual({ to: e.personalEmail, smtpConfigured: false });
    await expect.poll(async () => (await slip(e.code)).email?.status).toBe('NOT_CONFIGURED');
    expect((await as(hr).post(`/payroll/payslips/${(await slip(nobody.code)).id}/email`)).status).toBe(400);
    expect((await as(hr).post(`/payroll/runs/${run}/email`)).body.error).toMatch(/not set up/);

    const id = await leave(e.id);
    expect((await as(hr).post(`/hr/exits/${id}/settlement/email`)).status).toBe(409);
    expect((await approve(id)).status).toBe(200);
    expect((await as(hr).post(`/hr/exits/${id}/settlement/email`)).body.to).toBe(e.personalEmail);
    const pdf = await binary(as(hr).get(`/hr/exits/${id}/settlement/pdf`));
    expect(pdf.body.subarray(0, 4).toString()).toBe('%PDF');
    const l = await as(hr).post(`/hr/exits/${id}/letters`, { kind: 'RELIEVING', body: 'You are relieved from your duties.' });
    expect((await as(hr).post(`/hr/letters/${l.body.id}/email`)).body.to).toBe(e.personalEmail);
  });

  it('is closed to other roles and other companies', async () => {
    const list = await as(hr).get('/hr/exits');
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toMatch(/net|gross|Private reason/i);
    const id = list.body[0].id;
    expect((await as(accountant).get('/hr/exits')).status).toBe(403);
    expect((await as(accountant).get(`/hr/exits/${id}/settlement/pdf`)).status).toBe(403);
    expect((await as(other).get(`/hr/exits/${id}`)).status).toBe(404);
    expect((await as(other).post(`/hr/exits/${id}/withdraw`)).status).toBe(404);
    const letter = await prisma.employeeLetter.findFirstOrThrow({ where: { tenantId: owner.tenantId } });
    expect((await as(other).get(`/hr/letters/${letter.id}/pdf`)).status).toBe(404);
    const e = await prisma.employee.findFirstOrThrow({ where: { tenantId: owner.tenantId } });
    expect((await as(other).post(`/employees/${e.id}/exit`, { type: 'OTHER', lastWorkingDay: '2026-11-20' })).status).toBe(404);
  });
});
