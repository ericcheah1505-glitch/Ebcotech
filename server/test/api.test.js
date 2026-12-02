import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { statementHtml } from '../src/statement.js';
import { addMonths, today } from '../src/dates.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function setup() {
  const db = openDb(':memory:');
  const photosDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebcotech-photos-'));
  const server = createApp(db, { photosDir }).listen(0);
  server.on('close', () => fs.rmSync(photosDir, { recursive: true, force: true }));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (token, method, path, body) => {
    // Installation jobs (job type 1) need door sets; tests about other things get one single door.
    if (method === 'POST' && path === '/jobs' && body?.job_type_id === 1 && !('single_sets' in body) && !('double_sets' in body)) {
      body = { ...body, single_sets: 1 };
    }
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
    return data;
  };
  const login = async (u, p) => (await call(null, 'POST', '/login', { username: u, password: p })).token;
  const raw = (token, path) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
  return { db, server, call, login, raw, photosDir };
}

const SIG = 'data:image/png;base64,AA';

// The normal way a job gets done: report submitted, salesman signs, salesman marks it done.
async function finishJob(call, token, id) {
  const job = await call(token, 'GET', `/jobs/${id}`);
  if (!job.submitted_at) await call(token, 'POST', `/jobs/${id}/submit-report`, { work_done: job.work_done || 'Done' });
  if (!job.salesman_signature) await call(token, 'POST', `/jobs/${id}/salesman-signature`, { signature: SIG });
  return call(token, 'POST', `/jobs/${id}/status`, { status: 'completed' });
}

test('full job flow: post, assign, extras, complete, warranty, signature, incentive', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123'); // senior
    const tech2 = await login('tech2', 'tech123'); // junior
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const t2 = users.find((u) => u.username === 'tech2').id;
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation');

    const job = await call(sales, 'POST', '/jobs', {
      job_type_id: install.id,
      customer_name: 'ABC Mall',
      address: 'Jalan 1',
      scheduled_date: today(),
      scheduled_time: '09:30',
      technician_ids: [t1, t2],
    });
    assert.equal(job.status, 'assigned');
    assert.match(job.job_no, /^J\d{4}-\d{3,}$/);

    const rem = await call(tech1, 'GET', '/reminders');
    assert.equal(rem.today.length, 1);

    await call(tech1, 'POST', `/jobs/${job.id}/status`, { status: 'in_progress' });
    const extras = await call(tech1, 'GET', '/extra-items');
    const welding = extras.find((e) => e.name === 'Welding work');
    await call(tech1, 'POST', `/jobs/${job.id}/extras`, { extra_item_id: welding.id, qty: 1 });

    // KIV must have a reason
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/status`, { status: 'kiv' }), /reason/);
    await call(tech1, 'POST', `/jobs/${job.id}/status`, { status: 'kiv', kiv_reason: 'Waiting customer confirm colour' });
    const kivList = await call(sales, 'GET', '/reminders');
    assert.equal(kivList.kiv.length, 1);

    // Salesman cannot sign before the technician submits the report
    await assert.rejects(call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: 'data:image/png;base64,AA' }), /not submitted/);

    // Technician cannot mark the job as done, only submit the job report
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/status`, { status: 'completed' }), /cannot set status/);
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/submit-report`, {}), /work done/);
    const submitted = await call(tech1, 'POST', `/jobs/${job.id}/submit-report`, {
      work_done: 'Installed',
      technician_signature: 'data:image/png;base64,AA',
      customer_signature: 'data:image/png;base64,AA',
      customer_sign_name: 'Mr Tan',
    });
    assert.equal(submitted.status, 'in_progress');
    assert.ok(submitted.submitted_at);
    assert.equal(submitted.customer_sign_name, 'Mr Tan');
    assert.equal((await call(sales, 'GET', '/reminders')).awaiting_done.length, 1);

    const signed = await call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: 'data:image/png;base64,AA' });
    assert.ok(signed.salesman_signed_at);
    const done = await call(sales, 'POST', `/jobs/${job.id}/status`, { status: 'completed' });
    assert.equal(done.status, 'completed');
    assert.equal(done.completed_at, submitted.submitted_at); // warranty runs from the technician's finish
    assert.equal(done.warranty_end, addMonths(today(), 12));
    assert.equal(done.work_done, 'Installed');
    assert.equal((await call(sales, 'GET', '/reminders')).awaiting_done.length, 0);

    await call(admin, 'POST', `/jobs/${job.id}/adjustments`, { technician_id: t2, amount: 15, reason: 'Extra trip for parts' });

    const report = await call(admin, 'GET', '/incentives');
    const r1 = report.technicians.find((t) => t.technician_id === t1);
    const r2 = report.technicians.find((t) => t.technician_id === t2);
    assert.equal(r1.total, 60 + 150); // senior install + welding per person
    assert.equal(r2.total, 40 + 150 + 15); // junior install + welding per person + adjustment
    assert.equal(report.grand_total, 415);

    // Money is for the admin only: technicians and salesmen get no incentive figures anywhere
    await assert.rejects(call(tech2, 'GET', '/incentives'), /Not allowed/);
    await assert.rejects(call(sales, 'GET', '/incentives'), /Not allowed/);

    // Promotion later must not change past incentive
    await call(admin, 'PUT', `/users/${t2}`, { grade: 'senior' });
    const after = await call(admin, 'GET', '/incentives');
    assert.equal(after.technicians.find((t) => t.technician_id === t2).total, 205);
  } finally {
    server.close();
  }
});

test('service contract auto-creates job and rolls forward on completion', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const types = await call(admin, 'GET', '/job-types');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));
    const c = await call(admin, 'POST', '/contracts', {
      customer_name: 'XYZ Hospital',
      job_type_id: servicing.id,
      interval_months: 3,
      start_date: today(),
    });
    const jobs = await call(admin, 'GET', '/jobs?status=pending');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].contract_id, c.id);

    // Running again must not duplicate
    const again = await call(admin, 'POST', '/contracts/run');
    assert.equal(again.created.length, 0);

    await finishJob(call, admin, jobs[0].id);
    const contracts = await call(admin, 'GET', '/contracts');
    assert.equal(contracts[0].next_service_date, addMonths(today(), 3));
  } finally {
    server.close();
  }
});

test('technician cannot open other technicians jobs', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const tech2 = await login('tech2', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const job = await call(admin, 'POST', '/jobs', { job_type_id: 1, customer_name: 'A', technician_ids: [t1] });
    await assert.rejects(call(tech2, 'GET', `/jobs/${job.id}`), /not assigned/);
    assert.equal((await call(tech2, 'GET', '/jobs')).length, 0);
  } finally {
    server.close();
  }
});

test('under-warranty job pays no incentive, and is detected from earlier job', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));
    const welding = (await call(admin, 'GET', '/extra-items')).find((e) => e.name === 'Welding work');

    const first = await call(admin, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'ABC Mall', address: 'Lot 5', technician_ids: [t1] });
    await finishJob(call, admin, first.id);

    const hits = await call(admin, 'GET', `/jobs/warranty-check?customer=${encodeURIComponent(' abc mall ')}`);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, first.id);

    const claim = await call(admin, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'ABC Mall', technician_ids: [t1], under_warranty: true });
    await call(admin, 'POST', `/jobs/${claim.id}/extras`, { extra_item_id: welding.id });
    const done = await finishJob(call, admin, claim.id);
    assert.equal(done.incentive[0].total, 0);

    const report = await call(admin, 'GET', '/incentives');
    assert.equal(report.grand_total, 60); // only the first (non-warranty) installation
  } finally {
    server.close();
  }
});

test('incentive cap is split equally when many technicians share a job', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const u = await call(admin, 'POST', '/users', { name: `T${i}`, username: `t${i}`, password: 'secret1', role: 'technician', grade: i < 2 ? 'senior' : 'junior' });
      ids.push(u.id);
    }
    const install = (await call(admin, 'GET', '/job-types')).find((t) => t.name === 'Installation');
    await call(admin, 'PUT', `/job-types/${install.id}`, { incentive_cap: 150 });

    // 2 senior + 2 junior = 200 uncapped > 150 cap -> 37.50 each
    const big = await call(admin, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Glass Tower', technician_ids: ids });
    const done = await finishJob(call, admin, big.id);
    assert.deepEqual(done.incentive.map((l) => l.base), [37.5, 37.5, 37.5, 37.5]);
    assert.ok(done.incentive[0].capped);

    // 1 senior alone = 60 < 150 cap -> normal rate
    const small = await call(admin, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Shop', technician_ids: [ids[0]] });
    const done2 = await finishJob(call, admin, small.id);
    assert.equal(done2.incentive[0].base, 60);

    // per-job cap overrides the job type cap
    const custom = await call(admin, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Hotel', technician_ids: ids, incentive_cap: 100 });
    const done3 = await finishJob(call, admin, custom.id);
    assert.equal(done3.incentive[0].base, 25);
  } finally {
    server.close();
  }
});

test('salesman confirms KIV job and it returns to the schedule', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const t2 = users.find((u) => u.username === 'tech2').id;
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'KIV Co', scheduled_date: today(), technician_ids: [t1] });
    await call(tech1, 'POST', `/jobs/${job.id}/status`, { status: 'kiv', kiv_reason: 'Waiting quotation approval' });

    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/confirm-kiv`, { scheduled_date: today() }), /Not allowed/);
    await assert.rejects(call(sales, 'POST', `/jobs/${job.id}/confirm-kiv`, {}), /date/);

    const newDate = addMonths(today(), 1);
    const back = await call(sales, 'POST', `/jobs/${job.id}/confirm-kiv`, { scheduled_date: newDate, scheduled_time: '10:00', technician_ids: [t1, t2] });
    assert.equal(back.status, 'assigned');
    assert.equal(back.scheduled_date, newDate);
    assert.equal(back.scheduled_time, '10:00');
    assert.equal(back.kiv_reason, null);
    assert.equal(back.technicians.length, 2);
    assert.match(back.logs[0].note, /Waiting quotation approval/);
  } finally {
    server.close();
  }
});

