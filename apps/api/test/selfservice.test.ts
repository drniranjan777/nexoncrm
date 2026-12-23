import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import sharp from 'sharp';
import type { Express } from 'express';
import { testDbConfigured } from './db.js';

// Employee login, leave, tax declarations, statutory reports and the bank sheet through the HTTP API.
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
  expect(acc.status, JSON.stringify(acc.body)).toBe(200);
  return { cookie: acc.headers['set-cookie'][0].split(';')[0], tenantId: owner.tenantId };
}

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
/** The next working day at least `n` days from now. */
const soon = (n: number) => { const d = new Date(Date.now() + 5.5 * 3_600_000 + n * DAY); if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1); return iso(d); };

describe.skipIf(!run)('employee self-service', () => {
  let owner: Agent, hr: Agent, accountant: Agent, developer: Agent, other: Agent;
  let positionId: string, unpaid: string, casual: string;
  const emailOf = async (ag: Agent) => (await as(ag).get('/auth/me')).body.email as string;
  const hire = async (name: string, gross: number, extra: object = {}, ag = hr, position = positionId) => {
    const e = await as(ag).post('/employees', { name, mobile: '9876543210', gender: 'MALE', joiningDate: '2025-06-10', positionId: position, personalEmail: mail('emp'), bankAccount: '001234567890', bankIfsc: 'HDFC0001234', bankName: 'HDFC Bank', uan: '100200300400', esiNumber: '3100000001', pan: 'ABCDE1234F', ...extra });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    if (gross) expect((await as(ag).post(`/employees/${e.body.id}/salary`, { effectiveFrom: '2025-06', gross })).status).toBe(201);
    return e.body as { id: string; code: string; personalEmail: string };
  };
  const invite = async (id: string, ag = hr) => {
    const r = await as(ag).post(`/employees/${id}/login`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return new URL(r.body.inviteLink).searchParams.get('token')!;
  };
  const accept = async (token: string, tenantId: string, cookie?: string): Promise<Agent & { me: { memberships: { employeeId: string | null; role: { key: string } }[] } }> => {
    const r = request(app).post(`/api/v1/auth/invitations/${token}/accept`).set(H);
    const acc = await (cookie ? r.set('Cookie', cookie).send({}) : r.send({ name: 'Employee', password: PASSWORD }));
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    return { cookie: cookie ?? acc.headers['set-cookie'][0].split(';')[0], tenantId, me: acc.body };
  };
  const login = async (id: string) => accept(await invite(id), owner.tenantId);
  const month = async (m: string) => (await as(hr).post('/payroll/runs', { month: m })).body.id as string;
  const slipOf = async (runId: string, code: string) => (await as(hr).get(`/payroll/runs/${runId}`)).body.payslips.find((s: { employee: { code: string } }) => s.employee.code === code);

  beforeAll(async () => {
    app = (await import('../src/app.js')).createApp();
    prisma = (await import('../src/lib/db.js')).prisma;
    await prisma.plan.upsert({ where: { code: 'starter' }, create: { code: 'starter', name: 'Starter', maxUsers: 20, modules: [] }, update: {} });
    [owner, other] = [await register('Self A'), await register('Self B')];
    [hr, accountant, developer] = [await member(owner, 'hr'), await member(owner, 'accountant'), await member(owner, 'developer')];
    positionId = (await as(hr).get('/hr/positions')).body.positions.find((x: { title: string }) => x.title === 'Web Developer').id;
    unpaid = (await as(hr).get('/hr/leave/settings')).body.types[0].id;
    casual = (await as(hr).post('/hr/leave/types', { name: 'Casual leave', paid: true, daysPerYear: 6 })).body.id;
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it('shows an employee their own record and nothing else', async () => {
    const [asha, ravi] = [await hire('Asha Rao', 30_000), await hire('Ravi Joshi', 40_000)];
    const seats = (await as(owner).get('/subscription')).body;
    const me = await login(asha.id);
    expect(me.me.memberships[0]).toMatchObject({ employeeId: asha.id, role: { key: 'employee' } });
    expect((await as(owner).get('/subscription')).body.usage).toEqual(seats.usage);
    expect((await as(hr).get(`/employees/${asha.id}/login`)).body).toMatchObject({ status: 'ACTIVE', role: null });

    const run = await month('2026-10');
    const mine = await slipOf(run, asha.code), his = await slipOf(run, ravi.code);
    // A draft is not visible to the employee.
    expect((await as(me).get('/my-hr/payslips')).body).toEqual([]);
    expect((await as(me).get(`/my-hr/payslips/${mine.id}/pdf`)).status).toBe(404);
    expect((await as(owner).post(`/payroll/runs/${run}/approve`)).status).toBe(200);
    const list = await as(me).get('/my-hr/payslips');
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ id: mine.id, month: '2026-10', calc: { net: 27_887 } });
    expect(list.body[0].calc.cost).toBeUndefined();
    expect((await as(me).get(`/my-hr/payslips/${mine.id}/pdf`)).headers['content-type']).toBe('application/pdf');
    expect((await as(me).get(`/my-hr/payslips/${his.id}/pdf`)).status).toBe(404);

    const profile = await as(me).get('/my-hr');
    expect(profile.body).toMatchObject({ code: asha.code, name: 'Asha Rao' });
    expect(profile.body.bankAccount).toMatch(/^•+7890$/);
    expect(JSON.stringify(profile.body)).not.toMatch(/001234567890|100200300400|ABCDE1234F/);

    // Every staff area is closed.
    for (const url of ['/employees', `/employees/${asha.id}`, `/employees/${asha.id}/salary`, `/employees/${asha.id}/tax`, `/employees/${asha.id}/login`, '/payroll/runs', `/payroll/runs/${run}`, `/payroll/payslips/${mine.id}/pdf`, '/payroll/reports/2026-10', '/payroll/reports/2026-10/pf', '/payroll/reports/2026-10/bank-sheet', '/hr/exits', '/hr/leave/requests', '/hr/leave/settings', '/customers', '/invoices', '/files', '/members', '/members/options', '/settings/company', '/audit-logs', '/dashboard', '/projects', '/tickets', '/finance/meta', '/portal/invoices']) {
      expect([403, 404], url).toContain((await as(me).get(url)).status);
    }
    expect((await as(me).post(`/hr/leave/requests`, {})).status).toBe(403);
    expect((await as(me).post('/auth/organizations', { name: 'My Own Company' })).status).toBe(403);
    expect((await as(me).get('/search?q=Ravi')).body).toEqual([]);

    // Each view and download is in the audit log, without amounts.
    const log = await prisma.auditLog.findMany({ where: { tenantId: owner.tenantId, action: { startsWith: 'self.' } } });
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['self.view_salary', 'self.payslip_download']));
    expect(JSON.stringify(log.map((l) => l.meta))).not.toMatch(/27887|30000/);

    // Another workspace: no access with this account, and its HR cannot reach this employee.
    expect((await as(me, other.tenantId).get('/my-hr')).status).toBe(403);
    expect((await as(other).post(`/employees/${asha.id}/login`)).status).toBe(404);
    expect((await as(other).get('/payroll/reports/2026-10')).body).toMatchObject({ status: null, totals: null });

    // Taking the login away ends access at once; the record stays.
    expect((await as(hr).delete(`/employees/${asha.id}/login`)).status).toBe(200);
    expect((await as(me).get('/my-hr')).status).toBe(403);
    expect((await as(hr).get(`/employees/${asha.id}`)).body.name).toBe('Asha Rao');
  });

  it('adds My HR to a staff member without touching their role, and guards who can invite', async () => {
    const dev = await hire('Dev Staff', 50_000, { personalEmail: await emailOf(developer) });
    expect((await as(developer).get('/my-hr')).status).toBe(404);
    const linked = await accept(await invite(dev.id), owner.tenantId, developer.cookie);
    expect(linked.me.memberships[0]).toMatchObject({ employeeId: dev.id, role: { key: 'developer' } });
    expect((await as(developer).get('/my-hr')).body.name).toBe('Dev Staff');
    expect((await as(hr).post(`/employees/${dev.id}/login`)).status).toBe(409);
    // Removing the link leaves the staff account alone.
    await as(hr).delete(`/employees/${dev.id}/login`);
    expect((await as(developer).get('/my-hr')).status).toBe(404);
    expect((await as(developer).get('/tasks')).status).toBe(200);

    // Someone who may edit employees but not see salaries cannot send a login to an address they typed.
    const role = await as(owner).post('/roles', { name: 'Records clerk', permissions: ['employees.read', 'employees.manage'] });
    const inv = await as(owner).post('/invitations', { email: mail('clerk'), roleId: role.body.id });
    const clerk = await request(app).post(`/api/v1/auth/invitations/${new URL(inv.body.inviteLink).searchParams.get('token')}/accept`).set(H).send({ name: 'Clerk', password: PASSWORD });
    expect((await as({ cookie: clerk.headers['set-cookie'][0].split(';')[0], tenantId: owner.tenantId }).post(`/employees/${dev.id}/login`)).status).toBe(403);

    // The employee role cannot be handed out or widened from user settings.
    const employeeRole = (await as(owner).get('/roles')).body.roles.find((r: { key: string }) => r.key === 'employee');
    expect(employeeRole.permissions).toEqual([]);
    expect((await as(owner).post('/invitations', { email: mail('x'), roleId: employeeRole.id })).status).toBe(400);
    expect((await as(owner).patch(`/roles/${employeeRole.id}`, { permissions: ['payroll.read'] })).status).toBe(400);
  });

  it('brings a disabled member back only as an employee', async () => {
    const co = await register('Self Return');
    const exAdmin = await member(co, 'admin');
    const email = await emailOf(exAdmin);
    const m = (await as(co).get('/members')).body.members.find((x: { user: { email: string } }) => x.user.email === email);
    await as(co).patch(`/members/${m.id}`, { status: 'DISABLED' });
    const e = await hire('Old Admin', 0, { personalEmail: email }, co, (await as(co).get('/hr/positions')).body.positions[0].id);
    const back = await accept(await invite(e.id, co), co.tenantId, exAdmin.cookie);
    expect(back.me.memberships[0].role.key).toBe('employee');
    expect((await as(back).get('/members')).status).toBe(403);
  });

  it('runs leave from request to salary', async () => {
    const boss = await hire('Meera Boss', 60_000);
    const emp = await hire('Kiran Leave', 30_000, { managerId: boss.id });
    const outsider = await hire('Other Person', 20_000);
    const [me, lead, stranger] = [await login(emp.id), await login(boss.id), await login(outsider.id)];

    // Balance: 6 a year, half days, no overlap, no more than is left.
    const d1 = soon(7);
    const year = Number(d1.slice(0, 4));
    const left = async () => (await as(me).get(`/my-hr/leave?year=${year}`)).body.balances.find((b: { typeId: string }) => b.typeId === casual).left;
    const a = await as(me).post('/my-hr/leave', { typeId: casual, from: d1, to: d1, halfDay: true, reason: 'Bank work' });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(await left()).toBe(5.5);
    expect((await as(me).post('/my-hr/leave', { typeId: casual, from: d1, to: d1 })).status).toBe(409);
    const f = soon(15), t = iso(new Date(new Date(f).getTime() + 12 * DAY));
    if (t.slice(0, 4) === f.slice(0, 4)) expect((await as(me).post('/my-hr/leave', { typeId: casual, from: f, to: t })).body.error).toMatch(/day.? left/);

    // Only their manager (or HR) decides, never a colleague or the employee.
    expect((await as(stranger).post(`/my-hr/team/${a.body.id}/decide`, { approve: true })).status).toBe(404);
    expect((await as(me).post(`/my-hr/team/${a.body.id}/decide`, { approve: true })).status).toBe(404);
    expect((await as(stranger).post(`/my-hr/leave/${a.body.id}/cancel`)).status).toBe(404);
    expect((await as(lead).get('/my-hr/team')).body).toHaveLength(1);
    expect((await as(lead).post(`/my-hr/team/${a.body.id}/decide`, { approve: false })).status).toBe(400);
    expect((await as(lead).post(`/my-hr/team/${a.body.id}/decide`, { approve: true })).status).toBe(200);
    expect((await as(lead).post(`/my-hr/team/${a.body.id}/decide`, { approve: true })).status).toBe(409);
    expect((await as(me).get('/notifications')).body.items[0].title).toBe('Your leave was approved');
    expect((await as(me).post(`/my-hr/leave/${a.body.id}/cancel`)).status).toBe(200);
    expect(await left()).toBe(6);
    expect((await as(hr).put(`/hr/leave/balances/${emp.id}`, { typeId: casual, year, days: 2.5, note: 'Carried forward' })).status).toBe(200);
    expect(await left()).toBe(8.5);

    // Unpaid leave reaches the draft and adds to what HR typed. 6 to 10 November 2026: Friday to Tuesday, Sunday off.
    const nov = await month('2026-11');
    const full = await slipOf(nov, emp.code);
    expect((await as(hr).patch(`/payroll/payslips/${full.id}`, { lopDays: 1 })).status).toBe(200);
    const u = await as(hr).post('/hr/leave/requests', { employeeId: emp.id, typeId: unpaid, from: '2026-11-06', to: '2026-11-10' });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    expect((await as(owner).post(`/payroll/runs/${nov}/approve`)).body.error).toMatch(/Kiran Leave/);
    const cut = await slipOf(nov, emp.code);
    expect(cut).toMatchObject({ lopDays: '1', leaveDays: '4', calc: { lopDays: 5, paidDays: 25, earnings: { gross: 25_000 } } });
    expect((await as(owner).post(`/payroll/runs/${nov}/approve`)).status).toBe(200);

    // Locked salary: unpaid leave in it can neither appear nor disappear; paid leave still can.
    expect((await as(hr).post(`/hr/leave/requests/${u.body.id}/cancel`)).status).toBe(409);
    expect((await as(hr).post('/hr/leave/requests', { employeeId: emp.id, typeId: unpaid, from: '2026-11-20', to: '2026-11-20' })).status).toBe(409);
    expect((await as(hr).post('/hr/leave/requests', { employeeId: emp.id, typeId: casual, from: '2026-11-20', to: '2026-11-20' })).status).toBe(201);
    expect((await as(other).post(`/hr/leave/requests/${u.body.id}/cancel`)).status).toBe(404);
    expect((await as(other).post('/hr/leave/requests', { employeeId: emp.id, typeId: unpaid, from: '2026-11-25', to: '2026-11-25' })).status).toBe(400);
  });

  it('lets only one of two simultaneous requests use the last days', async () => {
    const e = await hire('Race Person', 0);
    const me = await login(e.id);
    const from = `${new Date().getUTCFullYear() + 1}-01-04`;
    const to = `${new Date().getUTCFullYear() + 1}-01-08`;
    const rs = await Promise.all([1, 2].map(() => as(me).post('/my-hr/leave', { typeId: casual, from, to })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('uses the old regime only after HR accepts the declaration', async () => {
    const e = await hire('Tax Person', 0);
    const me = await login(e.id);
    const dec = { regime: 'OLD', rent: 240_000, metro: true, section80C: 150_000, section80D: 25_000 };
    expect((await as(me).put('/my-hr/tax', dec)).status).toBe(200);
    const seen = await as(hr).get(`/employees/${e.id}/tax`);
    expect(seen.body).toMatchObject({ accepted: null, submitted: { regime: 'OLD', rent: 240_000 } });
    expect((await as(accountant).get(`/employees/${e.id}/tax`)).status).toBe(403);
    expect((await as(hr).put(`/employees/${e.id}/tax`, { accept: false })).status).toBe(400);
    expect((await as(hr).put(`/employees/${e.id}/tax`, { accept: true, declaration: { ...dec, rent: 200_000 } })).status).toBe(200);
    expect((await as(me).get('/my-hr/tax')).body).toMatchObject({ submittedAt: null, accepted: { rent: 200_000 } });
  });

  it('adds the month reports up to the locked payroll, settlements included', async () => {
    const co = await register('Self Reports');
    const pos = (await as(co).get('/hr/positions')).body.positions[0].id;
    const people = [await hire('One', 20_000, {}, co, pos), await hire('Two', 50_000, { uan: null }, co, pos), await hire('Three', 150_000, { bankIfsc: null }, co, pos), await hire('Four', 30_000, {}, co, pos)];
    const three = await as(co).put(`/employees/${people[2].id}/tax`, { accept: true, declaration: { regime: 'OLD', rent: 0, section80C: 150_000 } });
    expect(three.status, JSON.stringify(three.body)).toBe(200);
    // Four leaves on 20 November: that salary is paid by the settlement.
    const x = (await as(co).post(`/employees/${people[3].id}/exit`, { type: 'RESIGNATION', lastWorkingDay: '2026-11-20' })).body.id;
    const net = (await as(co).get(`/hr/exits/${x}`)).body.settlement.calc.net;
    expect((await as(co).post(`/hr/exits/${x}/approve`, { net, reason: 'Checked' })).status).toBe(200);
    const id = (await as(co).post('/payroll/runs', { month: '2026-11' })).body.id;
    expect((await as(co).get('/payroll/reports/2026-11')).body.totals).toBeNull();
    expect((await as(co).get('/payroll/reports/2026-11/pf')).status).toBe(409);
    await as(co).post(`/payroll/runs/${id}/approve`);

    const r = (await as(co).get('/payroll/reports/2026-11')).body;
    const slips = (await as(co).get(`/payroll/runs/${id}`)).body.payslips as { calc: { deductions: Record<string, number>; tax?: { regime: string } }; totalDeductions: string; netPay: string }[];
    const salary = (await as(co).get(`/hr/exits/${x}`)).body.settlement.calc.salary;
    const all = [...slips.map((s) => s.calc), salary];
    const add = (k: string) => all.reduce((n, c) => n + c.deductions[k], 0);
    expect(r.totals).toMatchObject({ employees: 4, settlements: 1, pf: { members: 4, employee: add('pf') }, esi: { employee: add('esi') }, pt: { total: add('pt') }, tds: { total: add('tds') }, deductions: add('total') });
    expect(r.totals.esi.employee).toBeGreaterThan(0);
    expect(r.rows.tds.find((t: { name: string }) => t.name === 'Three').regime).toBe('Old');
    expect(r.totals.net).toBe(slips.reduce((n, s) => n + Number(s.netPay), 0) + salary.net);
    expect(r.rows.pt.reduce((n: number, p: { tax: number }) => n + p.tax, 0)).toBe(r.totals.pt.total);

    // Bank sheet: the payroll only, whole account numbers in the file, masked on screen.
    expect(r.bank.map((b: { account: string }) => b.account)).toEqual(Array(3).fill(expect.stringMatching(/^•+7890$/)));
    expect(r.bank.reduce((n: number, b: { amount: number }) => n + b.amount, 0)).toBe(slips.reduce((n, s) => n + Number(s.netPay), 0));
    const sheet = (await binary(as(co).get('/payroll/reports/2026-11/bank-sheet'))).body.toString('utf8') as string;
    expect(sheet.match(/001234567890/g)).toHaveLength(2); // Three has no IFSC
    for (const kind of ['pf', 'esi', 'pt', 'tds']) expect((await binary(as(co).get(`/payroll/reports/2026-11/${kind}`))).body.subarray(0, 2).toString()).toBe('PK');
    expect((await as(co).get('/payroll/reports/2026-11/pf-ecr')).body.error).toMatch(/Two/);
    expect((await as(co).get('/payroll/reports/2026-11/other')).status).toBe(404);

    // Four sees the settlement in My HR and can no longer ask for leave.
    const token = await invite(people[3].id, co);
    const four = await accept(token, co.tenantId);
    expect((await as(four).get('/my-hr/documents')).body.settlement.id).toBe(x);
    expect((await as(four).get('/my-hr/settlement/pdf')).headers['content-type']).toBe('application/pdf');
    expect((await as(four).post('/my-hr/leave', { typeId: 'x', from: '2026-11-10', to: '2026-11-10' })).status).toBe(403);
  });

  it('shows an accountant totals only', async () => {
    const r = await as(accountant).get('/payroll/reports/2026-10');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rows: null, bank: null });
    expect(r.body.totals.pf.total).toBeGreaterThan(0);
    for (const k of ['pf', 'bank-sheet', 'pf-ecr']) expect((await as(accountant).get(`/payroll/reports/2026-10/${k}`)).status).toBe(403);
  });
});
