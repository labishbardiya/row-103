# Hosted scanner

Run the hosted app from this directory. The repository root serves the local exporter harness, which has different permissions and a different input contract.

## Setup

1. Set the Vercel project root to `hosted/` and use Node.js 24. Install dependencies in this directory with `npm ci --ignore-scripts`. Serve `public/` at the root and keep the functions in `api/` on the same origin. The existing [Vercel configuration](vercel.json) includes the scanner in the function bundle.
2. Set `ROW_ORIGIN` to the full HTTPS origin with no path or trailing slash, such as `https://example.org`. The API checks the request origin. Serving the HTML alone gives you no scan API.
3. For owner access, register a GitHub App with callback URL `https://example.org/api/auth?action=callback`, replacing the origin with your own. The app uses user authorization. It needs repository **Contents** and **Pull requests** read/write for the branch and draft, **Checks** read for SonarQube status, and metadata read. Install it only on selected repositories.
4. Store `GH_CLIENT_ID`, `GH_CLIENT_SECRET`, `GH_APP_SLUG` and `ROW_SECRET` as server-side environment variables. Generate a separate `ROW_SECRET` using `openssl rand -base64 32`. Rotating it invalidates existing sessions and publishing proofs. Keep all credentials out of `public/`, logs and Git.
5. To enable live Tirion edits, provision a Vercel Sandbox snapshot in the deployment project. Run `node build-snapshot.mjs` from this directory with Sandbox access. The [builder](build-snapshot.mjs) downloads pinned artifacts, checks their hashes and disables networking before saving the snapshot. Set `TIRION_SNAPSHOT` to the printed ID. Sandbox usage and snapshot storage can incur charges.
6. Enable SonarQube Cloud pull request analysis on each target where you want a verified check. Redeploy after configuration changes. Verify the sign-in configuration through `GET /api/auth?action=me`, then try the public preset and a repository you control.

## Which data goes where?

| Action | Behavior |
| --- | --- |
| Guest scan | Reads public files as text in a worker thread with a heap limit. This provides resource isolation only. |
| Owner scan | Reads public source at one commit in a fresh network-denied Vercel Sandbox. A sibling `schema.sql` can establish whether the ID is unique and non-null. |
| Model-assisted edit | A separate sandbox runs Tirion with tools disabled. It receives normalized, supported SQL without personal tokens. Its edit must match the independent static proposal. |
| Revision sampling | For eligible owners the scanner checks the current file and up to six previous revisions. It does not follow renames or fetch more history pages. A match says the pattern appeared in sampled code, not that any user lost records. |
| Draft review | The owner of a public, non-fork repository approves the exact change and tie policy. The server verifies the account, repository, path, commit, original source and proposed change against a time-limited proof. |
| Draft recovery | A read-only lookup can find a matching draft after an interrupted response. Recheck SonarQube on the exact draft SHA before relying on its status. |

The public LeverageAI preset reads `src/lib/db/postgres.ts` at `15ff1a557015cada58ca7cb39c7aa934013cc187`. The preset allows one read-only Tirion attempt per minute per function instance. During cooldown, or if inference cannot be verified, the user gets a static preview. Other live repairs require a signed-in owner.

## If publishing is unavailable

- **Static preview only.** Check ownership and installation, sandbox availability, the supported query form, schema evidence and the SQLite challenge. Unknown schema leaves the tie policy for human review. Unsafe schema blocks publication.
- **Base changed or proof expired.** Scan again and review the new diff. A historical report cannot authorize a current write.
- **Check missing or pending.** Check the SonarQube integration and recheck the draft. A successful result on another commit does not count.

Run `npm test` from the repository root for the application tests. The [overnight chart data](public/cycles.js) is a snapshot of the [recorded run](../runs/night-20261223-0005/night-shift.log). The [consistency test](../test/workspace.test.mjs) checks each cycle and the totals.

## Optional Telegram integration

Set `TELEGRAM_BOT_USERNAME` without the @ prefix and a random `TELEGRAM_LINK_SECRET` shared with the [polling worker](../telegram/README.md). Use the same HTTPS `ROW_ORIGIN` on both. Keep the BotFather token off Vercel. Redeploy after changing variables.

The dashboard requests a short-lived link for an authenticated GitHub login. The worker signs read-only requests to `/api/telegram`. Neither the link nor the result can publish a draft. The phone walkthrough is available even when pairing is disabled.