test('service report fields are saved on posting and completion', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const tech1 = await login('tech1', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const job = await call(admin, 'POST', '/jobs', {
      job_type_id: 1,
      customer_name: 'Lily Lim',
      technician_ids: [t1],
      product_model: 'HH150 EASY',
      product_variant: 'DOUBLE',
      double_sets: 1,
      product_brand: 'GEWALT',
      inv_do_no: 'CS-003984',
      site_contact: 'Ahmad 012-3456789',
      outstation: true,
    });
    assert.equal(job.product_model, 'HH150 EASY');
    assert.equal(job.product_variant, 'DOUBLE');
    assert.equal(job.inv_do_no, 'CS-003984');
    assert.equal(job.outstation, 1);

    await call(tech1, 'POST', `/jobs/${job.id}/submit-report`, {
      work_done: 'Replaced remote receiver',
      night_work: true,
      customer_comment: 'Good service',
      technician_signature: 'data:image/png;base64,AA',
      accessories: { open_device: ['REMOTE CONTROL'], rail: '4.2 METER', motor: '100W CIRCLE' },
    });
    const done = await finishJob(call, admin, job.id);
    assert.equal(done.night_work, 1);
    assert.equal(done.customer_comment, 'Good service');
    assert.ok(done.technician_signature);
    assert.deepEqual(done.accessories.open_device, ['REMOTE CONTROL']);
    assert.equal(done.accessories.rail, '4.2 METER');
    assert.equal(done.inv_do_no, 'CS-003984'); // untouched by completion
  } finally {
    server.close();
  }
});

test('jobs can be found by INV/DO number, ignoring case, spaces and dashes', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const a = await call(admin, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Lily Lim', inv_do_no: 'CS-003984' });
    await call(admin, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Other Co', inv_do_no: 'CS-001111' });
    await finishJob(call, admin, a.id);

    for (const q of ['CS-003984', 'cs003984', 'cs 0039', '003984']) {
      const hits = await call(admin, 'GET', `/jobs?q=${encodeURIComponent(q)}`);
      assert.deepEqual(hits.map((h) => h.id), [a.id], q);
      assert.equal(hits[0].inv_do_no, 'CS-003984');
    }
  } finally {
    server.close();
  }
});

