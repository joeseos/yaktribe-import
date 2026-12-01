// Sends one email to every YakTribe member whose posts are imported, through Amazon SES's SMTP interface, at a set
// rate and up to a daily limit. Run it again the next day and it carries on with the
// members not sent to yet.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import nodemailer from 'nodemailer';
import { escapeHtml } from './bbcode.ts';
import { loadMapping } from './mapping.ts';
import { Progress } from './progress.ts';

const usage = `Usage: npm run notify -- --email <file> [--dry-run] [--test <addresses>] [--limit N]

Emails every member who wrote a visible post in a forum the mapping imports (members whose
email already bounces on YakTribe are left out), most recently active first, one email per
address. Each run sends up to the daily limit, counting what was sent in the last 24 hours,
so run it once a day until it says everyone has been sent to. Who was sent to, and when, is kept in
<REPORT_DIR>/notify-sent.txt by user id, and addresses SES won't take in
notify-failed.csv; neither is sent to again. Any SES error stops the run.

  --email <file>     The email: "Subject: …" on the first line, a blank line, then the text
  --dry-run          Count who would get it and print the email, send nothing
  --test <addresses> Send the email only to these addresses, separated by commas (or repeat --test)
  --limit N          Send at most N emails this run

Settings come from the environment or .env:
  XF_DATABASE_URL, XF_TABLE_PREFIX, MAPPING, REPORT_DIR   as for the import
  SMTP_USER, SMTP_PASSWORD   the SES SMTP credentials
  SES_REGION                 the SES account's region, for example eu-west-1
  SES_FROM                   for example "YakTribe <admin@yaktribe.games>"
  SES_DAILY_LIMIT            the account's 24-hour quota, default 50000
  SES_RATE                   the account's emails a second, default 14`;

