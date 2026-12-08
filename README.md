# Tourcut

Turn a website URL into a narrated product video.

Tourcut opens the real site in a headless browser, captures it, has a language model write a script about it, records a voiceover, composes music and sound effects, and renders a finished MP4 with browser and phone mockups, camera moves, a cursor and captions. It is a self-hosted Node.js web app with user accounts. Everything except the optional AI providers runs on your own machine.

## What it does

1. You paste a URL into the studio and pick a length, format and style, or let the AI choose.
2. Tourcut visits the site like a real visitor, takes high-resolution desktop and mobile screenshots of the homepage and a few key pages, and reads its structure, copy, colours and logo.
3. A script writer (Gemini, Groq, a local Ollama model, Claude, or a built-in offline writer) works out what the product does and writes the narration shot by shot.
4. The narration is spoken by a local neural voice (Kokoro) or a Gemini voice, an original music bed is generated, and every frame is rendered from an HTML compositor and encoded with ffmpeg.
5. You can edit any line, swap the voice, format or music, and re-render without capturing the site again. Finished videos can be downloaded in several formats or shared with a link or embed.

## Features

- **Real footage, not generated imagery.** Screenshots and live frame-by-frame recordings of the actual site: scroll reveals, sticky headers, hover states, clicks on tabs and accordions.
- **Script writers.** Google Gemini and Groq with each user's own free keys, a local model through Ollama, optional Claude (server key), or a built-in writer that needs nothing. If one provider runs out of quota mid-script, the next available one continues.
- **Script quality checks.** The AI writes a product brief before the script, picks a story structure, opens on the customer's problem, and a second pass checks every line against the site. A built-in check that needs no AI runs on every video.
- **Voices.** 9 Tourcut Original voices (Kokoro blends), 27 Kokoro voices, 20 Gemini voices (with a Gemini key), and macOS system voices when running on a Mac. Nine voice treatments, plus pace.
- **Music and sound.** Seven procedurally generated music styles with cuts on the beat, or your own tracks from `music/`. Synthesised sound effects for transitions and clicks. Voice EQ, compression and ducking.
- **Formats and exports.** 30, 45, 60 or 90 seconds; 16:9, 9:16 or 1:1; 1080p or 4K at 30 fps. Downloads as MP4, a 10-second GIF preview, audio only, and SRT subtitles.
- **Studio.** Edit any scene (words, headline, type, page, part of the page, extra time, order), rewrite a line with AI, preview changes instantly, and make a new version; unchanged voice lines are reused. The last three versions are kept and can be restored.
- **Brand kit.** A brand name, accent colour and logo per video, optionally used for every new video.
- **Automatic visual check.** Before rendering, every shot is inspected in the real renderer; overflowing text, blank cards and blank views are repaired automatically.
- **Accounts and roles.** Email and password sign-up, optional Sign in with Google, per-user privacy, daily video limits and storage quotas, an admin dashboard and a personal analytics dashboard.
- **Sharing.** Per-video public share links and an embeddable player, off by default.
- **Optional cloud storage.** Finished videos can be copied to any S3-compatible bucket (Backblaze B2, Cloudflare R2, Oracle Cloud and others) and streamed from there if the local copy is gone.
- **Feedback.** Users can send feedback with screenshots; admins review it in the admin dashboard.

## How it works

```mermaid
flowchart LR
    A[URL] --> B[Capture<br/>Playwright + Chromium]
    B --> C[Plan shots<br/>from page layout]
    C --> D[Brief + script<br/>Gemini / Groq / Ollama / Claude / built-in]
    D --> E[Fact check +<br/>built-in checks]
    E --> F[Voice<br/>Kokoro / Gemini / macOS]
    F --> G[Timeline,<br/>music, sfx]
    G --> H[Visual check<br/>and repair]
    H --> I[Live filming<br/>of the site]
    I --> J[Render frames<br/>HTML compositor]
    J --> K[Mix + mux<br/>ffmpeg]
    K --> L[MP4, exports,<br/>optional cloud copy]
```

Jobs are queued on the server and processed up to `RENDER_PARALLEL` at a time (default 2). Progress is streamed to the browser with server-sent events. If the server restarts while a video is being made, the job resumes on the next start.