test('signatures are saved immediately, before the report is submitted', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const tech2 = await login('tech2', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Sign Co', technician_ids: [t1] });

    await call(tech1, 'POST', `/jobs/${job.id}/signatures`, { technician_signature: 'data:image/png;base64,TT' });
    await call(tech1, 'POST', `/jobs/${job.id}/signatures`, { customer_signature: 'data:image/png;base64,CC', customer_sign_name: 'Mr Lee' });
    await assert.rejects(call(tech2, 'POST', `/jobs/${job.id}/signatures`, { technician_signature: 'data:image/png;base64,XX' }), /not assigned/);
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/signatures`, {}), /missing/);

    // Salesman sees both signatures without the technician having submitted
    const seen = await call(sales, 'GET', `/jobs/${job.id}`);
    assert.equal(seen.technician_signature, 'data:image/png;base64,TT');
    assert.equal(seen.customer_signature, 'data:image/png;base64,CC');
    assert.equal(seen.customer_sign_name, 'Mr Lee');

    // Submitting the report later without re-signing keeps them
    await call(tech1, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'Done' });

    // Salesman must sign before the job can be marked as done (admin can't: not their job)
    await assert.rejects(call(sales, 'POST', `/jobs/${job.id}/status`, { status: 'completed' }), /must sign/);
    await assert.rejects(call(admin, 'POST', `/jobs/${job.id}/status`, { status: 'completed' }), /belongs to Sample Salesman/);
    await call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: SIG });
    const done = await call(sales, 'POST', `/jobs/${job.id}/status`, { status: 'completed' });
    assert.equal(done.technician_signature, 'data:image/png;base64,TT');
    assert.equal(done.customer_signature, 'data:image/png;base64,CC');
  } finally {
    server.close();
  }
});

test('installed models summary groups completed jobs by model and door type', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const t2 = users.find((u) => u.username === 'tech2').id;
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));

    const post = (body) => call(admin, 'POST', '/jobs', { customer_name: 'C', ...body });
    const jobs = [
      await post({ job_type_id: install.id, product_model: 'HH100', double_sets: 2, technician_ids: [t1] }),
      await post({ job_type_id: install.id, product_model: 'HH100', single_sets: 1, double_sets: 1, technician_ids: [t2] }),
      await post({ job_type_id: install.id, product_model: 'HH100', single_sets: 1, technician_ids: [t1] }),
      await post({ job_type_id: install.id, product_model: 'MAGIC DOOR', single_sets: 3, technician_ids: [t1] }),
      await post({ job_type_id: install.id, single_sets: 1, technician_ids: [t1] }), // no model recorded
      await post({ job_type_id: servicing.id, product_model: 'HH100', product_variant: 'DOUBLE', technician_ids: [t1] }),
    ];
    for (const j of jobs) await finishJob(call, admin, j.id);
    await post({ job_type_id: install.id, product_model: 'HH400' }); // not completed: excluded

    const r = await call(admin, 'GET', `/reports/installed?job_type_id=${install.id}`);
    assert.equal(r.total, 9); // every door set counts
    assert.equal(r.job_total, 5);
    assert.deepEqual(
      r.by_model.map((g) => [g.model, g.variant, g.count]),
      [
        ['HH100', 'DOUBLE', 3],
        ['MAGIC DOOR', 'SINGLE', 3],
        ['HH100', 'SINGLE', 2],
        [null, 'SINGLE', 1],
      ]
    );
    assert.deepEqual(r.by_model[0].jobs.map((j) => j.sets).sort(), [1, 2]);

    // All job types includes the servicing job
    const all = await call(admin, 'GET', '/reports/installed');
    assert.deepEqual([all.total, all.job_total], [10, 6]);
    // Technician only sees their own jobs; salesman not allowed
    assert.equal((await call(tech1, 'GET', `/reports/installed?job_type_id=${install.id}`)).total, 7);
    await assert.rejects(call(sales, 'GET', '/reports/installed'), /Not allowed/);
    // Outside the period: nothing
    assert.equal((await call(admin, 'GET', '/reports/installed?from=2020-01-01&to=2020-01-31')).total, 0);
  } finally {
    server.close();
  }
});

test('admin setting controls whether salesmen see the installed models report', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const install = (await call(admin, 'GET', '/job-types')).find((t) => t.name === 'Installation');
    const byAdmin = await call(admin, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'A', product_model: 'HH400' });
    const bySales = await call(sales, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'B', product_model: 'HH350' });
    await finishJob(call, admin, byAdmin.id);
    await finishJob(call, sales, bySales.id);

    // Default: off
    assert.equal((await call(sales, 'GET', '/settings')).salesman_installed_report, 'off');
    await assert.rejects(call(sales, 'GET', '/reports/installed'), /Not allowed/);

    // Only admin can change it, and only to a valid value
    await assert.rejects(call(sales, 'PUT', '/settings', { salesman_installed_report: 'all' }), /Not allowed/);
    await assert.rejects(call(admin, 'PUT', '/settings', { salesman_installed_report: 'everyone' }), /must be one of/);
    await assert.rejects(call(admin, 'PUT', '/settings', { something_else: 'x' }), /Unknown setting/);

    await call(admin, 'PUT', '/settings', { salesman_installed_report: 'all' });
    assert.equal((await call(sales, 'GET', '/reports/installed')).total, 2);

    await call(admin, 'PUT', '/settings', { salesman_installed_report: 'own' });
    const own = await call(sales, 'GET', '/reports/installed');
    assert.equal(own.total, 1);
    assert.equal(own.by_model[0].model, 'HH350');

    await call(admin, 'PUT', '/settings', { salesman_installed_report: 'off' });
    await assert.rejects(call(sales, 'GET', '/reports/installed'), /Not allowed/);
  } finally {
    server.close();
  }
});

test('logins are case-insensitive and blocked after repeated wrong passwords', async () => {
  const { server, call, login } = await setup();
  try {
    assert.ok(await login('Admin', 'admin123')); // phones often capitalise the first letter
    for (let i = 0; i < 8; i++) await assert.rejects(login('tech1', 'wrong'), /Wrong username or password/);
    await assert.rejects(login('tech1', 'tech123'), /Too many wrong passwords/);
    // Other users are not affected
    assert.ok(await login('tech2', 'tech123'));
    // Fresh install starts with the RM200 installation limit
    const install = (await call(await login('admin', 'admin123'), 'GET', '/job-types')).find((t) => t.name === 'Installation');
    assert.equal(install.incentive_cap, 200);
  } finally {
    server.close();
  }
});

test('logins expire after the idle time set by admin; admin can log a user out everywhere', async () => {
  const { db, server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const tech = await login('tech1', 'tech123');
    const idle = (token, minutes) =>
      db.prepare(`UPDATE sessions SET last_used_at = datetime('now', 'localtime', ?) WHERE token = ?`).run(`-${minutes} minutes`, token);

    // Default 30 minutes: 29 idle minutes is fine (and resets the clock), 31 is not
    assert.equal((await call(admin, 'GET', '/settings')).session_idle_minutes, '30');
    idle(tech, 29);
    await call(tech, 'GET', '/me');
    idle(tech, 31);
    await assert.rejects(call(tech, 'GET', '/me'), /logged out after 30 minutes/);
    await assert.rejects(call(tech, 'GET', '/me'), /log in again/); // that login is gone

    // Admin loosens it to 8 hours
    await call(admin, 'PUT', '/settings', { session_idle_minutes: '480' });
    const tech2 = await login('tech1', 'tech123');
    idle(tech2, 120);
    await call(tech2, 'GET', '/me');

    // Lost phone: log out everywhere
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const r = await call(admin, 'POST', `/users/${t1}/logout-all`);
    assert.equal(r.logged_out, 1);
    await assert.rejects(call(tech2, 'GET', '/me'), /log in again/);
    const sales = await login('sales1', 'sales123');
    await assert.rejects(call(sales, 'POST', `/users/${t1}/logout-all`), /Not allowed/);

    // Deactivating a user also ends their logins
    const tech3 = await login('tech1', 'tech123');
    await call(admin, 'PUT', `/users/${t1}`, { active: false });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token = ?').get(tech3).n, 0);
  } finally {
    server.close();
  }
});

test('photos: technicians add, everyone on the job views, removal rules, limits', async () => {
  const { server, call, login, raw, photosDir } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const tech2 = await login('tech2', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Photo Co', technician_ids: [t1] });

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);
    const img = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    const added = await call(tech1, 'POST', `/jobs/${job.id}/photos`, { image: img, stage: 'before', caption: 'Broken sensor' });
    assert.equal(added.photos.length, 1);
    assert.equal(added.photos[0].caption, 'Broken sensor');
    assert.equal(added.photos[0].stage, 'before');
    const pid = added.photos[0].id;
    assert.equal(fs.readdirSync(path.join(photosDir, String(job.id))).length, 1);

    // Salesman can view the image bytes and the PDF-ready data URI
    const res = await raw(sales, `/jobs/${job.id}/photos/${pid}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), jpeg);
    assert.equal((await call(sales, 'GET', `/jobs/${job.id}/photos/${pid}?base64=1`)).data_uri, img);

    // Stage and description are required
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/photos`, { image: img, caption: 'No stage' }), /before or after/);
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/photos`, { image: img, stage: 'before' }), /describe/);

    // Not an image / other technician / not logged in
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/photos`, { image: 'data:image/jpeg;base64,aGVsbG8=', stage: 'before', caption: 'Bad' }), /not a valid image/);
    await assert.rejects(call(tech2, 'POST', `/jobs/${job.id}/photos`, { image: img, stage: 'before', caption: 'X1' }), /not assigned/);
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${job.id}/photos/${pid}`)).status, 401);

    // A salesman can't remove the technician's evidence; the technician who took it can
    await assert.rejects(call(sales, 'DELETE', `/jobs/${job.id}/photos/${pid}`), /Only the person who took this photo/);

    // Once done: technicians can't add or remove; admin can
    await call(tech1, 'POST', `/jobs/${job.id}/photos`, { image: img, stage: 'after', caption: 'Door working' });
    await finishJob(call, sales, job.id);
    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/photos`, { image: img, stage: 'after', caption: 'Late' }), /already done/);
    await assert.rejects(call(tech1, 'DELETE', `/jobs/${job.id}/photos/${pid}`), /already done/);
    const after = await call(admin, 'DELETE', `/jobs/${job.id}/photos/${pid}`);
    assert.equal(after.photos.length, 1);
    assert.equal(fs.readdirSync(path.join(photosDir, String(job.id))).length, 1);

    // Limit per job
    const job2 = await call(admin, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Many' });
    for (let i = 0; i < 20; i++) await call(admin, 'POST', `/jobs/${job2.id}/photos`, { image: img, stage: 'after', caption: `Photo ${i}` });
    await assert.rejects(call(admin, 'POST', `/jobs/${job2.id}/photos`, { image: img, stage: 'after', caption: 'One more' }), /at most 20/);
  } finally {
    server.close();
  }
});

test('the last active admin cannot be switched off or demoted', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const me = (await call(admin, 'GET', '/users')).find((u) => u.username === 'admin');
    await assert.rejects(call(admin, 'PUT', `/users/${me.id}`, { active: false }), /only admin/);
    await assert.rejects(call(admin, 'PUT', `/users/${me.id}`, { role: 'salesman' }), /only admin/);

    // With a second admin it is allowed
    await call(admin, 'POST', '/users', { name: 'Office Manager', username: 'office', password: 'temp123', role: 'admin' });
    await call(admin, 'PUT', `/users/${me.id}`, { role: 'salesman' });
  } finally {
    server.close();
  }
});

test('staff change their own password; admin passwords are temporary until changed', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    await assert.rejects(call(admin, 'POST', '/users', { name: 'Ali', username: 'ali', password: '123', role: 'technician', grade: 'junior' }), /at least 6/);
    const ali = await call(admin, 'POST', '/users', { name: 'Ali', username: 'ali', password: 'temp123', role: 'technician', grade: 'junior' });
    assert.equal(ali.must_change_password, 1);

    // First login: only allowed to change the temporary password
    const res = await call(null, 'POST', '/login', { username: 'ali', password: 'temp123' });
    assert.equal(res.user.must_change_password, 1);
    await assert.rejects(call(res.token, 'GET', '/jobs'), /change your temporary password/);
    await assert.rejects(call(res.token, 'POST', '/me/password', { current_password: 'wrong', new_password: 'mine4567' }), /Current password is wrong/);
    await assert.rejects(call(res.token, 'POST', '/me/password', { current_password: 'temp123', new_password: 'temp123' }), /different/);
    await call(res.token, 'POST', '/me/password', { current_password: 'temp123', new_password: 'mine4567' });
    assert.equal((await call(res.token, 'GET', '/me')).must_change_password, 0);
    await call(res.token, 'GET', '/jobs');
    await assert.rejects(login('ali', 'temp123'), /Wrong username or password/);
    assert.ok(await login('ali', 'mine4567'));

    // Admin reset makes it temporary again and logs the person out
    await call(admin, 'PUT', `/users/${ali.id}`, { password: 'reset999' });
    await assert.rejects(call(res.token, 'GET', '/me'), /log in again/);
    assert.equal((await call(null, 'POST', '/login', { username: 'ali', password: 'reset999' })).user.must_change_password, 1);

    // Changing your own password logs out your other phones but not this one
    const phone1 = await login('tech1', 'tech123');
    const phone2 = await login('tech1', 'tech123');
    await call(phone1, 'POST', '/me/password', { current_password: 'tech123', new_password: 'newtech1' });
    await call(phone1, 'GET', '/me');
    await assert.rejects(call(phone2, 'GET', '/me'), /log in again/);
  } finally {
    server.close();
  }
});

test("a leaver's unfinished jobs move to another person in one step", async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const id = (n) => users.find((u) => u.username === n).id;
    const [t1, t2, s1, a] = [id('tech1'), id('tech2'), id('sales1'), id('admin')];
    const welding = (await call(admin, 'GET', '/extra-items')).find((e) => e.name === 'Welding work');

    const post = (body) => call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'C', ...body });
    const open1 = await post({ technician_ids: [t1] });
    const shared = await post({ technician_ids: [t1, t2] });
    const kiv = await post({ technician_ids: [t1] });
    const submitted = await post({ technician_ids: [t1] });
    const done = await post({ technician_ids: [t1] });
    await call(tech1, 'POST', `/jobs/${open1.id}/extras`, { extra_item_id: welding.id, technician_id: t1 });
    await call(tech1, 'POST', `/jobs/${kiv.id}/status`, { status: 'kiv', kiv_reason: 'Waiting' });
    await call(tech1, 'POST', `/jobs/${submitted.id}/submit-report`, { work_done: 'Done by tech1' });
    await finishJob(call, sales, done.id);

    const list = await call(admin, 'GET', `/users/${t1}/open-jobs`);
    assert.deepEqual(list.jobs.map((j) => j.id).sort(), [open1.id, shared.id, kiv.id].sort());

    await assert.rejects(call(admin, 'POST', `/users/${t1}/move-open-jobs`, { to_user_id: s1 }), /another technician/);
    await assert.rejects(call(sales, 'POST', `/users/${t1}/move-open-jobs`, { to_user_id: t2 }), /Not allowed/);
    assert.equal((await call(admin, 'POST', `/users/${t1}/move-open-jobs`, { to_user_id: t2 })).moved, 3);

    const techsOf = async (jobId) => (await call(admin, 'GET', `/jobs/${jobId}`)).technicians.map((t) => t.id);
    assert.deepEqual(await techsOf(open1.id), [t2]);
    assert.deepEqual(await techsOf(shared.id), [t2]); // not added twice
    assert.deepEqual(await techsOf(kiv.id), [t2]);
    assert.deepEqual(await techsOf(submitted.id), [t1]); // submitted work stays with tech1
    assert.deepEqual(await techsOf(done.id), [t1]);
    const ext = (await call(admin, 'GET', `/jobs/${open1.id}`)).extras[0];
    assert.equal(ext.technician_id, t2);
    assert.match((await call(admin, 'GET', `/jobs/${open1.id}`)).logs[0].note, /Moved from Senior Tech to Junior Tech/);

    // Salesman leaving: their open jobs go to admin
    const moved = await call(admin, 'POST', `/users/${s1}/move-open-jobs`, { to_user_id: a });
    assert.equal(moved.moved, 4); // open1, shared, kiv, submitted (done is excluded)
    assert.equal((await call(admin, 'GET', `/jobs/${submitted.id}`)).salesman_id, a);
    assert.equal((await call(admin, 'GET', `/jobs/${done.id}`)).salesman_id, s1);
    await finishJob(call, admin, submitted.id); // the jobs are now admin's to sign and mark done
  } finally {
    server.close();
  }
});

test('service report: preview for review, PDF only after salesman signs, Excel downloads', async () => {
  const { server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Report Co', inv_do_no: 'CS-1', product_model: 'HH100', technician_ids: [t1] });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await call(tech1, 'POST', `/jobs/${job.id}/photos`, { image: `data:image/jpeg;base64,${jpeg.toString('base64')}`, stage: 'before', caption: 'Broken sensor' });
    await call(tech1, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'Fixed' });

    // Preview: shows the report and photo descriptions, marked as not yet signed
    const preview = await (await raw(sales, `/jobs/${job.id}/report.html`)).text();
    assert.match(preview, /SERVICE REPORT/);
    assert.match(preview, /Report Co/);
    assert.match(preview, /BEFORE SERVICE/);
    assert.match(preview, /Broken sensor/);
    assert.match(preview, /PREVIEW – not signed/);

    // PDF locked until the salesman signs
    assert.equal((await raw(sales, `/jobs/${job.id}/report.pdf`)).status, 403);
    await call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: SIG });
    const pdf = await raw(sales, `/jobs/${job.id}/report.pdf`);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

    // Excel downloads (xlsx files are zip archives: start with "PK")
    await call(sales, 'POST', `/jobs/${job.id}/status`, { status: 'completed' });
    for (const [token, path] of [
      [admin, '/export/jobs.xlsx?q=CS-1'],
      [admin, '/export/incentives.xlsx'],
      [admin, '/export/installed.xlsx'],
    ]) {
      const r = await raw(token, path);
      assert.equal(r.status, 200, path);
      assert.equal(Buffer.from(await r.arrayBuffer()).subarray(0, 2).toString(), 'PK', path);
    }
    assert.equal((await raw(sales, '/export/incentives.xlsx')).status, 403);
    assert.equal((await raw(tech1, '/export/jobs.xlsx')).status, 403);

    // Office table filters
    assert.equal((await call(admin, 'GET', `/jobs?technician_id=${t1}`)).length, 1);
    assert.equal((await call(admin, 'GET', `/jobs?salesman_id=${t1}`)).length, 0);
    const listed = (await call(admin, 'GET', '/jobs?q=CS-1'))[0];
    assert.equal(listed.product_model, 'HH100');
    assert.equal(listed.salesman_name, 'Sample Salesman');
  } finally {
    server.close();
  }
});

test('opening Today creates due contract jobs (no timer needed), once, at most hourly', async () => {
  const { db, server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const tech = await login('tech1', 'tech123');
    const servicing = (await call(admin, 'GET', '/job-types')).find((t) => t.name.startsWith('Servicing'));
    const addContract = (name) =>
      db
        .prepare(
          `INSERT INTO service_contracts (customer_name, job_type_id, interval_months, start_date, next_service_date)
           VALUES (?, ?, 3, ?, ?)`
        )
        .run(name, servicing.id, today(), today());
    const jobCount = () => db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n;

    addContract('Opened Co');
    assert.equal(jobCount(), 0); // nothing yet: no timer ran

    // Any user opening Today (here a technician) triggers the check
    await call(tech, 'GET', '/reminders');
    assert.equal(jobCount(), 1);
    const job = db.prepare('SELECT * FROM jobs').get();
    assert.equal(job.customer_name, 'Opened Co');
    assert.ok(job.contract_id);

    // Opening again never makes a second job for the same due date
    await call(admin, 'GET', '/reminders');
    assert.equal(jobCount(), 1);
    assert.equal((await call(admin, 'GET', '/reminders')).unassigned.length, 1);

    // Throttled: a contract added straight after is picked up by the next check an hour later
    addContract('Later Co');
    await call(admin, 'GET', '/reminders');
    assert.equal(jobCount(), 1);
    await call(admin, 'POST', '/contracts/run'); // admin can still run it by hand
    assert.equal(jobCount(), 2);
  } finally {
    server.close();
  }
});

test('incentive statement for the staff meeting: admin only, no customer names, warranty jobs at RM0', async () => {
  const { server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));

    const paid = await call(admin, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Secret Customer Sdn Bhd', address: 'Hidden Road 1', inv_do_no: 'INV-777', technician_ids: [t1] });
    await finishJob(call, admin, paid.id);
    const claim = await call(admin, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'Secret Customer Sdn Bhd', technician_ids: [t1], under_warranty: true });
    await finishJob(call, admin, claim.id);

    const html = await (await raw(admin, '/incentives/statement.pdf?format=html')).text();
    assert.match(html, /TECHNICIAN INCENTIVE STATEMENT/);
    assert.match(html, /INV-777/);
    assert.match(html, new RegExp((await call(admin, 'GET', `/jobs/${paid.id}`)).job_no));
    assert.match(html, /Under warranty – no incentive/);
    assert.match(html, /GRAND TOTAL<\/td><td class="r">RM 60\.00/);
    assert.doesNotMatch(html, /Secret Customer|Hidden Road/);

    const pdf = await raw(admin, '/incentives/statement.pdf');
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

    assert.equal((await raw(sales, '/incentives/statement.pdf')).status, 403);
    assert.equal((await raw(tech1, '/incentives/statement.pdf')).status, 403);
  } finally {
    server.close();
  }
});

test('warranty: job type default, 1 year when a controller/motor is replaced, other months, end date follows edits', async () => {
  const { server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const types = await call(admin, 'GET', '/job-types');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));
    assert.equal(servicing.warranty_months, 3); // company rule: service 3 months
    const post = (extra = {}) => call(admin, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'Warranty Co', technician_ids: [t1], ...extra });

    // Default: the job type's 3 months
    const plain = await post();
    const done1 = await finishJob(call, admin, plain.id);
    const doneDay = done1.completed_at.slice(0, 10);
    assert.equal(done1.warranty_months, 3);
    assert.equal(done1.warranty_end, addMonths(doneDay, 3));

    // Chosen when posting: 1 year because the controller was replaced
    const year = await post({ warranty_months: 12 });
    assert.equal((await finishJob(call, admin, year.id)).warranty_end, addMonths(doneDay, 12));

    // Confirmed by the salesman when marking the job as done
    const atDone = await post();
    await call(admin, 'POST', `/jobs/${atDone.id}/submit-report`, { work_done: 'Replaced motor' });
    await call(admin, 'POST', `/jobs/${atDone.id}/salesman-signature`, { signature: SIG });
    const done3 = await call(admin, 'POST', `/jobs/${atDone.id}/status`, { status: 'completed', warranty_months: 12 });
    assert.equal(done3.warranty_months, 12);
    assert.equal(done3.warranty_end, addMonths(doneDay, 12));

    // Changing the months of a completed job moves the end date (it used to stay)
    const edited = await call(admin, 'PUT', `/jobs/${plain.id}`, { warranty_months: 6 });
    assert.equal(edited.warranty_end, addMonths(doneDay, 6));
    assert.ok(edited.logs.some((l) => l.action === 'warranty' && /6 months/.test(l.note)));
    const back = await call(admin, 'PUT', `/jobs/${plain.id}`, { warranty_months: '' }); // back to the default
    assert.equal(back.warranty_months, 3);
    assert.equal(back.warranty_end, addMonths(doneDay, 3));

    await assert.rejects(post({ warranty_months: 'abc' }), /whole number of months/);
  } finally {
    server.close();
  }
});

test('old servicing warranty of 1 month becomes 3 months once; admin changes afterwards are kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebcotech-db-'));
  const file = path.join(dir, 'autodoor.db');
  try {
    const months = (db) => db.prepare(`SELECT warranty_months AS m FROM job_types WHERE name = 'Servicing / Maintenance'`).get().m;
    let db = openDb(file);
    // Make it look like a database from before the change
    db.exec(`UPDATE job_types SET warranty_months = 1 WHERE name = 'Servicing / Maintenance';
             DELETE FROM settings WHERE key = 'migrated_service_warranty_3m';`);
    db.close();
    db = openDb(file);
    assert.equal(months(db), 3);
    db.exec(`UPDATE job_types SET warranty_months = 1 WHERE name = 'Servicing / Maintenance'`); // admin's own choice
    db.close();
    db = openDb(file);
    assert.equal(months(db), 1);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('warranty follow-up: own customers, automatic contacted/booked/expired, statuses by hand, Today count', async () => {
  const { db, server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech = await login('tech1', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const t1 = users.find((u) => u.username === 'tech1').id;
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));
    const t = today();
    const day = (n) => {
      const d = new Date();
      d.setDate(d.getDate() + n);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    // A completed installation whose warranty ends on a chosen day
    const doneJob = async (token, name, endsIn, extra = {}) => {
      const j = await call(token, 'POST', '/jobs', { job_type_id: install.id, customer_name: name, customer_phone: '012-345 6789', technician_ids: [t1], ...extra });
      await finishJob(call, token, j.id);
      db.prepare('UPDATE jobs SET warranty_end = ? WHERE id = ?').run(day(endsIn), j.id);
      return j;
    };
    const mine = await doneJob(sales, 'Sales Customer', 10);
    const other = await doneJob(admin, 'Admin Customer', 20);
    const ended = await doneJob(admin, 'Ended Customer', -5);
    const far = await doneJob(admin, 'Far Customer', 75);
    await doneJob(admin, 'Claim Customer', 5, { under_warranty: true }); // warranty claim: left out

    const list = (token, q = '') => call(token, 'GET', `/warranty-followups${q}`);
    const names = (r) => r.items.map((i) => i.customer_name);

    // Admin sees everyone ending in 30 days; salesman only their own; technicians not at all
    assert.deepEqual(names(await list(admin)), ['Sales Customer', 'Admin Customer']);
    assert.deepEqual(names(await list(sales)), ['Sales Customer']);
    await assert.rejects(list(tech), (e) => e.status === 403);
    assert.deepEqual(names(await list(admin, '?range=90')), ['Sales Customer', 'Admin Customer', 'Far Customer']);
    const endedList = await list(admin, '?range=ended');
    assert.deepEqual(names(endedList), ['Ended Customer']);
    assert.equal(endedList.items[0].expired, true);
    assert.equal((await list(admin)).items[0].days_left, 10);

    // Salesman can't touch another salesman's customer
    await assert.rejects(call(sales, 'POST', `/warranty-followups/${other.id}/contacted`, { via: 'call' }), (e) => e.status === 403);

    // Tapping WhatsApp records "contacted" automatically, but never downgrades a later status
    let item = await call(sales, 'POST', `/warranty-followups/${mine.id}/contacted`, { via: 'whatsapp' });
    assert.equal(item.status, 'contacted');
    assert.equal(item.contacted_by_name, 'Sample Salesman');
    item = await call(sales, 'POST', `/warranty-followups/${mine.id}`, { status: 'quoted', note: 'Q-1001 RM 450' });
    assert.equal(item.status, 'quoted');
    item = await call(sales, 'POST', `/warranty-followups/${mine.id}/contacted`, { via: 'call' });
    assert.equal(item.status, 'quoted');

    // By hand: declined needs a reason, call back needs a date
    await assert.rejects(call(admin, 'POST', `/warranty-followups/${other.id}`, { status: 'declined' }), /reason/);
    await assert.rejects(call(admin, 'POST', `/warranty-followups/${other.id}`, { status: 'callback' }), /date/);
    item = await call(admin, 'POST', `/warranty-followups/${other.id}`, { status: 'callback', callback_date: t, note: 'Busy this week' });
    assert.equal(item.callback_due, true);
    const reminders = await call(admin, 'GET', '/reminders');
    assert.deepEqual(reminders.warranty_followup.callbacks.map((c) => c.customer_name), ['Admin Customer']);
    assert.equal(reminders.warranty_followup.count, 2);
    assert.equal((await call(sales, 'GET', '/reminders')).warranty_followup.count, 1);
    assert.equal((await call(tech, 'GET', '/reminders')).warranty_followup, undefined);

    // A servicing job created from the follow-up books the customer automatically
    const booked = await call(sales, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'Sales Customer', warranty_followup_job_id: mine.id });
    item = (await list(sales, '?show=booked')).items[0];
    assert.equal(item.status, 'booked');
    assert.equal(item.booked_job_no, booked.job_no);
    assert.deepEqual(names(await list(sales)), []); // nothing left to follow up
    const history = (await call(admin, 'GET', `/jobs/${mine.id}`)).logs.map((l) => l.note);
    assert.ok(history.includes(`Follow-up: booked – job ${booked.job_no}`));
    assert.ok(history.includes('Follow-up: quoted – Q-1001 RM 450'));

    // A service contract created from the follow-up books it too
    const contract = await call(admin, 'POST', '/contracts', {
      customer_name: 'Far Customer', job_type_id: servicing.id, start_date: day(76), warranty_followup_job_id: far.id,
    });
    const farItem = (await list(admin, '?range=90&show=all')).items.find((i) => i.job_id === far.id);
    assert.equal(farItem.status, 'booked');
    assert.equal(farItem.booked_contract_id, contract.id);

    // A job posted the usual way for the same customer is suggested, not decided
    await call(admin, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'ended customer ' });
    const suggestion = (await list(admin, '?range=ended')).items[0];
    assert.equal(suggestion.status, 'new');
    assert.ok(suggestion.possible_match);
    item = await call(admin, 'POST', `/warranty-followups/${ended.id}`, { status: 'booked', booked_job_id: suggestion.possible_match.id });
    assert.equal(item.booked_job_no, suggestion.possible_match.job_no);

    // Declined customers move to the Declined list
    await call(admin, 'POST', `/warranty-followups/${other.id}`, { status: 'declined', note: 'Using another company' });
    assert.deepEqual(names(await list(admin, '?show=declined')), ['Admin Customer']);
  } finally {
    server.close();
  }
});

test('only the job owner signs the report and marks it done – not other salesmen, not admin', async () => {
  const { db, server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    await call(admin, 'POST', '/users', { name: 'Second Salesman', username: 'sales2', password: 'temp123', role: 'salesman' });
    const first = await call(null, 'POST', '/login', { username: 'sales2', password: 'temp123' });
    await call(first.token, 'POST', '/me/password', { current_password: 'temp123', new_password: 'sales2pw' });
    const sales2 = first.token;
    const users = await call(admin, 'GET', '/users');
    const id = (n) => users.find((u) => u.username === n).id;

    // Posted by sales1: only sales1 signs and marks it done
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Owner Co', owner_name: 'Building Owner', technician_ids: [id('tech1')] });
    await call(tech1, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'Done' });
    assert.equal((await call(sales, 'GET', '/reminders')).awaiting_done.length, 1);
    assert.equal((await call(sales2, 'GET', '/reminders')).awaiting_done.length, 0);
    for (const other of [sales2, admin]) {
      await assert.rejects(call(other, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: SIG }), /belongs to Sample Salesman/);
      const seen = await call(other, 'GET', `/jobs/${job.id}`);
      assert.equal(seen.can_sign_off, false);
      assert.equal(seen.sign_off_name, 'Sample Salesman');
      assert.equal(seen.owner_name, 'Building Owner'); // the report's owner field is untouched
    }
    assert.equal((await call(sales, 'GET', `/jobs/${job.id}`)).can_sign_off, true);
    await call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: SIG });
    for (const other of [sales2, admin]) {
      await assert.rejects(call(other, 'POST', `/jobs/${job.id}/status`, { status: 'completed' }), /only they can mark it as done/);
    }
    assert.equal((await call(sales, 'POST', `/jobs/${job.id}/status`, { status: 'completed' })).status, 'completed');

    // Another salesman can't take a job over by editing or posting it; admin can hand it over
    const job2 = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Handover Co', technician_ids: [id('tech1')] });
    await call(sales2, 'PUT', `/jobs/${job2.id}`, { salesman_id: id('sales2') });
    assert.equal((await call(admin, 'GET', `/jobs/${job2.id}`)).salesman_id, id('sales1'));
    const own = await call(sales2, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Mine Co', salesman_id: id('sales1') });
    assert.equal(own.salesman_id, id('sales2'));
    await call(admin, 'PUT', `/jobs/${job2.id}`, { salesman_id: id('sales2') });
    await finishJob(call, sales2, job2.id); // the new owner signs and marks it done

    // Posted by admin without a salesman: admin's own job, and admin's name goes under the signature
    const adminJob = await call(admin, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Office Co', technician_ids: [id('tech1')] });
    await call(tech1, 'POST', `/jobs/${adminJob.id}/submit-report`, { work_done: 'Done' });
    await assert.rejects(call(sales, 'POST', `/jobs/${adminJob.id}/salesman-signature`, { signature: SIG }), /belongs to Administrator/);
    assert.equal((await call(admin, 'POST', `/jobs/${adminJob.id}/salesman-signature`, { signature: SIG })).salesman_name, 'Administrator');

    // A job made by a service contract (nobody posted it) belongs to whoever signs it first
    const cid = Number(
      db
        .prepare(`INSERT INTO jobs (job_type_id, customer_name, status, submitted_at) VALUES (1, 'Contract Co', 'in_progress', datetime('now','localtime'))`)
        .run().lastInsertRowid
    );
    assert.equal((await call(sales2, 'GET', `/jobs/${cid}`)).can_sign_off, true);
    await call(sales2, 'POST', `/jobs/${cid}/salesman-signature`, { signature: SIG });
    await assert.rejects(call(sales, 'POST', `/jobs/${cid}/status`, { status: 'completed' }), /belongs to Second Salesman/);
    assert.equal((await call(sales2, 'POST', `/jobs/${cid}/status`, { status: 'completed' })).status, 'completed');
  } finally {
    server.close();
  }
});

test('technicians take open jobs themselves: first come first served, team size, join, release, privacy', async () => {
  const { db, server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const tech2 = await login('tech2', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const id = (n) => users.find((u) => u.username === n).id;
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));
    assert.equal(install.team_size, 2);
    assert.equal(servicing.team_size, 1);

    // A salesman posts jobs without technicians; one has a customer, address and phone to hide
    const single = await call(sales, 'POST', '/jobs', {
      job_type_id: servicing.id, customer_name: 'Secret Customer', customer_phone: '012-999 8888',
      address: 'Lot 5, Jalan Rahsia, Bandar Sri Damansara, 52200 K.L.', scheduled_date: today(),
    });
    const team = await call(sales, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Team Co', scheduled_date: today() });
    const past = await call(sales, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'Old Co', scheduled_date: '2020-01-01' });
    const assigned = await call(sales, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Assigned Co', technician_ids: [id('tech1')] });

    // The open list: only open jobs, area but no customer details; staff can't use it
    const list = await call(tech1, 'GET', '/jobs/available');
    assert.deepEqual(list.map((j) => j.id).sort(), [single.id, team.id].sort()); // not past, not assigned by staff
    const row = list.find((j) => j.id === single.id);
    assert.equal(row.area, 'Bandar Sri Damansara, 52200 K.L.');
    assert.ok(!JSON.stringify(list).match(/Secret|012-999|Rahsia/), 'customer details must stay hidden until the job is taken');
    await assert.rejects(call(sales, 'GET', '/jobs/available'), (e) => e.status === 403);
    await assert.rejects(call(tech1, 'GET', `/jobs/${single.id}`), /not assigned/); // can't open it before taking

    // Taking: the job becomes theirs and shows everything; others can't take a full job
    const mine = await call(tech1, 'POST', `/jobs/${single.id}/take`);
    assert.equal(mine.status, 'assigned');
    assert.equal(mine.customer_name, 'Secret Customer');
    assert.equal(mine.technicians[0].id, id('tech1'));
    await assert.rejects(call(tech2, 'POST', `/jobs/${single.id}/take`), (e) => e.status === 409);
    await assert.rejects(call(tech1, 'POST', `/jobs/${single.id}/take`), /already have/);
    assert.ok(!(await call(tech2, 'GET', '/jobs/available')).some((j) => j.id === single.id));
    await assert.rejects(call(tech2, 'POST', `/jobs/${past.id}/take`), (e) => e.status === 409);
    await assert.rejects(call(tech2, 'POST', `/jobs/${assigned.id}/take`), (e) => e.status === 409); // assigned by staff

    // A team job: first takes, second joins, then it is full
    await call(tech1, 'POST', `/jobs/${team.id}/take`);
    const joinable = (await call(tech2, 'GET', '/jobs/available')).find((j) => j.id === team.id);
    assert.equal(joinable.taken, 1);
    assert.equal(joinable.team_size, 2);
    assert.equal(joinable.taken_by, 'Senior Tech');
    await call(tech2, 'POST', `/jobs/${team.id}/take`);
    await assert.rejects(call(admin, 'POST', `/jobs/${team.id}/take`), (e) => e.status === 403);
    const full = await call(admin, 'GET', `/jobs/${team.id}`);
    assert.deepEqual(full.technicians.map((t) => t.id).sort(), [id('tech1'), id('tech2')].sort());
    assert.equal(full.team_needed, 2);
    assert.ok(full.logs.some((l) => l.action === 'taken'));

    // Admin can raise the team size of one job (nobody else can); more people can then join
    const big = await call(sales, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'Big Co', team_size: 3 });
    assert.equal(big.team_size, null); // a salesman can't set it
    await call(admin, 'PUT', `/jobs/${big.id}`, { team_size: 2 });
    await call(tech1, 'POST', `/jobs/${big.id}/take`);
    await call(tech2, 'POST', `/jobs/${big.id}/take`);
    await assert.rejects(call(admin, 'PUT', `/jobs/${big.id}`, { team_size: 0 }), /1 to 20/);
    assert.ok((await call(admin, 'GET', `/jobs/${big.id}`)).logs.some((l) => l.action === 'team_size'));

    // Release: only before starting; with nobody left the job goes back to the open list
    await call(tech1, 'POST', `/jobs/${single.id}/release`);
    assert.equal((await call(admin, 'GET', `/jobs/${single.id}`)).status, 'pending');
    assert.ok((await call(tech2, 'GET', '/jobs/available')).some((j) => j.id === single.id));
    await call(tech2, 'POST', `/jobs/${single.id}/take`);
    await call(tech2, 'POST', `/jobs/${single.id}/status`, { status: 'in_progress' });
    await assert.rejects(call(tech2, 'POST', `/jobs/${single.id}/release`), /before starting/);

    // A job taken by one team member and released by them keeps the other's place
    await call(tech1, 'POST', `/jobs/${team.id}/release`);
    const after = await call(admin, 'GET', `/jobs/${team.id}`);
    assert.equal(after.status, 'assigned');
    assert.deepEqual(after.technicians.map((t) => t.id), [id('tech2')]);
  } finally {
    server.close();
  }
});

test('site check-in: time and location per technician, starts the job, shown to the office and on the report', async () => {
  const { server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const tech2 = await login('tech2', 'tech123');
    const users = await call(admin, 'GET', '/users');
    const id = (n) => users.find((u) => u.username === n).id;
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Check Co', technician_ids: [id('tech1'), id('tech2')] });

    await call(tech1, 'POST', `/jobs/${job.id}/check-in`, { lat: 123, lng: 101 }); // out-of-range location is stored as "no location"
    const first = (await call(admin, 'GET', `/jobs/${job.id}`));
    assert.equal(first.status, 'in_progress'); // the first check-in started the job

    await assert.rejects(call(tech1, 'POST', `/jobs/${job.id}/check-in`, {}), /already checked in/);
    const second = await call(tech2, 'POST', `/jobs/${job.id}/check-in`, { lat: 3.1319, lng: 101.6841, accuracy: 20 });
    assert.ok(second.technicians.find((t) => t.id === id('tech2')).checked_in_at);
    assert.equal(second.technicians.find((t) => t.id === id('tech2')).checkin_lat, null); // technicians don't see locations

    // The office sees times and locations
    const office = await call(admin, 'GET', `/jobs/${job.id}`);
    const t2 = office.technicians.find((t) => t.id === id('tech2'));
    assert.equal(t2.checkin_lat, 3.1319);
    assert.equal(t2.checkin_lng, 101.6841);
    const t1 = office.technicians.find((t) => t.id === id('tech1'));
    assert.ok(t1.checked_in_at);
    assert.equal(t1.checkin_lat, null); // out-of-range location was not kept

    // Not for jobs that aren't theirs or aren't running
    await assert.rejects(call(sales, 'POST', `/jobs/${job.id}/check-in`, {}), (e) => e.status === 403);
    const other = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Other Co', technician_ids: [id('tech1')] });
    await assert.rejects(call(tech2, 'POST', `/jobs/${other.id}/check-in`, {}), /not assigned/);

    // Check-in times appear on the report and the incentive statement shows the team
    await call(tech1, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'Done' });
    await call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: SIG });
    await call(sales, 'POST', `/jobs/${job.id}/status`, { status: 'completed' });
    const html = await (await raw(sales, `/jobs/${job.id}/report.html`)).text();
    assert.match(html, /Site check-in: .*Senior Tech \d\d:\d\d/);
    assert.match(html, /customer confirms that the technician/);
    const statement = await (await raw(admin, '/incentives/statement.pdf?format=html')).text();
    assert.match(statement, /Team/);
    assert.match(statement, /2 <span class="muted">\(2 in\)<\/span>/);
    assert.match(statement, /&#9888;/); // 2 people on a job type that normally needs 1
  } finally {
    server.close();
  }
});

test('security: booby-trapped signatures are refused everywhere and can never run in a report', async () => {
  const { db, server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech = await login('tech1', 'tech123');
    const tid = (await call(admin, 'GET', '/users')).find((u) => u.username === 'tech1').id;
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'X', technician_ids: [tid] });
    const evil = `x" onerror="document.title=localStorage.getItem('auth_token')" a="`;
    const bad = [evil, 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'javascript:alert(1)', 'data:image/png;base64,AA" onerror="x', `data:image/png;base64,${'A'.repeat(1_600_000)}`];

    for (const sig of bad) {
      await assert.rejects(call(tech, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'ok', technician_signature: sig }), /PNG or JPEG/);
      await assert.rejects(call(tech, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'ok', customer_signature: sig }), /PNG or JPEG/);
      await assert.rejects(call(tech, 'POST', `/jobs/${job.id}/signatures`, { technician_signature: sig }), /PNG or JPEG/);
      await assert.rejects(call(tech, 'POST', `/jobs/${job.id}/signatures`, { customer_signature: sig }), /PNG or JPEG/);
    }
    // Real signatures (PNG from the signature pad) still work
    await call(tech, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'ok', technician_signature: SIG, customer_signature: SIG });
    for (const sig of bad) await assert.rejects(call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: sig }), /Signature image missing/);
    for (const sig of bad) await assert.rejects(call(sales, 'POST', `/jobs/${job.id}/status`, { status: 'completed', customer_signature: sig }), /PNG or JPEG/);

    // Even if something bad were already stored (before this fix), the report page leaves it out and blocks scripts
    db.prepare('UPDATE jobs SET technician_signature = ?, customer_signature = ?, customer_sign_name = ?, work_done = ? WHERE id = ?').run(evil, evil, `"><img src=x onerror=alert(1)>`, `<script>alert(1)</script>`, job.id);
    const html = await (await raw(sales, `/jobs/${job.id}/report.html`)).text();
    assert.ok(!/onerror="document/.test(html), 'planted handler must not reach the page');
    assert.ok(!/<script>alert|<img src=x onerror/.test(html), 'text fields must be escaped');
    assert.match(html, /Content-Security-Policy" content="default-src 'none'; img-src data:/);
    const statement = await (await raw(admin, '/incentives/statement.pdf?format=html')).text();
    assert.match(statement, /Content-Security-Policy/);
  } finally {
    server.close();
  }
});

