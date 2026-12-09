# Setup guide

This guide covers every key and credential Tourcut can use, where to get it, and where to put it. All of them are optional.

## What works without any keys

With no keys and no `.env` file at all, Tourcut is fully usable:

- **Script:** the built-in writer (shown as "Basic (no AI)") narrates the site from its own copy.
- **Voices:** the 9 Tourcut Original voices and 27 Kokoro voices run locally on the CPU. On macOS, the system voices are also available.
- **Music, sound effects, rendering, exports, accounts, sharing:** all local.

Keys add better scripts (AI writers), the Gemini voices, Google sign-in, and a cloud copy of finished videos.

## Where keys go

There are two places, depending on the key:

| Key | Where it goes | Who it applies to |
|---|---|---|
| Google Gemini API key | In the app: user menu → **AI keys** → Google Gemini → **Save** | Only the user who saved it |
| Groq API key | In the app: user menu → **AI keys** → Groq → **Save** | Only the user who saved it |
| Anthropic (Claude) API key | `.env`: `ANTHROPIC_API_KEY` | Everyone on this server |
| Ollama | Installed on the server machine; optional `.env`: `OLLAMA_HOST`, `OLLAMA_MODEL` | Everyone on this server |
| Google OAuth client | `.env`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, optional `GOOGLE_REDIRECT_URL` | Sign-in for everyone |
| Cloud storage | `.env`: `STORAGE_*` variables | All finished videos |

Keys saved in the app are checked with the provider first, then stored encrypted in `data/keys/<userId>.json` with the server secret in `data/secret.key`. The browser only ever sees a masked version. Each user can turn their keys off with **Use my AI keys → Off**.

Values in `.env` are read at startup. Restart the server after every change to `.env`.

To create `.env`:

```bash
cp .env.example .env
```

Then uncomment and fill in the lines you need. Never commit `.env`.

---

## 1. Google Gemini API key (recommended, free tier)

Gemini gives the best scripts, looks at the screenshots while writing, and unlocks the 20 Gemini voices.

1. Open <https://aistudio.google.com/apikey> and sign in with a Google account.
2. Click **Create API key**. If asked, choose an existing Google Cloud project or let AI Studio create one.
3. Copy the key.
4. In Tourcut, open the user menu (top right) → **AI keys**.
5. Paste the key into the **Google Gemini** field and click **Save**. Tourcut checks the key with Google; when it works, the provider shows **connected**.

Notes:

- The free tier has daily limits. When a key runs out, Tourcut skips Gemini in **Best available** mode until the quota resets (midnight Pacific time) and uses the next available writer. Gemini voices fall back to a local voice for that video.
- The model is chosen automatically (the newest stable Flash model that answers). To force one, set `GEMINI_MODEL` in `.env`.
- `GEMINI_API_KEY` in `.env` is not used by the web app; it only applies to code run outside a user's job.

## 2. Groq API key (free tier)

Groq runs open models very quickly. It is used after Gemini in **Best available** mode, or when picked directly.

1. Open <https://console.groq.com/keys> and sign in.
2. Click **Create API Key**, give it a name, and submit.
3. Copy the key. It is shown only once.
4. In Tourcut, open the user menu → **AI keys**.
5. Paste the key into the **Groq** field and click **Save**.

To force a specific Groq model, set `GROQ_MODEL` in `.env`.

## 3. Anthropic Claude API key (optional, paid)

Claude Opus 5.5 can write the script and also looks at the screenshots. Unlike Gemini and Groq, this is a single server-wide key: every user on the server can use it, and you pay for their usage.

1. Open <https://console.anthropic.com> (it may redirect to the Claude platform console) and sign in.
2. Add billing credits under **Billing** if the account has none. The API is pay-as-you-go.
3. Go to **API keys** and click **Create key**. Name it, then copy the key. It is shown only once.
4. Add it to `.env`:

   ```
   ANTHROPIC_API_KEY=<your key>
   ```

5. Restart the server.