/** What SES takes as a recipient: plain ASCII, one @, a dotted domain. Others are listed and never sent. */
const SENDABLE = /^[!#-'*+\-/-9=?A-Z^-~]+(?:\.[!#-'*+\-/-9=?A-Z^-~]+)*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const LINK = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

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
  // Links are found in the plain text, then each piece is escaped
  const linked = (paragraph: string) => paragraph.split(new RegExp(`(${LINK.source})`)).map((piece, i) => (i % 2
    ? `<a href="${escapeHtml(piece.includes('://') ? piece : `mailto:${piece}`)}">${escapeHtml(piece)}</a>`
    : escapeHtml(piece).replace(/\n/g, '<br>'))).join('');
  const html = body.split(/\n{2,}/).map((paragraph) => `<p>${linked(paragraph)}</p>`).join('\n');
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

function positive(name: string, value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${name} must be a whole number above 0`);
  return Number(value);
}

const DAY = 24 * 60 * 60 * 1000;
const ATTEMPTS = 3;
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
    if (!values.help) process.exitCode = 1;
    return;
  }
  const limit = values.limit === undefined ? Infinity : positive('--limit', values.limit);
  const email = readEmail(readFileSync(values.email, 'utf8'));

  const reportDir = process.env.REPORT_DIR || 'reports';
  const sentFile = join(reportDir, 'notify-sent.txt');
  const failedFile = join(reportDir, 'notify-failed.csv');
  // One line per email: the user ids it went to (none for a test), then when
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
  const ids = (line: string) => line.split(',')[0].split(' ').filter(Boolean).map(Number);
  const sentLines = lines(sentFile);
  const done = new Set([...sentLines, ...lines(failedFile)].flatMap(ids));

  let due: Recipient[];
  const testAddresses = (values.test ?? []).flatMap((value) => value.split(',')).map((address) => address.trim()).filter(Boolean);
  if (testAddresses.length) {
    due = testAddresses.map((address) => ({ email: address, userIds: [] }));
  } else {
    const forumIds = [...loadMapping(process.env.MAPPING || 'mapping.csv').forums.keys()];
    const t = (table: string) => `${process.env.XF_TABLE_PREFIX || 'xf_'}${table}`;
    const xf = await mysql.createConnection({ uri: env('XF_DATABASE_URL'), charset: 'utf8mb4' });
    // Only members whose posts the import brings over: a visible post in a visible thread of a mapped forum
    const [users] = await xf.query<({ user_id: number; email: string } & RowDataPacket)[]>(
      `SELECT user_id, email FROM ${t('user')}
       WHERE email LIKE '%_@_%' AND user_state <> 'email_bounce' AND user_id IN (
         SELECT p.user_id FROM ${t('post')} p JOIN ${t('thread')} th ON th.thread_id = p.thread_id
         WHERE p.message_state = 'visible' AND th.node_id IN (?) AND th.discussion_state = 'visible' AND th.discussion_type <> 'redirect')
       ORDER BY last_activity DESC, user_id`,
      [forumIds],
    );
    await xf.end();
    const all = recipients(users);
    const unsendable = all.filter((recipient) => !SENDABLE.test(recipient.email) && !recipient.userIds.some((id) => done.has(id)));
    if (unsendable.length) {
      mkdirSync(reportDir, { recursive: true });
      appendFileSync(failedFile, unsendable.map((recipient) => `${recipient.userIds.join(' ')},"not an address SES takes"\n`).join(''));
      for (const recipient of unsendable) for (const id of recipient.userIds) done.add(id);
    }
    due = all.filter((recipient) => !recipient.userIds.some((id) => done.has(id)));
    console.log(`${fmt(users.length)} forum posters with an address, ${fmt(all.length)} different addresses, ${fmt(due.length)} not sent to yet.`
      + (unsendable.length ? ` Addresses SES won't take: ${fmt(unsendable.length)}, listed in ${failedFile}.` : ''));
  }

  if (values['dry-run']) {
    console.log(`\nSubject: ${email.subject}\n\n${email.text}\n\nDry run: nothing was sent.`);
    return;
  }
  if (!due.length) {
    console.log('Everyone has been sent to.');
    return;
  }

  const rate = positive('SES_RATE', process.env.SES_RATE || '14');
  const since = Date.now() - DAY;
  const sentToday = sentLines.filter((line) => Date.parse(line.split(',')[1]) > since).length;
  const dailyLimit = positive('SES_DAILY_LIMIT', process.env.SES_DAILY_LIMIT || '50000');
  const left = Math.max(0, dailyLimit - sentToday);
  const batch = due.slice(0, Math.min(left, limit));
  if (!batch.length) {
    console.log(`The daily limit is used up: ${fmt(sentToday)} sent in the last 24 hours. Run it again later.`);
    return;
  }

  const smtp = nodemailer.createTransport({
    host: `email-smtp.${env('SES_REGION')}.amazonaws.com`,
    port: 587,
    requireTLS: true,
    auth: { user: env('SMTP_USER'), pass: env('SMTP_PASSWORD') },
    pool: true,
    maxConnections: Math.min(rate, 10),
  });
  try {
    await smtp.verify();
    console.log(`Sent ${fmt(sentToday)} in the last 24 hours, ${fmt(left)} left of SES_DAILY_LIMIT ${fmt(dailyLimit)}, at ${rate} a second. Sending ${fmt(batch.length)}.`);

    mkdirSync(reportDir, { recursive: true });
    const from = env('SES_FROM');
    /** A 4xx reply (throttling) is tried again. Anything else isn't: a dropped connection may already have sent it. */
    const send = async (to: string) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await smtp.sendMail({ from, to, subject: email.subject, text: email.text, html: email.html });
        } catch (error) {
          const code = (error as { responseCode?: number }).responseCode;
          if (attempt >= ATTEMPTS || !code || code >= 500) throw error;
          await sleep(2000 * attempt);
        }
      }
    };
    const progress = new Progress('Emails', batch.length);
    let delivered = 0;
    let stop = null as { error: unknown; recipient: Recipient } | null;
    for (let i = 0; i < batch.length && !stop; i += rate) {
      const started = Date.now();
      await Promise.all(batch.slice(i, i + rate).map(async (recipient) => {
        try {
          await send(recipient.email);
        } catch (error) {
          stop ??= { error, recipient };
          return;
        }
        delivered++;
        appendFileSync(sentFile, `${recipient.userIds.join(' ')},${new Date().toISOString()}\n`);
        progress.tick();
      }));
      await sleep(Math.max(0, 1000 - (Date.now() - started)));
    }
    progress.finish();

    console.log(`Sent ${fmt(delivered)}.`);
    if (stop) {
      const { error, recipient } = stop;
      const code = (error as { code?: string }).code;
      const reason = error instanceof Error ? `${code ? `${code}: ` : ''}${error.message}` : String(error);
      throw new Error(`SES stopped the run at user ${recipient.userIds.join(', ') || recipient.email} (${reason}). What was sent is kept; run it again once that is sorted.`);
    }
    if (!testAddresses.length) {
      const remaining = due.length - delivered;
      console.log(remaining ? `${fmt(remaining)} still to send: run it again in 24 hours.` : 'Everyone has been sent to.');
    }
  } finally {
    smtp.close();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