test('security: browser protections on every reply, no framework banner, no internal details in errors, no sample logins online', async () => {
  const { server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const res = await raw(admin, '/me');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'.*object-src 'none'.*frame-ancestors 'none'/);
    assert.match(res.headers.get('strict-transport-security'), /max-age=/);

    // Unknown user and wrong password look the same
    await assert.rejects(call(null, 'POST', '/login', { username: 'nobody', password: 'whatever1' }), /Wrong username or password/);
    await assert.rejects(call(null, 'POST', '/login', { username: 'admin', password: 'whatever1' }), /Wrong username or password/);
  } finally {
    server.close();
  }

  // Online (NODE_ENV=production) a new database has only the admin, who must change the starting password
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const db = openDb(':memory:');
    const users = db.prepare('SELECT username, must_change_password FROM users').all();
    assert.equal(users.length, 1);
    assert.equal(users[0].username, 'admin');
    assert.equal(users[0].must_change_password, 1);
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
});

test('technicians see no money: no incentive, rates, limits or adjustment amounts anywhere', async () => {
  const { server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech = await login('tech1', 'tech123');
    const t1 = (await call(admin, 'GET', '/users')).find((u) => u.username === 'tech1').id;
    const welding = (await call(admin, 'GET', '/extra-items')).find((e) => e.name === 'Welding work');
    const job = await call(sales, 'POST', '/jobs', { job_type_id: 1, customer_name: 'Money Co', technician_ids: [t1] });
    await call(admin, 'PUT', `/jobs/${job.id}`, { incentive_cap: 777 });
    await call(admin, 'POST', `/jobs/${job.id}/extras`, { extra_item_id: welding.id });
    await call(admin, 'POST', `/jobs/${job.id}/adjustments`, { technician_id: t1, amount: 33.5, reason: 'Special case' });
    await finishJob(call, sales, job.id);

    // The admin does see the money
    const adminView = await call(admin, 'GET', `/jobs/${job.id}`);
    assert.ok(adminView.incentive?.length);
    assert.equal(adminView.incentive_cap, 777);
    assert.ok(adminView.logs.some((l) => l.action === 'adjustment'));

    // The technician gets none of it
    const view = await call(tech, 'GET', `/jobs/${job.id}`);
    assert.equal(view.incentive, undefined);
    assert.equal(view.incentive_cap, undefined);
    assert.ok(!view.logs.some((l) => l.action === 'adjustment'));
    const everything = JSON.stringify([view, await call(tech, 'GET', '/job-types'), await call(tech, 'GET', '/extra-items'), await call(tech, 'GET', '/jobs')]);
    assert.ok(!/33\.5|RM ?\d|senior_rate|junior_rate|senior_amount|junior_amount|incentive/i.test(everything), 'no money wording or figures in anything a technician can fetch');
    assert.ok((await call(tech, 'GET', '/job-types')).every((t) => t.name && t.warranty_months !== undefined)); // the rest still works
    assert.ok((await call(tech, 'GET', '/extra-items')).some((e) => e.name === 'Welding work'));
    await assert.rejects(call(tech, 'GET', '/incentives'), /Not allowed/);
    assert.equal((await raw(tech, '/export/incentives.xlsx')).status, 403);
    assert.equal((await raw(tech, '/incentives/statement.pdf')).status, 403);
  } finally {
    server.close();
  }
});