Claude then appears as **Claude** in the studio's script writer menu. In **Best available** mode it is used only when Gemini, Groq and a local model are all unavailable. You only need an API key; no command-line login is involved.

## 4. Ollama local model (optional, free, offline)

Ollama runs a language model on the server machine. Nothing leaves the machine.

1. Install Ollama from <https://ollama.com/download> (on macOS you can also use `brew install ollama`).
2. Start it: open the Ollama app, or run `ollama serve`.
3. Download a model. Tourcut's recommended model is `gemma3:12b` (about 8 GB, works best with 16 GB of RAM or more):

   ```bash
   ollama pull gemma3:12b
   ```

   Admins can also start this download from the **Admin dashboard**.
4. Reload the studio. **Local AI** appears in the script writer menu while Ollama is running and has at least one model.

Model choice: if several models are installed, Tourcut prefers `OLLAMA_MODEL` if set, then `gemma3:12b`, `gemma3:27b`, `qwen3` or `qwen3-vl` (8b/14b), `qwen2.5` (7b/14b), `llama3.1:8b`, `mistral-nemo`, then any other installed model. Smaller machines can use a smaller model, for example `ollama pull qwen2.5:7b`.

Optional `.env` settings:

```
OLLAMA_HOST=http://127.0.0.1:11434   # if Ollama runs elsewhere
OLLAMA_MODEL=gemma3:12b              # preferred / recommended model
```

In **Best available** mode, Ollama is used only if it is already running.

## 5. Sign in with Google (optional)

The Google button appears on the login and sign-up pages only when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set. Tourcut asks only for the `openid`, `email` and `profile` scopes.

1. Open the Google Cloud Console: <https://console.cloud.google.com/>. Select or create a project.
2. Go to **APIs & Services → OAuth consent screen**. In newer consoles this opens **Google Auth Platform**.
   - Click **Get started** (or configure the consent screen) and enter an app name, a support email and a developer contact email.
   - Audience: choose **External** for anyone with a Google account (or **Internal** for a Google Workspace organisation only).
   - While the app's publishing status is **Testing**, only the test users you add under **Audience** can sign in. Click **Publish app** to allow everyone. These basic scopes do not require Google's verification.
3. Go to **APIs & Services → Credentials** (or **Google Auth Platform → Clients**) → **Create credentials → OAuth client ID**.
4. Application type: **Web application**. Give it a name.
5. Under **Authorised redirect URIs**, add every address you will open Tourcut at:
   - `http://localhost:3000/auth/google/callback` for local use
   - `https://<your-domain>/auth/google/callback` for a deployment

   You do not need to add JavaScript origins.
6. Click **Create** and copy the **Client ID** and **Client secret**.
7. Add them to `.env`:

   ```
   GOOGLE_CLIENT_ID=<client id>
   GOOGLE_CLIENT_SECRET=<client secret>
   # Only behind a proxy, on HTTPS, or when the address you open differs from what the server sees:
   GOOGLE_REDIRECT_URL=https://<your-domain>/auth/google/callback
   ```

8. Restart the server.

How it behaves:

- Without `GOOGLE_REDIRECT_URL`, the callback address is built from the address in your browser. If you open `http://127.0.0.1:3000` but registered only `http://localhost:3000/...`, Google rejects the sign-in with `redirect_uri_mismatch`. Open the same host you registered, register both, or set `GOOGLE_REDIRECT_URL`.
- Behind a reverse proxy with HTTPS, the server sees plain HTTP, so set `GOOGLE_REDIRECT_URL` to the exact `https://` callback you registered.
- A new Google sign-in creates a regular account with no password. If an account with the same email exists, it is linked and logged in. Only Google accounts with a verified email are accepted.
- Changes in Google Cloud Console can take a few minutes to apply.

## 6. Cloud video storage (optional)

Tourcut can copy every finished video (video, thumbnail, timeline and details) to an S3-compatible bucket. If the local copy is ever missing, the video is streamed from the bucket. Deleting a video in Tourcut also deletes it from the bucket. Cloud copies are on only when all four of `STORAGE_BUCKET`, `STORAGE_ENDPOINT`, `STORAGE_ACCESS_KEY_ID` and `STORAGE_SECRET_ACCESS_KEY` are set.

