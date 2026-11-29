// Sends one email to every YakTribe member through Amazon SES, at the account's send
// rate and up to its 24-hour quota. Run it again the next day and it carries on with
// the members not sent to yet.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { GetAccountCommand, SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { escapeHtml } from './bbcode.ts';
import { Progress } from './progress.ts';

const usage = `Usage: npm run notify -- --email <file> [--dry-run] [--test <addresses>] [--limit N]

Emails every member with an address (members whose email already bounces on YakTribe
are left out), most recently active first, one email per address. Each run sends up to
what SES allows for the last 24 hours, so run it once a day until it says everyone has
been sent to. Who was sent to is kept in <REPORT_DIR>/notify-sent.txt by user id, and
addresses SES refuses as malformed in notify-failed.csv; neither is sent to again.

  --email <file>     The email: "Subject: …" on the first line, a blank line, then the text
  --dry-run          Count who would get it and print the email, send nothing
  --test <addresses> Send the email only to these addresses, separated by commas (or repeat --test)
  --limit N          Send at most N emails this run

Settings come from the environment or .env:
  XF_DATABASE_URL, XF_TABLE_PREFIX, REPORT_DIR   as for the import
  AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY        the SES user's access key
  AWS_REGION                                      the SES account's region, for example eu-west-1
  SES_FROM                                        for example "YakTribe <admin@yaktribe.games>"`;

/** SES refusing the address itself (malformed): noted, and the run goes on. Anything else (an unverified sender, a paused account, the quota) stops it. */
const ADDRESS_ERROR = 'BadRequestException';

interface Recipient {
  email: string;
  /** Every account with this address; one email covers them all */
  userIds: number[];
}

/** The email file: a Subject line, a blank line, the text. Paragraphs are split by blank lines. */
export function readEmail(text: string) {
  const [first, ...rest] = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  const subject = /^Subject:\s*(.+)$/i.exec(first)?.[1].trim();
  if (!subject) throw new Error('The email file must start with "Subject: …"');
  const body = rest.join('\n').trim();
  if (!body) throw new Error('The email file has no text after the subject');
  const html = body
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph)
      .replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (link) => `<a href="${link.includes('://') ? '' : 'mailto:'}${link}">${link}</a>`)
      .replace(/\n/g, '<br>')}</p>`)
    .join('\n');
  return { subject, text: body, html };
}

/** One recipient per address, in the order the accounts come (most recently active first). */
export function recipients(users: { user_id: number; email: string }[]): Recipient[] {
  const byEmail = new Map<string, Recipient>();
  for (const user of users) {
    const email = user.email.trim();
    const key = email.toLowerCase();
    const recipient = byEmail.get(key);
    if (recipient) recipient.userIds.push(user.user_id);
    else byEmail.set(key, { email, userIds: [user.user_id] });
  }
  return [...byEmail.values()];
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Add it to .env or the environment.`);
  return value;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const fmt = (n: number) => n.toLocaleString('en-US');