test('door sets: installation jobs record single and double counts, shown everywhere', async () => {
  const { db, server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const t1 = (await call(admin, 'GET', '/users')).find((u) => u.username === 'tech1').id;
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation');
    const servicing = types.find((t) => t.name.startsWith('Servicing'));
    const post = (body) => call(sales, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Door Co', ...body });
    const sets = (j) => [j.single_sets, j.double_sets, j.product_variant];

    // At least one set, whole numbers only
    await assert.rejects(post({ single_sets: 0, double_sets: 0 }), /number of door sets/);
    await assert.rejects(post({ single_sets: undefined }), /number of door sets/);
    for (const bad of [-1, 1.5, 100, 'two']) await assert.rejects(post({ single_sets: bad }), /whole number/);
    assert.equal((await call(sales, 'GET', '/jobs')).length, 0, 'refused jobs are not saved');

    const mixed = await post({ product_model: 'HH100', single_sets: 2, double_sets: 1, product_variant: 'SINGLE' });
    assert.deepEqual(sets(mixed), [2, 1, null]);
    const doubles = await post({ product_model: 'HH350', double_sets: 2 });
    assert.deepEqual(sets(doubles), [0, 2, 'DOUBLE']);

    // Shown in the job list, to technicians choosing jobs, and on the service report
    const listed = (await call(sales, 'GET', '/jobs')).find((j) => j.id === mixed.id);
    assert.deepEqual([listed.single_sets, listed.double_sets], [2, 1]);
    const open = (await call(tech1, 'GET', '/jobs/available')).find((j) => j.id === mixed.id);
    assert.deepEqual([open.single_sets, open.double_sets], [2, 1]);
    const html = await (await raw(sales, `/jobs/${mixed.id}/report.html`)).text();
    assert.match(html, /SINGLE DOOR <span class="fill">&times; 2 sets<\/span>/);
    assert.match(html, /DOUBLE DOOR <span class="fill">&times; 1 set<\/span>/);

    // Editing: counts change, an edit that doesn't mention them keeps them, both zero is refused
    assert.deepEqual(sets(await call(sales, 'PUT', `/jobs/${mixed.id}`, { single_sets: 4, double_sets: 0 })), [4, 0, 'SINGLE']);
    assert.deepEqual(sets(await call(sales, 'PUT', `/jobs/${mixed.id}`, { description: 'Gate 2' })), [4, 0, 'SINGLE']);
    await assert.rejects(call(sales, 'PUT', `/jobs/${mixed.id}`, { single_sets: 0 }), /number of door sets/);

    // Other job types don't use sets; switching the type clears or requires them
    const service = await call(sales, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'S', single_sets: 5, product_variant: 'DOUBLE' });
    assert.deepEqual(sets(service), [null, null, 'DOUBLE']);
    await assert.rejects(call(sales, 'PUT', `/jobs/${service.id}`, { job_type_id: install.id }), /number of door sets/);
    assert.deepEqual(sets(await call(sales, 'PUT', `/jobs/${doubles.id}`, { job_type_id: servicing.id })).slice(0, 2), [null, null]);

    // An installation job posted before sets existed can still be edited without them
    const old = await post({ product_model: 'HH100', single_sets: 1 });
    db.prepare("UPDATE jobs SET single_sets = NULL, double_sets = NULL, product_variant = 'DOUBLE' WHERE id = ?").run(old.id);
    const edited = await call(sales, 'PUT', `/jobs/${old.id}`, { description: 'New time', single_sets: 0, double_sets: 0 });
    assert.deepEqual(sets(edited), [null, null, 'DOUBLE']);
  } finally {
    server.close();
  }
});

