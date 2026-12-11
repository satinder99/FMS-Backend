// [BACKEND · Express · DEV ONLY] src/dev/sendTestEmail.js
// Pretends to be Amazon SES for local testing: builds (or reads) an email, stores it like SES would, and runs it through the
// SAME pipeline the real worker uses (Email/emailIngest.js). No AWS, no domain, no queue and no worker process are needed.
//
//   node src/dev/sendTestEmail.js --list                       show the organizations' receiving addresses
//   node src/dev/sendTestEmail.js --org ADDRESS --from SENDER --driver DRIVER_EMAIL --pdf FILE.pdf [options]
//   node src/dev/sendTestEmail.js --org ADDRESS --eml saved-email.eml [options]
//
// Options (all optional unless shown above):
//   --subject "Driver Itinerary"   --cc a@x.com (repeat)   --to b@x.com (repeat, extra To addresses)   --body "text"
//   --bcc-org        keep the organization address OUT of the To header (it still receives the email, as with Bcc)
//   --message-id <id>              reuse an id to test "same email twice"
//   --pdf FILE (repeat)            attach more than one PDF
//   --dkim/--dmarc/--spf/--spam/--virus  PASS|FAIL|GRAY   what "SES" says about the email (default PASS; try --dkim FAIL --dmarc FAIL)
//
// Run it from the SAME folder as the API (so both use the same ./uploads folder), with STORAGE_DRIVER=disk in .env.
// It refuses to run when NODE_ENV=production.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

if (process.env.NODE_ENV === 'production') {
  console.error('This is a development tool and will not run with NODE_ENV=production.');
  process.exit(1);
}

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
  const out = { _: [] };
  const repeatable = new Set(['pdf', 'cc', 'to']);
  const flags = new Set(['list', 'bcc-org', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const k = a.slice(2);
    if (flags.has(k)) { out[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined) throw new Error(`--${k} needs a value.`);
    if (repeatable.has(k)) (out[k] = out[k] || []).push(v);
    else out[k] = v;
  }
  return out;
}

const clean = (s) => String(s).replace(/[\r\n]+/g, ' ').trim(); // never let a value inject extra header lines
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const wrap76 = (b64) => b64.replace(/(.{76})/g, '$1\r\n');

/** A plain MIME email with a text body and the PDFs attached, the same shape a mail program produces. */
function buildEmail({ from, to, cc, subject, body, messageId, pdfs }) {
  const boundary = `----=_fms_${crypto.randomBytes(8).toString('hex')}`;
  const head = [
    `From: ${clean(from)}`,
    `To: ${to.map(clean).join(', ')}`,
    ...(cc.length ? [`Cc: ${cc.map(clean).join(', ')}`] : []),
    `Subject: ${encodeHeader(clean(subject))}`,
    `Message-ID: ${clean(messageId)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].join('\r\n');
  const parts = [`--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n${body}\r\n`];
  for (const file of pdfs) {
    const name = path.basename(file).replace(/[^A-Za-z0-9._ -]/g, '_');
    parts.push(
      `--${boundary}\r\nContent-Type: application/pdf; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\n` +
        `Content-Transfer-Encoding: base64\r\n\r\n${wrap76(fs.readFileSync(file).toString('base64'))}\r\n`
    );
  }
  return Buffer.from(`${head}\r\n\r\n${parts.join('')}--${boundary}--\r\n`, 'latin1');
}

// ---------------------------------------------------------------- main
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pool = require('../config/dbConfig');
  try {
    if (args.help || process.argv.length <= 2) {
      console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 20).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      return;
    }

    if (args.list) {
      const { rows } = await pool.query(
        `SELECT o.name, a.address, a.enabled FROM org_inbound_addresses a JOIN organizations o ON o.id = a.org_id ORDER BY o.name`
      );
      if (rows.length === 0) console.log('No organization has a receiving address yet. Set INBOUND_EMAIL_DOMAIN (e.g. orders.local) in .env and create the address from the organization\'s "Email set-up" page.');
      for (const r of rows) console.log(`${r.name.padEnd(30)} ${r.address}${r.enabled ? '' : '   (switched off)'}`);
      return;
    }

    const org = args.org && String(args.org).trim().toLowerCase();
    if (!org) throw new Error('--org <the organization\'s receiving address> is required. Run with --list to see them.');

    let raw;
    if (args.eml) {
      raw = fs.readFileSync(args.eml);
    } else {
      if (!args.from) throw new Error('--from <the outside dispatcher\'s email> is required.');
      if (!args.pdf || args.pdf.length === 0) throw new Error('--pdf <file.pdf> is required (or use --eml).');
      for (const f of args.pdf) if (!fs.existsSync(f)) throw new Error(`PDF not found: ${f}`);
      const to = [...(args.driver ? [args.driver] : []), ...(args.to || [])];
      if (!args['bcc-org']) to.push(org);
      raw = buildEmail({
        from: args.from, to, cc: args.cc || [],
        subject: args.subject === undefined ? 'Driver Itinerary' : args.subject,
        body: args.body || 'Please find the driver itinerary attached.',
        messageId: args['message-id'] || `<dev-${Date.now()}-${crypto.randomBytes(4).toString('hex')}@local.test>`,
        pdfs: args.pdf,
      });
    }

    const verdict = (name) => String(args[name] || 'PASS').toUpperCase();
    const verdicts = { spf: verdict('spf'), dkim: verdict('dkim'), dmarc: verdict('dmarc'), spam: verdict('spam'), virus: verdict('virus') };

    // Do exactly what SES + the worker do: keep the whole email in storage under inbound/raw/, then ingest it.
    const { getStorage } = require('../Storage');
    const { ingestRaw } = require('../Email/emailIngest');
    const rawKey = `inbound/raw/dev-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    await getStorage().put({ key: rawKey, body: raw, contentType: 'message/rfc822' });
    await ingestRaw({ rawKey, raw, recipients: [org], verdicts, receivedAt: new Date().toISOString() });

    const { rows } = await pool.query(
      `SELECT id, status, reason_code, reason, trip_number, order_id FROM inbound_emails WHERE s3_raw_key = $1 ORDER BY id`, [rawKey]
    );
    for (const r of rows) {
      console.log(`\nEmail #${r.id}: ${r.status.toUpperCase()}${r.reason_code ? ` (${r.reason_code})` : ''}${r.trip_number ? `  itinerary ${r.trip_number}` : ''}`);
      if (r.order_id) console.log(`  -> order ORD-${String(r.order_id).padStart(6, '0')}`);
      if (r.reason) console.log(`  ${r.reason}`);
    }
    console.log('\nOpen the Emails screen to see it (dispatcher: Emails; admin: organization -> Emails).');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
