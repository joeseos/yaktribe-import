# yaktribe-import

Imports the YakTribe XenForo 2 forum into the Munda Manager forum.

It's a command-line tool. It reads a MariaDB/MySQL copy of the XenForo database and writes straight to a Munda Manager Postgres database. It shows progress for each step, and at the end it writes a report (HTML and JSON) listing what was read, written and skipped, and why.

Everything runs in one transaction. A failure, or a `--dry-run`, leaves Munda Manager as it was, except that the import's own tables (`sql/import-schema.sql`) are created first if they're missing. Running it again replaces the previous import rather than adding to it, and the threads get new numbers.

## What it imports

| XenForo | Munda Manager |
| --- | --- |
| Threads in the forums listed in `mapping.csv` (visible ones that have at least one visible post; redirects are skipped) | `forum_threads` in the mapped category, numbered after the app's own threads in YakTribe's order. `yaktribe.thread_map` keeps the old id, so old thread URLs can redirect |
| Visible posts, BB code converted to the app's HTML, smilies to emoji | `forum_posts`, numbered in thread order, with their original dates |
| Post authors | `forum_imported_authors`, linked to a Munda Manager profile when the email matches a confirmed account |
| Likes (reaction 1) from members who also wrote an imported post | `forum_post_likes` for matched accounts; other authors' likes wait in `yaktribe.pending_likes` until the person claims their YakTribe posts. `like_count` counts both. Likes from members with no imported post are left out |
| Thread polls and their votes from members who also wrote an imported post | `forum_posts.poll` on the opening post (as Munda Manager's editor writes it, above the post) and `forum_poll_votes`, by the matched account or else the imported author until the person claims their YakTribe posts. A poll's close date becomes its last day. Votes from members with no imported post are left out |
| The forum, its tags and its prefix, through `mapping.csv` | `forum_tags` and `forum_thread_tags` |
| Image attachments of imported posts, and public gallery images and albums the posts embed with `[GALLERY]` | Images from the image bucket, plus a list of the files to copy there (see [Images](#images)) |

It leaves out edit history, private messages, permissions, other reactions, and file attachments, which become *[attachment not migrated]*. An embedded gallery album shows every public image in it, since Munda Manager has no albums. Private or members-only gallery items and albums become *[gallery item not migrated]*. https images stay as hotlinked images; http images become links. Links to YakTribe threads and posts that were imported point at their new pages. Polls outside Munda Manager's 2 to 25 answers (none on YakTribe) show their results as text instead. A poll that allowed up to N answers allows any number, as Munda Manager has no such limit. The import needs Munda Manager's poll migrations (#2518, #2519).

## Mapping

Copy `mapping.example.csv` to `mapping.csv`, or `mapping.yaktribe.csv` for the agreed YakTribe structure. Only forums listed there are imported, and only tags and prefixes listed there become tags.

```csv
source,key,category,tags,category_name
forum,2,n26-rules-gang-discussion,Necromunda
forum,3,rules-mechanics,,Rules & Mechanics
tag,campaign,,Campaigns
prefix,1,,Battle Report
```

- `forum`: a XenForo `node_id`, the Munda Manager category slug its threads go into, and optional tags. Separate several tags with `;`. A category that doesn't exist yet is created with `category_name`, or a name made from the slug, and the report says so.
- `tag`: a XenForo tag, and the tags it becomes.
- `prefix`: a XenForo `prefix_id`, and the tags it becomes.
- `move`: words separated by `;`, the category slug, and the category slugs it takes threads from. A thread from one of those categories goes into this category instead when one of the words, or its plural, is a whole word in its title or in one of its XenForo tags, in any case. For example `move,battle report;batrep,battle-reports,musings;hive-lore`. The report counts the threads moved.

The report lists the forums, tags and prefixes that aren't in the mapping, so you can see what was left out.

## Running it

Needs Node 22.18 or newer.

```sh
npm install
cp .env.example .env              # then fill in both database URLs
cp mapping.example.csv mapping.csv
npm run import -- --dry-run       # every step, then roll back
npm run import -- --limit-threads 200
npm run import
```

`npm run import -- --help` lists the options. Reports go to `reports/`.

Connect to Postgres as `postgres` (the database owner). The import turns off the forum triggers on `forum_threads`, `forum_posts` and `forum_post_likes` while it runs, then recounts what they would have kept.

### On the VPS

Run it from the VPS terminal (as root, over SSH or in Coolify's server terminal). Both databases run there, so no tunnel is needed. There's no web page: you start it with a command, watch the progress lines, and open the HTML report afterwards.

The server doesn't need Node installed. A throwaway Node container runs it:

```sh
git clone https://github.com/joeseos/yaktribe-import.git && cd yaktribe-import
cp .env.example .env              # then fill in both database URLs
cp mapping.yaktribe.csv mapping.csv
tmux new -s import                # keeps the import running if SSH drops; reattach with: tmux attach -t import
docker run --rm -it --network host -v "$PWD":/app -w /app node:22 \
  sh -c "npm ci && npm run import -- --dry-run"
```

Run the same `docker run` without `--dry-run` for the real import. To update the tool later, run `git pull`.

`--network host` lets the container reach the databases on the server's `localhost` ports, so `.env` uses `localhost` and the ports the MariaDB and Supabase Postgres containers publish.

The report lands in `reports/` on the server. To open it, copy it to your computer:

```sh
scp root@<vps>:yaktribe-import/reports/import-*.html .
```

1. Load the YakTribe dump into the MariaDB container.
2. Do a dry run against the test Supabase, read the report, and fix the mapping until it looks right.
3. Do the real import into the test Supabase and check the forum in the test app.

Never point a test run at production. For the production import, it's the same command with `MM_DATABASE_URL` set to production's direct Postgres connection.

## Images

The image files aren't in the database dump, so the import doesn't copy them. It writes `reports/images-<time>.csv`, which lists every image the imported posts show, and the posts point at that file's place in the bucket:

| Column | |
| --- | --- |
| `name` | Path in the bucket, `attachments/<attachment id>.webp`, for post images and gallery items alike |
| `source_url` | The full-size image on YakTribe |
| `file_path` | The same file on YakTribe's server, relative to the XenForo folder |
| `external_url` | Set when a XenForo add-on stored the file somewhere else |
| `file_size`, `filename` | As uploaded |

`npm run images -- reports/images-<time>.csv` downloads every file from YakTribe (3 at a time, `--concurrency` to change), converts it to WebP (at most 2560 px on the longest side) and saves it as `images/<name>`. Files already there are skipped, so a stopped run can be started again; failures are listed in `images/failed.csv`. Then copy the `images` folder to the bucket, for example with rclone over Supabase Storage's S3 access keys:

```sh
rclone copy images supabase:users-images/forum/yaktribe --header-upload "Cache-Control: max-age=31536000" --exclude failed.csv
```

Once the files are in place, set `IMAGE_BASE_URL` in `.env` to the bucket's public URL (for example `https://<project>.supabase.co/storage/v1/object/public/users-images/forum/yaktribe`) and run the import. Without it, posts show *[image]* where the images go. Image attachments that a post doesn't place in its text are added below it, as XenForo shows them.

## Emailing members

Before the handover, every member whose posts are imported gets an email telling them how to have their account removed. `npm run notify -- --email notify-email.txt` sends it through YakTribe's Amazon SES over SMTP, using the SES settings in `.env.example`. It reads the members from `XF_DATABASE_URL` and the forums from `mapping.csv`, so use the latest dump and the mapping the import uses.

- It goes to every member with a visible post in a visible thread of a mapped forum, whatever their mailing settings, most recently active first. Members whose email already bounces on YakTribe are left out, and accounts that share an address get one email.
- Each run sends at `SES_RATE` a second, up to `SES_DAILY_LIMIT` minus what it sent in the last 24 hours (50,000 a day means about three days for everyone). Set both to the account's limits from the SES dashboard. Only this tool's own sends are counted, so if YakTribe's forum mail goes through the same account, set the daily limit lower to leave room for it. Then it stops. Run it again the next day and it carries on: sent members are kept in `reports/notify-sent.txt` by user id with the time, and addresses SES won't take (not a plain ASCII address) in `reports/notify-failed.csv`. Neither is sent to again.
- A throttling reply (4xx) is tried twice more. A dropped connection isn't, since the email may already have gone. Any other SES error (wrong credentials, an unverified sender, sending paused, an address it refuses) stops the run with the reason and the user id, and keeps what was sent. If one address keeps stopping it, add a line with that user id to `notify-failed.csv`.
- `--dry-run` counts the recipients and prints the email. `--test you@example.com,friend@example.com` sends it to those addresses only, and nobody is marked as sent. `--limit N` caps a run.

`notify-email.txt` is the email: `Subject: …` on the first line, a blank line, then the text. Blank lines separate paragraphs, and links and email addresses become clickable in the HTML version.

Members can still post until the handover, so run it once more on the final dump, with the same mapping, before the import: it sends only to new posters.

Old addresses bounce, and SES puts an account under review at a 5% bounce rate. Send a first day with `--limit` and check the bounce rate on the SES dashboard before the rest. The sending domain needs DKIM set up in SES.

## Before a production import

- `sql/import-schema.sql` adds `forum_imported_authors` and an `imported_author_id` column on `forum_threads` and `forum_posts`. The import creates them if they're missing, which is fine on a test database. For production they belong in a Munda Manager migration, together with the app changes that show imported authors and the "Claim YakTribe posts" button.
- The `yaktribe` schema keeps the id maps (for redirects from old URLs), hashed emails (for claiming) and pending likes. Nobody but the database owner can read it.

## Testing

```sh
npm test            # BB code conversion, mapping, polls and the member email
npm run typecheck
```

`test/fixtures/xenforo.sql` is a tiny XenForo forum with one of each case the import handles, and `test/fixtures/munda-manager.sql` adds three accounts and one thread of the app's own. Load them into an empty MariaDB database and a Munda Manager database, use the mapping below, and run the import:

```csv
source,key,category,tags,category_name
forum,2,gang-discussion,Necromunda,Gangs & Loadouts
forum,3,battle-reports,Necromunda;Battle Report
tag,campaign,,Campaigns
tag,scenery,,Terrain;Scenery
prefix,1,,Battle Report
```