test('incentive is paid for every door set by senior / junior rate, with the limit per set', async () => {
  const { db, server, call, login } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const users = await call(admin, 'GET', '/users');
    const [senior, junior] = ['tech1', 'tech2'].map((u) => users.find((x) => x.username === u).id);
    const types = await call(admin, 'GET', '/job-types');
    const install = types.find((t) => t.name === 'Installation'); // RM60 / RM40, limit RM200
    const servicing = types.find((t) => t.name.startsWith('Servicing')); // RM30 / RM20
    const done = async (body) => {
      const j = await call(sales, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Pay Co', technician_ids: [senior, junior], ...body });
      await finishJob(call, sales, j.id);
      return call(admin, 'GET', `/jobs/${j.id}`);
    };
    const pay = (job) => Object.fromEntries(job.incentive.map((l) => [l.grade, l.base]));

    // Under the limit: each technician gets their rate for every set; single and double pay the same
    assert.deepEqual(pay(await done({ single_sets: 1 })), { senior: 60, junior: 40 });
    const three = await done({ single_sets: 2, double_sets: 1 });
    assert.deepEqual(pay(three), { senior: 180, junior: 120 });
    assert.deepEqual(three.incentive.map((l) => [l.sets, l.capped]), [[3, false], [3, false]]);

    // Over the limit for one set (RM100 per set against RM80): RM80 x 3 shared equally
    const capped = await done({ single_sets: 3, incentive_cap: undefined });
    await call(admin, 'PUT', `/jobs/${capped.id}`, { incentive_cap: 80 });
    assert.deepEqual(pay(await call(admin, 'GET', `/jobs/${capped.id}`)), { senior: 120, junior: 120 });

    // The job type's RM200 limit is per set, not per job: 5 sets of RM100 are all paid
    assert.deepEqual(pay(await done({ double_sets: 5 })), { senior: 300, junior: 200 });

    // Extras are not multiplied by the sets
    const welded = await call(sales, 'POST', '/jobs', { job_type_id: install.id, customer_name: 'Weld Co', technician_ids: [senior], single_sets: 4 });
    const welding = (await call(admin, 'GET', '/extra-items')).find((e) => /weld/i.test(e.name));
    await call(sales, 'POST', `/jobs/${welded.id}/extras`, { extra_item_id: welding.id, qty: 1 });
    await finishJob(call, sales, welded.id);
    const w = (await call(admin, 'GET', `/jobs/${welded.id}`)).incentive[0];
    assert.deepEqual([w.base, w.total], [240, 240 + welding.senior_amount]);

    // Warranty cases still pay nothing; other job types and old jobs without sets count once
    assert.deepEqual(pay(await done({ single_sets: 3, under_warranty: true })), { senior: 0, junior: 0 });
    assert.deepEqual(pay(await done({ job_type_id: servicing.id, single_sets: 9 })), { senior: 30, junior: 20 });
    const old = await done({ single_sets: 1 });
    db.prepare('UPDATE jobs SET single_sets = NULL, double_sets = NULL WHERE id = ?').run(old.id);
    assert.deepEqual(pay(await call(admin, 'GET', `/jobs/${old.id}`)), { senior: 60, junior: 40 });

    // Once done, only admin changes the sets; the change is recorded
    await assert.rejects(call(sales, 'PUT', `/jobs/${three.id}`, { single_sets: 9 }), /only admin/);
    await assert.rejects(call(sales, 'PUT', `/jobs/${old.id}`, { single_sets: 9 }), /only admin/);
    await call(sales, 'PUT', `/jobs/${three.id}`, { description: 'typo fixed', single_sets: 2, double_sets: 1 });
    const fixed = await call(admin, 'PUT', `/jobs/${three.id}`, { single_sets: 1, double_sets: 1 });
    assert.deepEqual(pay(fixed), { senior: 120, junior: 80 });
    assert.ok(fixed.logs.some((l) => l.action === 'door_sets' && l.note === 'Door sets: 2 single + 1 double → 1 single + 1 double'));

    // The report and the meeting statement show how it was worked out
    const report = await call(admin, 'GET', '/incentives');
    const mine = report.technicians.find((t) => t.technician_id === senior).jobs.find((j) => j.job_id === three.id);
    assert.deepEqual([mine.sets, mine.rate, mine.base], [2, 60, 120]);
    const statement = statementHtml(report, '2026-12-01 10:00:00');
    assert.match(statement, /Senior rate RM 60\.00 × 2 door sets = RM 120\.00/);
    assert.match(statement, /Share of limit for 3 door sets RM 120\.00/);
  } finally {
    server.close();
  }
});