| Stage | What happens | Code |
|---|---|---|
| Capture | Loads the site, dismisses cookie banners, scrolls to trigger lazy content, captures desktop (2x) and mobile (3x) screenshots of the homepage and up to two internal pages, and extracts sections, headings, buttons, brand colours, fonts and logo. | `src/capture.js` |
| Script | Code plans candidate shots from the real layout. The AI writes a brief, picks a story structure and the shots, writes the narration, then fact-checks it against the site. | `src/script/` |
| Voice | Each line is synthesised and timed for captions; Gemini voices perform the whole script in one take. | `src/voice.js`, `src/gemini-tts.js` |
| Music and sound | A score and sound effects are synthesised to the timeline, with cuts aligned to the beat. | `src/music.js`, `src/sfx.js` |
| Render | Shots are filmed live on the real site, then every frame of the compositor is rendered in parallel headless Chromium pages and piped to x264. | `src/live.js`, `src/render.js`, `src/compositor/index.html` |
| Mix | Voice, music and effects are mixed, ducked and loudness-normalised, then muxed with the video. | `src/render.js` |
| Export | Other formats are produced on demand from the master MP4 and cached. | `src/export.js` |

## Requirements

- **Node.js 20.12 or newer** (the server uses `process.loadEnvFile`).
- **ffmpeg** on your `PATH`, built with libx264. Homebrew's `ffmpeg` (`brew install ffmpeg`) includes it.
- **Playwright Chromium**, installed by `npm run setup`.
- **Disk and network.** The first video downloads the Kokoro voice model (about 90 MB). Each finished video folder typically takes tens of megabytes.
- **Optional:** macOS for the macOS system voices; [Ollama](https://ollama.com) for a local script writer; API keys for Gemini, Groq or Claude; an S3-compatible bucket for cloud copies.

## Quick start

```bash
git clone <repository-url> tourcut
cd tourcut
npm run setup                        # npm install + Playwright Chromium
cp .env.example .env                 # optional: every setting has a default
npm run admin -- you@example.com     # create the first admin account (asks for a password)
npm start                            # http://localhost:3000
```

Open <http://localhost:3000>. The landing page is public; everything else needs an account.

**Accounts.** Signing up on the website, with email and password or with Google, always creates a regular user. There is no "first sign-up becomes admin" rule, and deleting `data/users.json` does not create one: it only removes every account. Admins are created only from the command line on the machine running Tourcut:

```bash
npm run admin -- you@example.com            # create an admin (asks for a password), or promote an existing account
npm run admin -- you@example.com --remove   # make that admin a regular user again
npm run admin -- --list                     # list admins
```

The command can run while the server is running; the server picks up the change. At startup the server prints a reminder when no admin exists yet.

No keys are required. Without any, videos use the built-in script writer and the local Kokoro voices. To add Gemini, Groq, Claude, Ollama, Google sign-in or cloud storage, see [SETUP.md](SETUP.md).

## Configuration

All configuration is through environment variables in `.env` (loaded automatically at startup) or the process environment. Restart the server after changing them. Gemini and Groq keys for the web app are not set here: each user adds their own in the studio under **AI keys**.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | No | `3000` | Port the server listens on. It binds to `127.0.0.1` only. |
| `RENDER_PARALLEL` | No | `2` | How many videos are made at the same time (1 to 4). |
| `STORAGE_LIMIT_GB` | No | `5` | Default storage quota per regular user, in GB. Admins can override it per user. |
| `ALLOW_PRIVATE_URLS` | No | unset | Set to `1` to let Tourcut film `localhost` and private-network addresses. For local testing only; leave unset on a public server. |
| `ANTHROPIC_API_KEY` | No | none | Enables Claude as a script writer. This is a server-wide key used for every user's Claude jobs. |
| `ANTHROPIC_AUTH_TOKEN` | No | none | Alternative to `ANTHROPIC_API_KEY` (bearer token); either one enables Claude. |
| `OLLAMA_HOST` | No | `http://127.0.0.1:11434` | Address of the Ollama server. |
| `OLLAMA_MODEL` | No | `gemma3:12b` | Model that admins can download from the admin page, and the preferred model when installed. |
| `GEMINI_MODEL` | No | auto | Preferred Gemini model; otherwise the newest working Flash model is picked. |
| `GROQ_MODEL` | No | auto | Preferred Groq model; otherwise one is picked from a preference list. |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | No | none | Used only by code run outside the web app (scripts). Web app jobs use each user's own key. |
| `GROQ_API_KEY` | No | none | Same as above, for Groq. |
| `GOOGLE_CLIENT_ID` | No | none | Google OAuth client ID. Together with `GOOGLE_CLIENT_SECRET`, shows the Google sign-in button. |
| `GOOGLE_CLIENT_SECRET` | No | none | Google OAuth client secret. |
| `GOOGLE_REDIRECT_URL` | No | derived from the request | Full callback URL, e.g. `https://example.com/auth/google/callback`. Set it behind a proxy or HTTPS. |
| `STORAGE_BUCKET` | For cloud | none | Bucket name. Cloud copies are on only when bucket, endpoint and both keys are set. |
| `STORAGE_ENDPOINT` | For cloud | none | S3-compatible endpoint URL. |
| `STORAGE_ACCESS_KEY_ID` | For cloud | none | Access key ID. |
| `STORAGE_SECRET_ACCESS_KEY` | For cloud | none | Secret access key. |
| `STORAGE_REGION` | No | `auto` | Region name required by some providers (Backblaze B2, Oracle). |
| `STORAGE_PATH_STYLE` | No | off | Set to `1` for path-style addressing (required by Oracle Cloud). |

## Scripts

| Command | What it does |
|---|---|
| `npm run setup` | Installs npm packages and Playwright's Chromium. |
| `npm start` | Starts the server on `http://localhost:3000` (or `PORT`). |
| `npm run dev` | Starts the server with `node --watch`, restarting on file changes. |
| `npm run admin -- <email>` | Creates an admin or promotes an existing account. `--remove` demotes, `--list` lists admins. |
| `npm run storage:check` | Uploads, reads back and deletes a test object to verify the cloud storage settings. |

## Project structure

```
server.js                  Express app: pages, API, auth, job queue, progress (SSE), sharing, admin
package.json               Scripts and dependencies
.env.example               Documented environment variables
scripts/
  admin.mjs                Create, promote, demote and list admins from the command line
  storage-check.mjs        Verify the cloud storage settings
src/
  pipeline.js              Runs a job: capture, script, voice, music, check, render, mix
  capture.js               Website capture with Playwright (screenshots, structure, brand)
  live.js                  Frame-by-frame live filming of the real site for each shot
  render.js                Formats, frame rendering, visual inspection, audio mix, mux, thumbnail
  compositor/index.html    Deterministic, time-based motion graphics template used for every frame
  voice.js                 Kokoro and macOS TTS, voice blends, voice treatments, caption timing
  gemini-tts.js            Gemini text-to-speech voices
  music.js                 Procedural music and user track listing
  sfx.js                   Procedural sound effects synced to on-screen events
  export.js                GIF, audio and subtitle exports
  storage.js               Per-user output folders, cleanup, optional S3-compatible cloud copy
  net-guard.js             Keeps capture to public websites (blocks local and private-network addresses)
  feedback.js              User feedback storage
  settings.js              Per-job AI key context and model preferences
  auth/store.js            Users, password hashing, sessions, rate limiting, quotas
  auth/keys.js             Per-user AI keys, encrypted at rest
  script/                  Shot planning and script writers (Gemini, Groq, Ollama, Claude, built-in)
public/
  landing.html             Public landing page (uses the design kit in public/assets)
  login.html, signup.html  Sign in and sign up
  app.html, app.js, app.css  The studio
  dashboard.html           Personal analytics
  admin.html               Admin dashboard
  403.html                 Access denied page
  css/                     Shared app styles (base.css) and per-page styles
  js/                      Page scripts, light/dark theme, charts
  assets/                  Landing page design kit
  landing/                 Landing page demo videos and posters
music/                     Your own music tracks (optional)
data/                      Accounts, sessions, encrypted keys, feedback (created at runtime, not committed)
output/                    Videos, one folder per user and video (created at runtime, not committed)
```

## Deployment notes

Tourcut is designed to run on a single machine.

- **Reverse proxy.** The server listens on `127.0.0.1` only. Put a reverse proxy (nginx, Caddy) on the same host in front of it to serve it on a domain with HTTPS.
- **Google sign-in behind a proxy.** The server does not trust `X-Forwarded-*` headers, so it sees proxied requests as plain HTTP. Set `GOOGLE_REDIRECT_URL=https://<your-domain>/auth/google/callback` and register that exact URL with Google.
- **Cookies.** Session cookies are `HttpOnly` and `SameSite=Lax` but are not marked `Secure`. Serve the site over HTTPS only, redirecting HTTP to HTTPS at the proxy.
- **Rate limits and client IPs.** Login and sign-up limits are keyed by client IP. Behind a proxy every request appears to come from the proxy, so the sign-up limit (10 per 15 minutes per IP) applies to all visitors together.
- **Storage.** `data/` and `output/` hold all state. Back up `data/`, including `data/secret.key`: without it, saved AI keys cannot be decrypted. Configure cloud storage if videos should survive the loss of the local disk.
- **Resources.** Rendering is CPU and memory intensive (several Chromium pages and x264 per video). Lower `RENDER_PARALLEL` on small machines.

## Security notes

- **API keys.** Each user's Gemini and Groq keys are checked with the provider, encrypted with AES-256-GCM in `data/keys/<userId>.json`, and only ever returned to the browser masked. A user's keys are used only for that user's jobs; there is no fallback to another user's keys or to the server's environment.
- **Privacy.** Every video is visible only to the person who made it. Admins cannot see, play, download or delete other people's videos; they see counts and storage use only. Requests for someone else's video return 404.
- **Passwords and sessions.** Passwords are hashed with scrypt. Sessions are random tokens, stored only as hashes and valid for 30 days. Failed logins are limited to 10 per 15 minutes per IP and email.
- **CSRF.** State-changing API requests must be JSON, and cookies are `SameSite=Lax`.
- **Headers.** Pages are served with `X-Frame-Options: DENY` and a restrictive `frame-ancestors` policy, except the embed player for videos their owner has shared.
- **Access control** is enforced on the server for every page, API call, video file and progress stream.
- **Captured sites.** Only make videos of sites you own or have permission to promote.

## Troubleshooting

| Problem | What to check |
|---|---|
| `process.loadEnvFile is not a function` | Upgrade Node.js to 20.12 or newer. |
| `browserType.launch: Executable doesn't exist` | Run `npm run setup` (or `npx playwright install chromium`). |
| `spawn ffmpeg ENOENT` | Install ffmpeg and make sure it is on `PATH`. |
| The first video is slow to start | The Kokoro voice model is downloading (about 90 MB, once). |
| "We couldn't open that website" | The site is not public, blocks headless browsers, or needs a login. |
| Videos always use the basic writer | No AI writer is available: add a key under **AI keys**, check that **Use my AI keys** is on, or start Ollama. Free tiers can also run out for the day. |
| The Google button does not appear | Both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` must be set; restart the server. |
| Google shows `redirect_uri_mismatch` | The address you opened (for example `127.0.0.1` instead of `localhost`) must match a registered redirect URI, or set `GOOGLE_REDIRECT_URL`. See [SETUP.md](SETUP.md). |
| Port already in use | Set `PORT` in `.env`. |
| Cloud copies are not made | Run `npm run storage:check`. Technical errors are printed to the server console with a `[dev]` prefix. |

## Contributing

Issues and pull requests are welcome. Before opening a pull request:

- Follow the style of the surrounding code: ES modules, no build step, vanilla HTML, CSS and JavaScript in `public/`.
- Keep user-facing text (progress messages, errors, menus) in plain language. Technical details belong in server console logs prefixed with `[dev]`.
- Never commit `.env`, `data/` or `output/`.
- For pipeline changes, test a full render end to end.

## License

No license file yet. All rights reserved until one is added.
