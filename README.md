# Tourcut

Paste a website link and get a polished explainer video of it. Everything runs on your own computer and costs nothing.

Tourcut doesn't generate fake footage. It opens the real site, captures it in high resolution, and edits it the way a motion designer would: browser and phone mockups, smooth camera moves, zooms into key features, a cursor that moves like a hand, captions, a natural voiceover, and an original music bed that ducks under the voice.

## Quick start

Requirements: Node 20+, ffmpeg (`brew install ffmpeg`).

```bash
npm run setup     # installs packages + headless Chromium
npm start         # → http://localhost:3000
```

The first video downloads the voice model once (about 90 MB).

## Accounts and roles

Open <http://localhost:3000>: the landing page is public, everything else needs an account.

- **Signing up always makes a regular account.** Nobody can become admin through the website. Admins are made on the machine running Tourcut:
  ```bash
  npm run admin -- you@example.com            # create an admin (asks for a password) or promote an existing account
  npm run admin -- you@example.com --remove   # take admin rights away
  npm run admin -- --list                     # show admins
  ```
  Videos and AI keys from before accounts existed go to the first admin when they log in.
- **Videos are private.** Everyone, admins included, sees, re-renders, downloads and deletes only their own videos.
- **Users** make videos and manage their own AI keys. They get 10 videos a day by default. They can change their password or delete their account from **Account** in the user menu.
- **Admins** have no daily limit and get the dashboard at `/admin`: an overview with counts, users (change role, disable, delete, set a per-user daily limit), the local AI model (Ollama), and system status. They see how many videos each person made, never the videos or anyone's keys. Deleting a user also deletes their videos and keys.
- Access is checked on the server for every page, API call, video file and progress stream. A user asking for someone else's video gets a 404; a user opening `/admin` gets a 403.
- Accounts live in `data/users.json` (file mode 0600). Passwords are hashed with scrypt; sessions are random tokens kept in an httpOnly, SameSite=Lax cookie for 30 days (only a hash is stored). Logins are limited to 10 failed attempts per 15 minutes. To reset everything, stop the server and delete `data/users.json`; the next sign-up becomes admin again.
- The landing page demo plays `public/landing/demo.mp4` (poster `public/landing/demo.jpg`). Replace them with any video you make.

## How it works

| Step | What happens | Tech (all free) |
|---|---|---|
| Tour the site | Loads the page like a real visitor: dismisses cookie banners, scrolls to trigger lazy content, captures desktop (2x) and mobile (3x) screenshots of the homepage and key pages, and reads headings, sections, buttons, brand colors and logo | Playwright + Chromium |
| Write script | Plans the shots in code (title → overview → features → feed showcase → mobile → call to action; blog/product feeds are shown, never read out), then an AI model first writes a plain-English product brief and then the narration, in its own words | Gemini or Groq (free keys), a local model via Ollama, optional Claude, or a basic built-in writer |
| Record voice | Neural text-to-speech, one sentence at a time, with natural pauses; timing is used for captions | Kokoro-82M (open source, runs on CPU) |
| Score music | Composes a soft chord progression with a plucked arpeggio, matched to the tone | Procedural synthesis |
| Edit & render | Renders every frame from a timeline in parallel browser workers | Chromium + x264 |
| Mix & master | Voice EQ and compression, music ducked under the voice, loudness normalized to −15 LUFS | ffmpeg |

## Script writers (all free)

Each person adds their own free keys under **AI keys** in the studio's user menu, and can switch them off. Keys are only used for that person's videos. With *Auto*, Tourcut uses the first one available, in this order:

1. **Google Gemini.** Free key from <https://aistudio.google.com/apikey>. Best results, and it also looks at the screenshots.
2. **Groq.** Free key from <https://console.groq.com/keys>. Very fast open models.
3. **Local model (Ollama).** Fully offline. Install [Ollama](https://ollama.com); Tourcut starts it and can download `gemma3:12b` for you. Any installed model also works (qwen3-vl, qwen2.5, llama3.1 …).
4. **Claude Opus 5.5.** Paid and optional: set `ANTHROPIC_API_KEY` in `.env`.
5. **Built-in.** Offline fallback that narrates the site's descriptive copy.

Keys are checked with the provider, then stored encrypted (AES-256-GCM) in `data/keys/`, with the server secret in `data/secret.key`. The browser only ever sees a masked version. `GEMINI_API_KEY` / `GROQ_API_KEY` in `.env` are used only by scripts run outside the web app; keys saved in `data/settings.json` by older versions move to the first admin's account automatically.

## Using it

- **Length:** 30, 45, 60 or 90 seconds.
- **Format:** 16:9 (YouTube, websites), 9:16 (Reels, TikTok, Shorts) or 1:1 (feeds).
- **Export:** 24, 30 or 60 fps; 720p, 1080p, 1440p or 4K (the short side of the frame); standard, high or max quality. The studio's Download menu also offers HEVC, WebM, a 10-second GIF preview and audio only.
- **Tone:** changes the voice pace, music mood and script style.
- **Voice:** 9 Tourcut Original voices (blends of neural voices), 28 Kokoro voices, good macOS voices, or blend your own from any two voices.
- **Treatment:** natural, podcast studio, warm & close, radio host, bright, live room, movie trailer, vintage radio or phone call, plus pitch and pace.
- **Let AI choose (default with a key):** the AI reads the site's colours, type and copy and picks the tone, voice, voice treatment, music, editing and captions. It also picks a story structure (problem then fix, cold open, one big idea, walkthrough, who it's for, proof first, old way vs. new way) and which parts of the site to show, so videos don't all follow the same pattern.
- **Live footage:** each shot is filmed on the real site (scroll reveals, sticky headers, hover states, videos) instead of panning a screenshot.
- **Music:** seven original styles with real drums and bass (warm, bright & upbeat, funky groove, lo-fi, tech pulse, cinematic, soft piano). Cuts land on the beat, drums drop in on the first cut and the track ends on a hit at the end card.
- **Sound effects:** whooshes on whip pans and zooms, clicks, card pops, a riser into the end card.
- **Editing:** *Dynamic* (punch-in zooms, whip pans with motion blur, light leaks, 3D card showcases) or *Smooth*.
- **Captions:** word by word, bold, plain subtitles, or off.
- **Direction:** add free-text notes for the writer, e.g. "aim it at agencies".
- **Edit, then re-render:** change any line or headline, or swap voice, format or music, and re-render without capturing the site again.
- **Your own music:** drop tracks into `music/`.

Videos are saved in `output/<job-id>/` (`video-vN.mp4`, plus screenshots, script and voice files).

## Project layout

```
server.js              Express API, job queue, live progress (SSE)
public/                Web app (vanilla HTML/CSS/JS)
src/capture.js         Website capture
src/script/            Storyboard writers (builtin, ollama, claude) + copy rules
src/voice.js           Kokoro / macOS TTS, sentence timing → captions
src/music.js           Procedural score
src/compositor/        Motion-graphics template (deterministic, time-based)
src/render.js          Frame rendering, audio mixing, muxing
src/pipeline.js        Orchestration
```

## Notes

- Sites behind a login, or ones that block headless browsers, can't be captured.
- Only make videos of sites you own or have permission to promote.
