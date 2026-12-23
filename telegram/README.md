# Row 103 on Telegram

Use a private chat to request a read-only check of public GitHub code. You can try the [phone walkthrough](https://row-103.vercel.app/telegram.html) without Telegram. The examples run in your browser. **Run live scan** in the cursor migration example calls the hosted LeverageAI scanner.

## Connect

1. Sign in with GitHub on the [dashboard](https://row-103.vercel.app/). Open **Telegram** and check the repository and file.
2. Choose **Connect Telegram**, then **Open Telegram** and **Start** within five minutes. Wait for **Connected as**. If Telegram opens without pairing, choose **Copy private start command** on that page and paste it only in your private bot chat. Keep both the link and command private. It binds the first private chat that redeems it to your GitHub login and optional preset. Pairing again resets previous chat settings.
3. For a custom target, send `/scan owner/repo src/query.sql` in chat. Only the LeverageAI and Row 103 presets travel in the link.
4. Check the proposed target before confirming. One investigation can run per chat. Use **Pause**, **Resume** or **Cancel** to manage it. A running file may finish on the server after cancellation.

| Command | What happens |
| --- | --- |
| /start | Get oriented or connect GitHub |
| /scan | Confirm the saved file or supply another repository and path |
| /status | See the current step and controls |
| /report | Read the latest result |
| /settings | Switch presets, enable a daily check or disconnect |

## Try these conversations

- “We're launching tomorrow and just imported 50k users. Can you check if our exports are going to miss anyone?” Select the exporter you want checked. Row 103 tests synthetic rows and never reads your customer database.
- “Just switched from offset to cursor pagination because the API was getting slow. Make sure we didn't break anything.” For LeverageAI, reply “yeah, especially the session queries.” The scanner checks the selected file for supported timestamp patterns. It cannot establish that the whole migration is correct.
- “Check the changes I pushed today. Let me know in the morning if anything looks off.” This samples up to four supported files in the five latest public default-branch commits authored by the linked login since midnight IST. Authorship and commit dates approximate who pushed what. Each scan reads the current file at its own pinned revision.

The bot recognizes a bounded set of English requests and follow-ups using rules. It asks for a target or clarification when needed. Morning delivery is at 08:00 India time. A daily check is opt-in, starts at midnight India time and stays tied to the selected file. Switching presets turns it off.

## Run your own worker

Use Node.js 24, one worker per dedicated BotFather bot and a persistent disk. From the repository root run `npm ci --ignore-scripts`. Create a private, ignored `.env.telegram` file with permissions 0600. Replace every placeholder.

```dotenv
TELEGRAM_BOT_TOKEN=<BotFather token>
TELEGRAM_BOT_USERNAME=<bot username without @>
TELEGRAM_LINK_SECRET=<output of openssl rand -hex 32>
ROW_ORIGIN=https://your-dashboard.example
```

Configure the [hosted app](../hosted/README.md) with the same username, link secret and origin. Keep the bot token only on the worker. Redeploy the app after changing its environment.

```sh
npm run telegram -- --check
npm run telegram
```

The check verifies identity and refuses an existing webhook. Starting the service registers the five commands for private chats and polls for updates. Keep the process online for delivery. If it stops, restart it in the same directory. Never run two pollers for one token.

## Recovery and review

The ignored SQLite file at `.row103/telegram.sqlite` holds chat IDs, login, target, schedule, current job, brief results, used-link hashes and delivery queue. Protect this file. Restart resumes at file boundaries and may repeat an interrupted file. A failed delivery retries with backoff before later messages in the same chat. Other chats can still receive replies. The worker logs only the time and type of successful Telegram receipts. An API receipt confirms acceptance by Telegram, not that a person read the message. Use /report if a delivery is missed. Disconnect clears the saved conversation and schedule. It cannot remove messages already delivered to Telegram.

The hosted endpoint validates signed requests. The bot receives no GitHub OAuth credentials, cannot open a PR and never executes repository code. Telegram gets a summary rather than file contents. For an eligible draft, sign in and rerun the scan in the dashboard. Check the revision, proposed diff and tests before approving. Check SonarQube on the draft commit separately. A successful synthetic challenge alone says nothing about that commit’s quality gate.
