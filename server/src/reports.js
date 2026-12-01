// What was installed (or serviced) in a period: completed jobs grouped by model and
// single/double door, with the jobs behind each count. Installation jobs count every door set.
import { hasSets } from './doors.js';

export function installedSummary(db, from, to, { jobTypeId = null, technicianId = null, salesmanId = null } = {}) {
  const where = [`j.status = 'completed'`, 'substr(j.completed_at, 1, 10) BETWEEN ? AND ?'];
  const params = [from, to];
  if (jobTypeId) {
    where.push('j.job_type_id = ?');
    params.push(jobTypeId);
  }
  if (technicianId) {
    where.push('EXISTS (SELECT 1 FROM job_technicians x WHERE x.job_id = j.id AND x.user_id = ?)');
    params.push(technicianId);
  }
  if (salesmanId) {
    where.push('(j.salesman_id = ? OR j.created_by = ?)');
    params.push(salesmanId, salesmanId);
  }
  const jobs = db
    .prepare(
      `SELECT j.id AS job_id, j.job_no, j.customer_name, j.address, j.completed_at, j.inv_do_no,
              j.product_model, j.product_variant, j.single_sets, j.double_sets, j.product_brand, jt.name AS job_type,
              (SELECT GROUP_CONCAT(u.name, ', ') FROM job_technicians x JOIN users u ON u.id = x.user_id
                WHERE x.job_id = j.id) AS technicians
       FROM jobs j JOIN job_types jt ON jt.id = j.job_type_id
       WHERE ${where.join(' AND ')}
       ORDER BY j.completed_at DESC`
    )
    .all(...params);

  const groups = new Map();
  let total = 0;
  for (const job of jobs) {
    const model = job.product_model?.trim() || null;
    // A job with a set count can add to both the single and the double group; any other job counts once.
    const parts = hasSets(job)
      ? [
          ['SINGLE', job.single_sets ?? 0],
          ['DOUBLE', job.double_sets ?? 0],
        ].filter(([, n]) => n > 0)
      : [[model ? job.product_variant || null : null, 1]];
    for (const [variant, n] of parts) {
      const key = `${model ?? ''}|${variant ?? ''}`;
      if (!groups.has(key)) groups.set(key, { model, variant, count: 0, jobs: [] });
      const g = groups.get(key);
      g.count += n;
      g.jobs.push({ ...job, sets: hasSets(job) ? n : null });
      total += n;
    }
  }
  // Most installed first; jobs with no model recorded go last.
  const by_model = [...groups.values()].sort(
    (a, b) => (a.model === null) - (b.model === null) || b.count - a.count || String(a.model).localeCompare(String(b.model))
  );
  return { from, to, total, job_total: jobs.length, by_model };
}