Keep the bucket **private**. Tourcut serves the files itself after checking who is asking.

### Option A: Backblaze B2 (recommended: 10 GB free, no card needed)

1. Create an account at <https://www.backblaze.com/sign-up/cloud-storage>.
2. In the B2 web app, go to **Buckets → Create a Bucket**.
   - Bucket name: something unique, e.g. `tourcut-videos-<yourname>`.
   - Files in bucket: **Private**.
   - Create the bucket.
3. On the bucket's card, note the **Endpoint**, e.g. `s3.us-west-004.backblazeb2.com`. The region is the part after `s3.`, e.g. `us-west-004`.
4. Go to **Application Keys → Add a New Application Key**.
   - Name the key.
   - **Allow access to Bucket(s):** choose your bucket.
   - **Type of Access:** **Read and Write**.
   - Create the key.
5. Copy **keyID** and **applicationKey**. The application key is shown only once.
6. Add to `.env`:

   ```
   STORAGE_BUCKET=<bucket name>
   STORAGE_ENDPOINT=https://s3.<region>.backblazeb2.com
   STORAGE_REGION=<region>                  # e.g. us-west-004
   STORAGE_ACCESS_KEY_ID=<keyID>
   STORAGE_SECRET_ACCESS_KEY=<applicationKey>
   ```

### Option B: Cloudflare R2 (10 GB free)

Cloudflare asks for a payment method before R2 can be enabled, even on the free tier.

1. Sign in at <https://dash.cloudflare.com> and open **R2 Object Storage**. Enable R2 if prompted.
2. Click **Create bucket**, name it, keep the default location, and create it. R2 buckets are private by default.
3. On the R2 overview page, open **Manage R2 API tokens** (or **API → Manage API tokens**) → **Create API token**.
   - Permissions: **Object Read & Write**.
   - Specify bucket: choose your bucket.
   - Create the token.
4. Copy the **Access Key ID** and **Secret Access Key** (shown only once), and the S3 endpoint, `https://<account-id>.r2.cloudflarestorage.com`. Your account ID is also shown on the R2 overview page.
5. Add to `.env`:

   ```
   STORAGE_BUCKET=<bucket name>
   STORAGE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   STORAGE_REGION=auto
   STORAGE_ACCESS_KEY_ID=<access key id>
   STORAGE_SECRET_ACCESS_KEY=<secret access key>
   ```

### Option C: Oracle Cloud Always Free (Object Storage)

Oracle's Always Free tier includes Object Storage. Sign-up requires a card for identity verification.