test('inspection jobs can also generate an inspection report: same content, own heading and file, made separately', async () => {
  const { server, call, login, raw } = await setup();
  try {
    const admin = await login('admin', 'admin123');
    const sales = await login('sales1', 'sales123');
    const tech1 = await login('tech1', 'tech123');
    const t1 = (await call(admin, 'GET', '/users')).find((u) => u.username === 'tech1').id;
    const types = await call(admin, 'GET', '/job-types');
    const inspection = types.find((t) => /inspect/i.test(t.name));
    const servicing = types.find((t) => t.name.startsWith('Servicing'));
    const job = await call(sales, 'POST', '/jobs', { job_type_id: inspection.id, customer_name: 'Survey Co', address: 'Lot 9', technician_ids: [t1] });
    await call(tech1, 'POST', `/jobs/${job.id}/submit-report`, { work_done: 'Measured the opening 2.4m x 2.1m' });

    // Preview: the job report keeps its heading; the inspection report has its own, with the same content
    const jobReport = await (await raw(sales, `/jobs/${job.id}/report.html`)).text();
    const inspReport = await (await raw(sales, `/jobs/${job.id}/report.html?type=inspection`)).text();
    assert.match(jobReport, /<h1>SERVICE REPORT<\/h1>/);
    assert.match(inspReport, /<h1>INSPECTION REPORT<\/h1>/);
    assert.doesNotMatch(inspReport, /SERVICE REPORT/);
    for (const html of [jobReport, inspReport]) {
      assert.match(html, /Survey Co/);
      assert.match(html, /Measured the opening 2\.4m x 2\.1m/);
    }
    // The assigned technician may open it too; a technician not on the job may not
    assert.match(await (await raw(tech1, `/jobs/${job.id}/report.html?type=inspection`)).text(), /INSPECTION REPORT/);

    // PDFs need the salesman's signature, then each comes as its own file
    await assert.rejects(call(sales, 'GET', `/jobs/${job.id}/report.pdf?type=inspection`), /signed/);
    await call(sales, 'POST', `/jobs/${job.id}/salesman-signature`, { signature: SIG });
    const jobPdf = await raw(sales, `/jobs/${job.id}/report.pdf`);
    const inspPdf = await raw(sales, `/jobs/${job.id}/report.pdf?type=inspection`);
    assert.match(jobPdf.headers.get('content-disposition'), new RegExp(`Service-Report-${job.job_no}\.pdf`));
    assert.match(inspPdf.headers.get('content-disposition'), new RegExp(`Inspection-Report-${job.job_no}\.pdf`));
    for (const res of [jobPdf, inspPdf]) {
      assert.equal(res.status, 200);
      assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
    }

    // Only inspection jobs have one; unknown types are refused
    const service = await call(sales, 'POST', '/jobs', { job_type_id: servicing.id, customer_name: 'Service Co' });
    await assert.rejects(call(sales, 'GET', `/jobs/${service.id}/report.pdf?type=inspection`), /Only inspection jobs/);
    await assert.rejects(call(sales, 'GET', `/jobs/${job.id}/report.html?type=other`), /Unknown report type/);
    assert.match(await (await raw(sales, `/jobs/${service.id}/report.html`)).text(), /SERVICE REPORT/);
  } finally {
    server.close();
  }
});