async function main() {
  const { values } = parseArgs({
    options: {
      email: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      test: { type: 'string', multiple: true },
      limit: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || !values.email) {
    console.log(usage);
    return;
  }
  if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) throw new Error('--limit must be a whole number above 0');
  const email = readEmail(readFileSync(values.email, 'utf8'));

  const reportDir = process.env.REPORT_DIR || 'reports';
  const sentFile = join(reportDir, 'notify-sent.txt');
  const failedFile = join(reportDir, 'notify-failed.csv');
  // Sent, or rejected by SES (a bad address isn't tried again): user ids at the start of each line
  const done = new Set([sentFile, failedFile].flatMap((file) => (existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').flatMap((line) => line.split(',')[0].split(' ').filter(Boolean).map(Number))
    : [])));

  let due: Recipient[];
  const testAddresses = (values.test ?? []).flatMap((value) => value.split(',')).map((address) => address.trim()).filter(Boolean);
  if (testAddresses.length) {
    due = testAddresses.map((address) => ({ email: address, userIds: [] }));
  } else {
    const xf = await mysql.createConnection({ uri: env('XF_DATABASE_URL'), charset: 'utf8mb4' });
    const [users] = await xf.query<({ user_id: number; email: string } & RowDataPacket)[]>(
      `SELECT user_id, email FROM ${process.env.XF_TABLE_PREFIX || 'xf_'}user
       WHERE email LIKE '%_@_%' AND user_state <> 'email_bounce' ORDER BY last_activity DESC, user_id`,
    );
    await xf.end();
    const all = recipients(users);
    due = all.filter((recipient) => !recipient.userIds.some((id) => done.has(id)));
    console.log(`${fmt(users.length)} members with an address, ${fmt(all.length)} different addresses, ${fmt(due.length)} not sent to yet.`);
  }

  if (values['dry-run']) {
    console.log(`\nSubject: ${email.subject}\n\n${email.text}\n\nDry run: nothing was sent.`);
    return;
  }
  if (!due.length) {
    console.log('Everyone has been sent to.');
    return;
  }

  // More retries than the SDK's 3, so a passing network or throttling error doesn't end a day's run
  const ses = new SESv2Client({ region: env('AWS_REGION'), maxAttempts: 6 });
  const { SendQuota: quota } = await ses.send(new GetAccountCommand({}));
  // -1 means no daily limit
  const max = quota?.Max24HourSend ?? 0;
  const left = max < 0 ? Infinity : Math.max(0, Math.floor(max - (quota?.SentLast24Hours ?? 0)));
  const rate = Math.max(1, Math.floor(quota?.MaxSendRate ?? 1));
  const batch = due.slice(0, Math.min(left, values.limit ? Number(values.limit) : Infinity));
  if (!batch.length) {
    console.log('The SES quota for the last 24 hours is used up. Run it again later.');
    return;
  }
  console.log(`SES allows ${left === Infinity ? 'any number' : fmt(left)} more in the last 24 hours, ${rate} a second. Sending ${fmt(batch.length)}.`);

  mkdirSync(reportDir, { recursive: true });
  const from = env('SES_FROM');
  const progress = new Progress('Emails', batch.length);
  let delivered = 0;
  let rejected = 0;
  let stop: unknown = null;
  for (let i = 0; i < batch.length && !stop; i += rate) {
    const started = Date.now();
    await Promise.all(batch.slice(i, i + rate).map(async (recipient) => {
      try {
        await ses.send(new SendEmailCommand({
          FromEmailAddress: from,
          Destination: { ToAddresses: [recipient.email] },
          Content: {
            Simple: {
              Subject: { Data: email.subject, Charset: 'UTF-8' },
              Body: { Text: { Data: email.text, Charset: 'UTF-8' }, Html: { Data: email.html, Charset: 'UTF-8' } },
            },
          },
        }));
      } catch (error) {
        if (!(error instanceof Error && error.name === ADDRESS_ERROR)) {
          stop ??= error;
          return;
        }
        rejected++;
        appendFileSync(failedFile, `${recipient.userIds.join(' ')},"${error.message.replace(/\s+/g, ' ').replace(/"/g, '""')}"\n`);
        progress.tick();
        return;
      }
      delivered++;
      if (recipient.userIds.length) appendFileSync(sentFile, recipient.userIds.map((id) => `${id}\n`).join(''));
      progress.tick();
    }));
    await sleep(Math.max(0, 1000 - (Date.now() - started)));
  }
  progress.finish();

  console.log(`Sent ${fmt(delivered)}.${rejected ? ` SES rejected ${fmt(rejected)}, listed in ${failedFile} and not tried again.` : ''}`);
  if (stop) {
    const error = stop instanceof Error ? `${stop.name}: ${stop.message}` : String(stop);
    throw new Error(`SES stopped the run (${error}). What was sent is kept; run it again once that is sorted.`);
  }
  if (!testAddresses.length) {
    const remaining = due.length - delivered - rejected;
    console.log(remaining ? `${fmt(remaining)} still to send: run it again in 24 hours.` : 'Everyone has been sent to.');
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