1. Sign in at <https://cloud.oracle.com>.
2. Note your **home region identifier**, e.g. `ap-mumbai-1` or `us-ashburn-1` (shown in the region menu at the top, and under **Tenancy details**).
3. Go to **Storage → Object Storage & Archive Storage → Buckets**. Choose the **root compartment** (the default compartment for Oracle's S3 compatibility API), then **Create Bucket**. Use the Standard tier. Buckets are private by default.
4. Open the bucket and note the **Namespace** (also shown under **Tenancy details**).
5. Create S3-compatible keys: click your profile icon (top right) → **My profile** (or **User settings**) → **Customer secret keys** → **Generate secret key**. Name it, then copy the **secret** immediately (shown only once). After closing the dialog, copy the **Access key** shown in the list.
6. Add to `.env`:

   ```
   STORAGE_BUCKET=<bucket name>
   STORAGE_ENDPOINT=https://<namespace>.compat.objectstorage.<region>.oraclecloud.com
   STORAGE_REGION=<region>                  # e.g. ap-mumbai-1
   STORAGE_PATH_STYLE=1
   STORAGE_ACCESS_KEY_ID=<access key>
   STORAGE_SECRET_ACCESS_KEY=<secret key>
   ```

### Check the storage settings

After filling in the variables, run:

```bash
npm run storage:check
```

It uploads, reads back and deletes a test object to verify the cloud storage settings. Fix any error it reports, then restart the server. Failed uploads during normal use are logged to the server console with a `[dev]` prefix; the video itself is still kept locally.

## 7. Other settings

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port to listen on (the server binds to `127.0.0.1`). |
| `RENDER_PARALLEL` | `2` | Videos made at the same time, 1 to 4. Lower it on small machines. |
| `STORAGE_LIMIT_GB` | `5` | Default per-user storage quota in GB. Admins have no limit and can set a per-user value in the admin dashboard. |
| `GEMINI_MODEL`, `GROQ_MODEL` | auto | Preferred models. |

There is no email (SMTP) configuration: Tourcut does not send email.

---

## Run it

### Install

Requirements: Node.js 20.12 or newer, ffmpeg on your `PATH`, and about 1 GB of free disk for packages, Chromium and the voice model.

```bash
git clone <repository-url> tourcut
cd tourcut
npm run setup          # npm install + Playwright Chromium
cp .env.example .env   # optional
```

On macOS: `brew install node ffmpeg`. On Debian or Ubuntu: `sudo apt install ffmpeg`, plus Node.js 20+ from nodejs.org or your preferred installer. If Chromium fails to start on Linux, run `npx playwright install --with-deps chromium`.

### Create an admin

Sign-ups on the website always create regular users. Create the first admin on the server machine:

```bash
npm run admin -- you@example.com
```

- If the email has no account yet, you are asked for a password (at least 8 characters) twice, and an admin account is created.
- If the account already exists (for example, you signed up on the website or with Google first), it is promoted to admin.
- `npm run admin -- you@example.com --remove` makes that admin a regular user again.
- `npm run admin -- --list` lists the admins.

This works while the server is running. Videos and keys from before accounts existed are assigned to the first admin.

### Start

```bash
npm start      # production
npm run dev    # restarts automatically when files change
```

Open <http://localhost:3000>, log in, and make a video from the studio. The first video downloads the Kokoro voice model (about 90 MB).

### Common errors

| Error | Fix |
|---|---|
| `process.loadEnvFile is not a function` | Node.js is older than 20.12. Upgrade. |
| `Executable doesn't exist` (Playwright) | Run `npm run setup` or `npx playwright install chromium`. |
| `spawn ffmpeg ENOENT` | Install ffmpeg and make sure `ffmpeg -version` works in the same terminal. |
| `EADDRINUSE` | Port 3000 is taken. Set `PORT=3001` (or another port) in `.env`. If you use Google sign-in, register the new callback URL too. |
| "That Gemini key didn't work" / "That Groq key didn't work" | The provider rejected the key. Copy it again without spaces, or create a new one. |
| Writer menu says the free limit is reached | The Gemini free quota for today is used up. Add a Groq key or run Ollama as a fallback. |
| Gemini voices are locked | They need your own Gemini key in **AI keys**, with **Use my AI keys** on. |
| **Local AI** missing from the writer menu | Ollama is not running, or no model is installed (`ollama list`). |
| **Claude** missing from the writer menu | `ANTHROPIC_API_KEY` is not set, or the server was not restarted. |
| Google: `redirect_uri_mismatch` | Register the exact callback URL you are using, or set `GOOGLE_REDIRECT_URL`. Use `localhost` and `127.0.0.1` consistently. |
| Google: "access blocked" or the account is not allowed | The consent screen is in Testing mode. Add the account as a test user or publish the app. |
| "We couldn't sign you in with Google" | Check the server console for a line starting with `[dev] Google sign-in:`. |
| `npm run storage:check` fails with access denied | The key lacks write access to that bucket, or the bucket name, endpoint or region is wrong. For Oracle, check `STORAGE_PATH_STYLE=1` and that the bucket is in the root compartment. |
| "No admin account yet" at startup | Run `npm run admin -- you@example.com`. |

## Filming a site on your own machine

By default Tourcut refuses addresses on your computer or private network (for example `http://localhost:5173`), so a public server can't be used to look inside its network. To film a local site while testing, add `ALLOW_PRIVATE_URLS=1` to `.env` and restart. Remove it again before putting the server online.

---

## Put it online

Tourcut needs a real server: it runs Chromium and ffmpeg for minutes per video and keeps files on disk. Serverless hosts (Vercel, Netlify, Cloudflare Pages) won't work.

**What you need**

- A Linux server (Ubuntu 24.04) with at least **4 CPU cores, 8 GB RAM and 80 GB disk**. For example Hetzner CX32 or DigitalOcean 8 GB. Oracle Cloud's Always Free Arm server (4 cores, 24 GB) also works if you can get one.
- A domain, for example `tourcut.example.com`, with an **A record** pointing to the server's IP address.

### 1. Install the tools (on the server)

```bash
sudo apt update && sudo apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs ffmpeg git caddy
sudo ufw allow OpenSSH && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw --force enable
```

### 2. Get the code

```bash
sudo adduser --disabled-password --gecos "" tourcut
sudo -iu tourcut
git clone https://github.com/<you>/tourcut.git app
cd app
npm install
npx playwright install chromium
exit
sudo npx --prefix /home/tourcut/app playwright install-deps chromium
```

### 3. Settings and files that aren't in git

From **your own computer**, copy the settings file and the landing page demo video:

```bash
scp .env you@SERVER:/tmp/.env
scp public/landing/demo.mp4 you@SERVER:/tmp/demo.mp4
```

Then on the server:

```bash
sudo mv /tmp/.env /home/tourcut/app/.env
sudo mv /tmp/demo.mp4 /home/tourcut/app/public/landing/demo.mp4
sudo chown tourcut: /home/tourcut/app/.env /home/tourcut/app/public/landing/demo.mp4
sudo chmod 600 /home/tourcut/app/.env
```

In the server's `.env`, make sure `ALLOW_PRIVATE_URLS` is **not** set, and if you use Google sign-in add:

```
GOOGLE_REDIRECT_URL=https://tourcut.example.com/auth/google/callback
```

and add that same URL under **Authorized redirect URIs** in Google Cloud Console.

### 4. Keep it running

Create `/etc/systemd/system/tourcut.service`:

```ini
[Unit]
Description=Tourcut
After=network.target

[Service]
User=tourcut
WorkingDirectory=/home/tourcut/app
ExecStart=/usr/bin/node server.js
Restart=always
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now tourcut
sudo journalctl -u tourcut -f      # the server's log; Ctrl+C to stop watching
```

### 5. HTTPS with Caddy

Replace `/etc/caddy/Caddyfile` with:

```
tourcut.example.com {
    encode gzip
    request_body {
        max_size 25MB
    }
    reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo systemctl reload caddy
```

Caddy gets and renews the HTTPS certificate by itself. Tourcut only listens on the server itself; Caddy is the only way in, and Tourcut trusts it to say who each visitor is.

### 6. Create the admin

```bash
cd /home/tourcut/app && sudo -u tourcut npm run admin -- you@example.com
```

Open `https://tourcut.example.com` and make a test video. The first one also downloads the voice model (about 90 MB).

### 7. Back up `data/`

`data/` holds every account, each person's AI keys (encrypted) and `secret.key`, which unlocks those keys. **If `secret.key` is lost, every saved AI key is lost with it.** Copy `data/` somewhere safe regularly, for example:

```bash
sudo tar czf ~/tourcut-data-$(date +%F).tgz -C /home/tourcut/app data
```

Videos in `output/` are covered by the cloud storage copy (section 6) if you set it up.

> **Until the database move is done,** `data/` and the `job.json` file in each video's folder are the only record of accounts and videos. Back them up as above, before any server change. A move to a PostgreSQL database (Neon) is planned but not started; once it lands, accounts and video records will live there and this section will change.

### Updating

```bash
sudo -iu tourcut
cd app && git pull && npm install
exit
sudo systemctl restart tourcut
```

Videos being made at that moment are picked up again after the restart.
