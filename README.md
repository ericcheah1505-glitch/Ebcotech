# Ebcotech Autodoor – Job & Technician App

A mobile-friendly website (works like an app on Android phones, with a full office layout on PCs):

- `server/` – the central database + API (Node.js, SQLite file in `server/data/autodoor.db`), the service report PDF (headless Chrome), Excel exports, and it serves the website.
- `web/` – the website (Next.js + Tailwind, built as static files into `web/out`). Phones: same screens as the old phone app, bottom tabs. PCs (wider than 1024 px): left menu, dashboard, jobs table with filters and side panel, incentive table, Excel downloads.
- `mobile/` – the earlier Expo phone app, kept for reference; no longer needed.

## Run it (testing on the office Wi-Fi)

1. Build the website once (again after changing it):
   ```
   cd web
   npm run build
   ```
2. Start the server (keep this window open):
   ```
   cd server
   npm start
   ```
   It prints the address, e.g. `http://192.168.110.236:4000`. Open it in Chrome on any phone/PC on the same Wi-Fi
   (on this laptop: http://localhost:4000). On Android, Chrome menu → **Add to Home screen** gives an app icon.
   If phones can't connect, allow Node.js / port 4000 through Windows Firewall.

While changing the website, `npm run dev` in `web/` gives a live preview at http://localhost:3000 (talks to the server on port 4000).

## Starter logins (change these passwords under More > Staff)

| Role | Username | Password |
|---|---|---|
| Admin | admin | admin123 |
| Salesman | sales1 | sales123 |
| Technician (senior) | tech1 | tech123 |
| Technician (junior) | tech2 | tech123 |

## How it works

- **Job posting** – salesman/admin posts a job (type, customer, site, date/time) and assigns technicians.
- **Technicians take jobs themselves** – a job posted without technicians appears on every technician's Today as **Available jobs** (job type, model, date and area only – no customer, street or phone until it is theirs). **Take this job** puts it in their schedule; team jobs (e.g. installation, 2 technicians) let the rest **Join** until the places are full; **Give this job back** works until the job is started. A salesman can still assign technicians directly (jobs assigned that way are not open to others). Places per job come from **More > Job types & incentive rates > Technicians per job**; only admin can change it for one job (Edit job > Technicians needed).
- **Site check-in** – tapping **Start job (check in)** (and **I'm on site** for the rest of the team) records each technician's arrival time and phone location. The office sees times and map links; the report prints "Site check-in: Ali 09:12 · Ben 09:20" with a line that the customer confirms the technicians attended; the incentive statement has a **Team** column (people on the job, how many checked in) with a warning when it is more than the job type normally needs.
- **Technician** – sees own schedule, taps Start, then **Submit job report** (work done, working time, technician signature, customer chop & signature – each signature is saved the moment it is signed), or **KIV** with reason & follow-up date.
- **Salesman** – checks the report, **signs it** (required), then **Mark job as done**. Only the job's own salesman can do this – whoever posted it (or the salesman admin chose / moved it to); other salesmen and admin see the report but can't sign or approve it. A job made by a service contract belongs to whoever signs it first. The PDF can only be shared after the salesman signs.
- **Automation** – when marked done, the finish time (when the technician submitted) and **warranty end date** are recorded automatically.
- **Warranty** – each job has a **Warranty** choice (job form and again at Mark done): **Default** (the job type's months: installation 1 year, servicing and repair 3 months), **1 year · controller / motor replaced** for service jobs, or **Other** for a special case. Changing it on a completed job moves the end date.
- **Warranty follow-up** (More / PC menu, count on Today) – customers whose warranty ends in the next 30 / 60 / 90 days or ended in the last 30. WhatsApp (ready message) and Call mark them **contacted** automatically; **quoted**, **call back later** (shown on Today on that date) and **declined** take one tap; **+ Create servicing job / service contract** copies the customer and marks them **booked**. Salesmen see their own customers, admin everyone; customers on an active service contract are left out.
- **Service contracts** – a servicing job is auto-created 14 days before each due date (checked when the server starts and whenever someone opens Today – no timer, so the host may sleep when unused); completing it moves the contract to the next due date.
- **Reminders** – Today screen shows overdue / today / tomorrow / KIV / unassigned / contract services due / warranty follow-up and call-backs; the phone schedules local notifications (8am summary, 1 hour before each timed job, 6pm "tomorrow" preview).
- **Service report PDF** – matches the paper SERVICE REPORT (EBCOTECH Machinery header, model / door / brand / job type ticks, INV/DO No., problems & work done, three signatures). Share via WhatsApp / email or Print / Save as PDF. **Inspection jobs** (job type containing "Inspect") also get an **Inspection report**: the same content headed INSPECTION REPORT, with its own View / Share / Print buttons and file (Inspection-Report-J….pdf), made separately from the job report. Same rule: the PDF is available once the salesman has signed.
- **Search** – Jobs tab finds any job by INV/DO No. (case, spaces and dashes ignored), customer, job no. or address.
- **Photos** – two steps on each job: **① Before service** (on arrival, before touching anything) and **② After service** (work finished). Every photo needs a description. Camera or gallery, shrunk on the phone before upload. The PDF prints them on separate BEFORE SERVICE and AFTER SERVICE attachment pages, 4 per page.
- **Login expiry** – a phone must log in again after 30 minutes without using the app (only counts while the app is closed or in the background). Admin can change this in More → Settings and can log a person out of all phones (More → Staff).
- **Staff accounts** – admin creates accounts with a **temporary password**; each person must choose their own at first login (More → Change my password any time). Admin resets also give a temporary password. The last active admin can't be switched off or demoted.
- **Someone leaving** – More → Staff → the person: **Open jobs → Move all to…** hands their unfinished jobs to someone else in one step (reports a technician already submitted stay theirs), then switch **Active** off. All their past jobs, reports, photos and incentive stay.
- **Door sets** – an installation job (job type with "Install" in its name) needs the number of **single** and **double** door sets, set with + / − buttons (at least 1; installation jobs posted earlier can be edited without). Shown on the job, the technicians' Available jobs list, the jobs table, Excel and the service report. Incentive is paid per set (see Incentive); once a job is done only admin can change its sets, and every change is written in the job history.
- **Installed models** – Incentive tab → Installed models: count of door sets installed per model and single/double door for any period (a job without a set count counts as 1). Admin can let salesmen see it (More → Settings).
- **Money is admin-only** – technicians (and salesmen) never see incentive amounts, rates, job limits or adjustments: no Incentive tab, no incentive section on jobs, and the server doesn't even send them. Only the admin sees the Incentive tab, statements and Excel.
- **Incentive** – per technician on each completed job:
  `base rate for job type (senior or junior) x door sets` + `extra situations x qty (welding, after-hours, outstation…, senior/junior amounts)` + `admin adjustments with reason` (for one-off special cases, can be negative).
  Technician grade is frozen at completion, so promotions don't change past incentive. Rates are edited under More > Job types & incentive rates.
  - **Under warranty** jobs pay no incentive. When posting a job, the app checks for earlier jobs at the same customer/address still in warranty and switches this on automatically. Staff can switch it off.
  - **Door sets** (installations): the senior / junior rate is paid to each technician for **every door set**; single and double doors pay the same. Extras (welding) and adjustments are not multiplied. A job without a set count counts as 1.
  - **Limit**: a job type (or one job) can have a maximum. For installations it is **per door set** (RM200): if the technicians' rates for one set add up to more, for example heavy glass needing 3–5 people, the limit × number of sets is shared equally. For other job types it is per job. Welding is paid per person on top.
  - Inspection is done by the salesman, so its rate is RM0.

## Tests

```
cd server
npm test
```

## Going live (daily use)

Live setup: server on **AWS Lightsail (Singapore)** at **https://app.gwgewalt.com**; Android staff install from a download link, iPhone staff through **TestFlight**.

### What you (the owner) need to do – accounts and payments
(Staff phones are all Android and the system is a website, so **no Expo or Apple account is needed**.)
1. **AWS Lightsail** (lightsail.aws.amazon.com): create an AWS account, then **Create instance**:
   - Region **Singapore**, platform **Linux/Unix**, blueprint **OS only → Ubuntu 24.04 LTS**, plan with **2 GB RAM** (about USD 12/month).
   - After it starts: **Networking → Create static IP** and attach it; in the instance's **Networking → IPv4 firewall** add **HTTPS (443)** (HTTP 80 and SSH 22 are open by default).
   - **Snapshots → Enable automatic snapshots** (daily copy of the whole server).
   - Download the **SSH key** (Account → SSH keys → default key for Singapore) and save it as `deploy/keys/lightsail.pem`.
2. **Web address**: ask whoever manages **gwgewalt.com** to add a DNS record: type **A**, name **app**, value = the Lightsail static IP.
3. Tell Claude the **static IP**, and share logins only when a step needs them – never paste passwords into chat.

### What Claude does (with your OK at each step)
4. Clear the test jobs: `cd server && node scripts/clear-test-jobs.js --yes` (makes a backup first; keeps staff, rates and settings).
5. Put `SERVER_IP` in `deploy/config.sh`, then set up the server and upload the app + database: `bash deploy/first-time.sh`.
6. Check `https://app.gwgewalt.com/api/health` from a phone on mobile data.
7. Send staff the link **https://app.gwgewalt.com** – on Android: open in Chrome → menu → **Add to Home screen**.

### Before staff start
8. As admin: add every staff member with their own login (More → Staff), set grades, make `sales1`, `tech1`, `tech2` inactive, change the admin password.
9. Run the app alongside paper for 1–2 weeks and compare incentive totals at month end.

### Updating after going live
- Any change (server or screens): `bash deploy/deploy.sh` – runs the tests, backs up the live database, builds and uploads the website and server, restarts. Staff see the new version next time the page loads.
- Extra copy of the data on the laptop: `bash deploy/download-backup.sh`.
- The server also keeps 30 days of daily database backups in `/opt/ebcotech/backups`; job photos (in `/opt/ebcotech/data/photos`) are covered by Lightsail's daily snapshots and by `download-backup.sh`.
