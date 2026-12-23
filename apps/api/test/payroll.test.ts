import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import sharp from 'sharp';
import type { Express } from 'express';
import { addMonths, monthOf } from '../src/lib/payroll.js';
import { testDbConfigured } from './db.js';

// Employees, salaries, the monthly payroll and salary slips through the HTTP API.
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

const M1 = '2026-10', M2 = '2026-11';

describe.skipIf(!run)('payroll', () => {
  let owner: Agent, hr: Agent, accountant: Agent, developer: Agent, auditor: Agent, other: Agent;
  let positionId: string;
  const person = (name: string, extra: object = {}) => ({ name, mobile: '+91 98765 43210', gender: 'MALE', joiningDate: '2025-06-10', positionId, ...extra });
  const hire = async (name: string, gross: number, extra: object = {}) => {
    const e = await as(hr).post('/employees', person(name, extra));
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    const joined = (extra as { joiningDate?: string }).joiningDate ?? '2025-06-10';
    if (gross) expect((await as(hr).post(`/employees/${e.body.id}/salary`, { effectiveFrom: joined.slice(0, 7), gross })).status).toBe(201);
    return e.body as { id: string; code: string };
  };

  beforeAll(async () => {
    app = (await import('../src/app.js')).createApp();
    prisma = (await import('../src/lib/db.js')).prisma;
    await prisma.plan.upsert({ where: { code: 'starter' }, create: { code: 'starter', name: 'Starter', maxUsers: 20, modules: [] }, update: {} });
    [owner, other] = [await register('Payroll A'), await register('Payroll B')];
    [hr, accountant, developer, auditor] = [await member(owner, 'hr'), await member(owner, 'accountant'), await member(owner, 'developer'), await member(owner, 'auditor')];
    const p = await as(hr).get('/hr/positions');
    expect(p.body.positions.length).toBeGreaterThan(10);
    positionId = p.body.positions.find((x: { title: string }) => x.title === 'Web Developer').id;
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it('numbers employees automatically, accepts typed numbers and never repeats one', async () => {
    const typed = await as(hr).post('/employees', person('Typed Number', { code: 'EMP-0001' }));
    expect(typed.body.code).toBe('EMP-0001');
    const auto = await as(hr).post('/employees', person('Auto Number'));
    expect(auto.body.code).toBe('EMP-0002');
    expect((await as(hr).post('/employees', person('Clash', { code: 'emp-0002' }))).status).toBe(409);
    for (const e of [typed, auto]) expect((await as(hr).delete(`/employees/${e.body.id}`)).status).toBe(200);
  });

  it('validates details and masks private numbers', async () => {
    const bad = await as(hr).post('/employees', person('Bad', { pan: 'XYZ', bankIfsc: 'HDFC', joiningDate: '2026-02-30' }));
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.details.fieldErrors).sort()).toEqual(['bankIfsc', 'joiningDate', 'pan']);
    expect((await as(hr).post('/employees', person('Left', { status: 'RELIEVED' }))).status).toBe(400);
    const e = await as(hr).post('/employees', person('Private', { pan: 'abcde1234f', bankAccount: '5020 0012 3456 78', bankIfsc: 'hdfc0001234' }));
    expect(e.body.pan).toBe('••••••234F');
    expect(e.body.bankAccount).toMatch(/^•+5678$/);
    expect((await as(hr).get(`/employees/${e.body.id}/private`)).body).toMatchObject({ pan: 'ABCDE1234F', bankAccount: '50200012345678' });
    // Saving other fields leaves the hidden numbers alone.
    await as(hr).patch(`/employees/${e.body.id}`, { city: 'Pune' });
    expect((await as(hr).get(`/employees/${e.body.id}/private`)).body.pan).toBe('ABCDE1234F');
    await as(hr).delete(`/employees/${e.body.id}`);
  });

  it('keeps the position history', async () => {
    const e = await hire('Promoted', 0);
    const lead = (await as(hr).get('/hr/positions')).body.positions.find((x: { title: string }) => x.title === 'Team Lead').id;
    expect((await as(hr).patch(`/employees/${e.id}`, { positionId: lead, positionFrom: '2026-11-01' })).status).toBe(200);
    const full = await as(hr).get(`/employees/${e.id}`);
    expect(full.body.positionHistory.map((x: { title: string }) => x.title)).toEqual(['Team Lead', 'Web Developer']);
    expect(JSON.stringify(full.body)).not.toMatch(/gross/i);
    await as(hr).delete(`/employees/${e.id}`);
  });

  it('runs a month: draft, changes, approval, lock, slip, payment', async () => {
    const asha = await hire('Asha Rao', 30_000);
    const ravi = await hire('Ravi Joshi', 120_000, { pan: 'ABCDE1234F' });
    const half = await hire('Mid Joiner', 31_000, { joiningDate: '2026-10-17' });
    const noSalary = await hire('No Salary', 0);

    const png = (r: number) => sharp({ create: { width: 200, height: 100, channels: 4, background: { r, g: 60, b: 120, alpha: 0.5 } } }).png().toBuffer();
    expect((await upload(hr, '/payroll/authorization/signature', await png(10))).status).toBe(403); // HR prepares; an admin sets the signature
    expect((await upload(owner, '/payroll/authorization/signature', await png(10))).status).toBe(201);
    await as(owner).patch('/payroll/authorization', { hrSignatoryName: 'Neha HR', hrSignatoryDesignation: 'HR Manager' });

    const created = await as(hr).post('/payroll/runs', { month: M1 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await as(hr).post('/payroll/runs', { month: M1 })).status).toBe(409);
    const id = created.body.id;
    const get = async () => (await as(hr).get(`/payroll/runs/${id}`)).body;
    let r = await get();
    const slip = (e: { code: string }) => r.payslips.find((s: { employee: { code: string } }) => s.employee.code === e.code);
    expect(r.missing.map((m: { code: string }) => m.code)).toEqual([noSalary.code]);
    expect(Number(slip(asha).netPay)).toBe(27_887);
    expect(Number(slip(ravi).netPay)).toBe(109_455);
    expect(slip(half).calc).toMatchObject({ paidDays: 15, earnings: { gross: 15_000 } });

    // Changes by HR recalculate only that slip.
    const changed = await as(hr).patch(`/payroll/payslips/${slip(asha).id}`, { bonus: 2_000, advance: 1_000, otherDeductionLabel: 'Laptop', otherDeduction: 500 });
    expect(Number(changed.body.netPay)).toBe(27_887 + 2_000 - 1_500);
    expect((await as(hr).patch(`/payroll/payslips/${slip(asha).id}`, { lopDays: 0.3 })).status).toBe(400);
    expect((await as(hr).patch(`/payroll/payslips/${slip(asha).id}`, { lopDays: 32 })).status).toBe(400);

    expect((await as(hr).post(`/payroll/runs/${id}/approve`)).status).toBe(403);
    expect((await as(hr).get(`/payroll/runs/${id}/payslips.zip`)).status).toBe(409);

    // A salary changed after the draft: approval stops and shows the new figures first.
    await as(hr).post(`/employees/${half.id}/salary`, { effectiveFrom: M1, gross: 62_000 });
    const stale = await as(owner).post(`/payroll/runs/${id}/approve`);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatch(/Mid Joiner/);
    r = await get();
    expect(slip(half).calc.earnings.gross).toBe(30_000);
    expect((await as(owner).post(`/payroll/runs/${id}/approve`)).status).toBe(200);

    // Locked: nothing can change it.
    r = await get();
    const before = JSON.stringify(slip(asha).calc);
    expect((await as(hr).patch(`/payroll/payslips/${slip(asha).id}`, { bonus: 9 })).status).toBe(409);
    expect((await as(hr).post(`/payroll/runs/${id}/recalculate`)).status).toBe(409);
    expect((await as(hr).delete(`/payroll/runs/${id}`)).status).toBe(409);
    expect((await as(hr).post(`/employees/${asha.id}/salary`, { effectiveFrom: M1, gross: 50_000 })).status).toBe(409);
    expect((await as(hr).delete(`/employees/${asha.id}`)).status).toBe(409);
    expect((await as(owner).put('/payroll/rules', { effectiveFrom: M1, rules: (await as(owner).get('/payroll/rules')).body.current })).status).toBe(409);

    const pdf = () => binary(as(hr).get(`/payroll/payslips/${slip(asha).id}/pdf`));
    const first = await pdf();
    expect(first.headers['content-type']).toBe('application/pdf');
    expect(first.headers['content-disposition']).toBe(`inline; filename="Salary-Slip-${asha.code}-${M1}.pdf"`);
    // New HR signature, employee name and company name: the issued slip keeps the originals.
    await upload(owner, '/payroll/authorization/signature', await png(250));
    await as(owner).patch('/payroll/authorization', { hrSignatoryName: 'Someone Else' });
    await as(hr).patch(`/employees/${asha.id}`, { name: 'Asha Renamed' });
    const stored = await prisma.payrollRun.findUniqueOrThrow({ where: { id }, include: { payslips: { where: { employeeId: asha.id } } } });
    expect(stored.authorization).toMatchObject({ signatoryName: 'Neha HR' });
    expect(stored.payslips[0].employeeSnapshot).toMatchObject({ name: 'Asha Rao' });
    // Without the creation time, and in any object order: images are compressed in parallel, so their numbers can swap.
    const strip = (b: Buffer) => b.toString('latin1').replace(/\(D:\d{14}Z\)/g, '').replace(/\/ID \[[^\]]*\]/g, '').replace(/^xref[\s\S]*$/m, '').replace(/\d+ 0 (obj|R)/g, '$1').split('endobj').sort().join('endobj');
    expect(strip((await pdf()).body)).toBe(strip(first.body));
    r = await get();
    expect(JSON.stringify(slip(asha).calc)).toBe(before);

    const zip = await binary(as(hr).get(`/payroll/runs/${id}/payslips.zip`));
    expect(zip.status).toBe(200);
    expect(zip.body.readUInt16LE(zip.body.length - 12)).toBe(3);
    const csv = await as(hr).get(`/payroll/runs/${id}/register`);
    expect(csv.text.split('\n')).toHaveLength(4);

    expect((await as(hr).post(`/payroll/runs/${id}/paid`, { paidAt: '2026-11-05', reference: 'NEFT-1' })).status).toBe(200);
    expect((await as(hr).post(`/payroll/runs/${id}/paid`, { paidAt: '2026-11-05' })).status).toBe(409);

    // Next month: compares with the last one, and TDS carries on from what was already taken.
    const next = (await as(hr).post('/payroll/runs', { month: M2 })).body.id;
    const n = (await as(hr).get(`/payroll/runs/${next}`)).body;
    const ns = (e: { code: string }) => n.payslips.find((s: { employee: { code: string } }) => s.employee.code === e.code);
    expect(ns(ravi).calc.deductions.tds).toBe(7_345);
    expect(ns(ravi).previousNet).toBe(109_455);
    expect(ns(asha).employee.name).toBe('Asha Renamed');
    expect(ns(asha).calc.earnings.bonus).toBe(0);

    // Reopening needs a reason, and is refused once a later month is locked.
    expect((await as(hr).post(`/payroll/runs/${id}/reopen`, { reason: 'Wrong bonus' })).status).toBe(403);
    expect((await as(owner).post(`/payroll/runs/${id}/reopen`, { reason: '' })).status).toBe(400);
    expect((await as(owner).post(`/payroll/runs/${id}/reopen`, { reason: 'Wrong bonus' })).status).toBe(200);
    expect((await as(owner).post(`/payroll/runs/${next}/approve`)).status).toBe(409); // October is a draft again
    expect((await as(owner).post(`/payroll/runs/${id}/approve`)).status).toBe(200);
    const second = await as(owner).post(`/payroll/runs/${next}/approve`);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect((await as(owner).post(`/payroll/runs/${id}/reopen`, { reason: 'Too late' })).status).toBe(409);
  });

  it('will not approve a slip that pays less than zero', async () => {
    const t = await register('Payroll C');
    const pos = (await as(t).get('/hr/positions')).body.positions[0].id;
    const e = (await as(t).post('/employees', { name: 'One Person', mobile: '9876543210', joiningDate: '2026-10-01', positionId: pos })).body;
    expect((await as(t).post('/payroll/runs', { month: M1 })).status).toBe(400); // no salary yet
    await as(t).post(`/employees/${e.id}/salary`, { effectiveFrom: M1, gross: 10_000 });
    const id = (await as(t).post('/payroll/runs', { month: M1 })).body.id;
    const s = (await as(t).get(`/payroll/runs/${id}`)).body.payslips[0];
    await as(t).patch(`/payroll/payslips/${s.id}`, { advance: 50_000 });
    expect((await as(t).post(`/payroll/runs/${id}/approve`)).status).toBe(400);
    expect((await as(t).post('/payroll/runs', { month: addMonths(monthOf(new Date()), 2) })).status).toBe(400);

    // Settings: PF off from this month changes the draft once it is recalculated.
    const { current } = (await as(t).get('/payroll/rules')).body;
    expect((await as(t).put('/payroll/rules', { effectiveFrom: M1, rules: { ...current, pf: { ...current.pf, enabled: false } } })).status).toBe(200);
    expect((await as(t).put('/payroll/rules', { effectiveFrom: M1, rules: { ...current, tds: { ...current.tds, slabs: [{ upTo: 5, pct: 1 }, { upTo: 4, pct: 1 }] } } })).status).toBe(400);
    expect((await as(t).post(`/payroll/runs/${id}/recalculate`)).body.changed).toEqual(['One Person']);
    expect((await as(t).get(`/payroll/runs/${id}`)).body.payslips[0].calc.deductions.pf).toBe(0);
  });

  it('applies settings to past months, and keeps the PF ceiling each month had', async () => {
    const t = await register('Payroll Past');
    const pos = (await as(t).get('/hr/positions')).body.positions[0].id;
    for (const [name, gender] of [['Asha', 'FEMALE'], ['Ravi', 'MALE']]) {
      const e = (await as(t).post('/employees', { name, gender, mobile: '9876543210', joiningDate: '2026-09-01', positionId: pos, workStateCode: '36' })).body;
      await as(t).post(`/employees/${e.id}/salary`, { effectiveFrom: '2026-09', gross: 60_000 });
    }
    const months = ['2026-09', M1, M2];
    const ids: string[] = [];
    for (const month of months) ids.push((await as(t).post('/payroll/runs', { month })).body.id);
    const { current, earliestChange } = (await as(t).get('/payroll/rules')).body;
    expect(earliestChange).toBe('2026-04');
    const slab = [{ upTo: null, amount: 250 }];
    expect((await as(t).put('/payroll/rules', { effectiveFrom: '2026-09', rules: { ...current, pt: { enabled: true, states: { 36: { male: slab, female: slab } } } } })).status).toBe(200);
    for (const [i, pf] of [1800, 3000, 3000].entries()) {
      expect((await as(t).post(`/payroll/runs/${ids[i]}/recalculate`)).body.changed).toHaveLength(2);
      for (const s of (await as(t).get(`/payroll/runs/${ids[i]}`)).body.payslips) expect(s.calc.deductions).toMatchObject({ pt: 250, pf });
    }
    // Once September is approved, changes start in October.
    expect((await as(t).post(`/payroll/runs/${ids[0]}/approve`)).status).toBe(200);
    expect((await as(t).get('/payroll/rules')).body.earliestChange).toBe(M1);
  });

  it('shows salaries only to the roles that may see them', async () => {
    const e = (await as(hr).get('/employees')).body.items[0];
    const runId = (await as(hr).get('/payroll/runs')).body.runs[0].id;
    const urls = [`/employees/${e.id}/salary`, `/payroll/runs/${runId}`, `/payroll/runs/${runId}/register`, `/payroll/runs/${runId}/payslips.zip`, '/payroll/rules'];
    for (const ag of [accountant, developer, auditor]) for (const u of urls) expect((await as(ag).get(u)).status, u).toBe(403);
    for (const ag of [accountant, developer, auditor]) expect((await as(ag).get('/employees')).status).toBe(403);
    // The accountant sees monthly totals only.
    const totals = await as(accountant).get('/payroll/runs');
    expect(totals.status).toBe(200);
    expect(totals.body.runs[0].net).toBeGreaterThan(0);
    expect((await as(developer).get('/payroll/runs')).status).toBe(403);
    // The audit log records the work without any amounts.
    const log = await as(auditor).get('/audit-logs?action=payroll&pageSize=200');
    expect(log.body.items.length).toBeGreaterThan(10);
    expect(JSON.stringify(log.body.items.map((x: { meta: object }) => x.meta))).not.toMatch(/27887|30000|120000|109455|gross"/);
  });

  it('keeps employee documents with the people who maintain records', async () => {
    const e = (await as(hr).get('/employees')).body.items[0];
    const up = await request(app).post('/api/v1/files').set(H).set('Cookie', hr.cookie).set('x-tenant-id', hr.tenantId).field('entityType', 'employee').field('entityId', e.id)
      .attach('files', await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).png().toBuffer(), { filename: 'aadhaar.png', contentType: 'image/png' });
    expect(up.status).toBe(201);
    const id = up.body[0].id;
    expect((await as(developer).get(`/files/${id}/download`)).status).toBe(403);
    expect((await as(auditor).get('/files?pageSize=200')).body.items.some((f: { id: string }) => f.id === id)).toBe(false);
    expect((await as(hr).get(`/files/${id}/download`)).status).toBe(200);
  });

  it('keeps every workspace to its own records', async () => {
    const e = (await as(hr).get('/employees')).body.items[0];
    const runId = (await as(hr).get('/payroll/runs')).body.runs[0].id;
    const slipId = (await as(hr).get(`/payroll/runs/${runId}`)).body.payslips[0].id;
    expect((await as(other, owner.tenantId).get('/employees')).status).toBe(403);
    for (const u of [`/employees/${e.id}`, `/employees/${e.id}/private`, `/employees/${e.id}/salary`, `/payroll/runs/${runId}`, `/payroll/payslips/${slipId}/pdf`]) expect((await as(other).get(u)).status, u).toBe(404);
    expect((await as(other).post(`/payroll/runs/${runId}/reopen`, { reason: 'not mine' })).status).toBe(404);
    expect((await as(other).patch(`/payroll/payslips/${slipId}`, { bonus: 1 })).status).toBe(404);
    expect((await as(other).post('/employees', person('Borrowed position'))).status).toBe(400);
  });

  it('imports employees with their salary and reports the rows it skipped', async () => {
    const csv = ['Employee Number,Name,Mobile,Designation,Department,Joining Date,Gross Salary,Gender',
      'OLD-7,Import One,9876500001,Video Editor,Media,05/08/2024,"₹ 25,000",F', 'OLD-7,Repeat,9876500002,Web Developer,,2024-08-05,1000,M',
      ',Import Two,9876500003,web developer,,5 Aug 2024,,M', ',No Date,9876500004,Web Developer,,,1000,M', ',Bad Pay,9876500005,Web Developer,,2024-08-05,lots,M'].join('\n');
    const r = await as(hr).post('/employees/import', { csv });
    expect(r.body.created).toBe(2);
    expect(r.body.skipped.map((s: { row: number }) => s.row)).toEqual([3, 5, 6]);
    const one = (await as(hr).get('/employees?q=OLD-7')).body.items[0];
    expect(one).toMatchObject({ position: 'Video Editor', department: 'Media', gender: 'FEMALE' });
    expect(one.joiningDate).toMatch(/^2024-08-05/);
    expect(Number((await as(hr).get(`/employees/${one.id}/salary`)).body.salaries[0].gross)).toBe(25_000);
  });

  it('deletes a workspace that has payroll', async () => {
    await prisma.tenant.update({ where: { id: owner.tenantId }, data: { status: 'SUSPENDED' } });
    await prisma.$transaction(async (tx) => { await tx.payrollRun.deleteMany({ where: { tenantId: owner.tenantId } }); await tx.employee.deleteMany({ where: { tenantId: owner.tenantId } }); await tx.tenant.delete({ where: { id: owner.tenantId } }); });
    expect(await prisma.employee.count({ where: { tenantId: owner.tenantId } })).toBe(0);
  });
});
