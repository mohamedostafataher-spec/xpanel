# Xpanel: a small Xtream-compatible panel for official channels

Free, original code. It does not restream: players are sent to the official stream URL, so it needs no powerful server. It works with Xtream-style apps (IPTV Smarters, IPTV Extreme and similar) using Xtream login or an M3U link.

**Official / legal channels only. Not for sale. See LICENSE.**

## What you get
- Xtream API: `/player_api.php`, `/get.php` (M3U), `/live/USER/PASS/ID.ts`
- Admin page: `/admin` (manage lines: username, password, expiry)
- Shared channel list: the owner publishes one `channels.json`; every instance syncs it every 5 minutes. Channels then cannot be edited locally.

## Setup (free, ~10 minutes)
1. Get your own copy of this folder (fork the repo).
2. Copy `config.example.json` to `config.json` (or set env vars) and fill:
   - `admin_password`: a long password only you know
   - `channels_url`: the owner's shared `channels.json` link (raw URL)
   - `supabase_url`, `supabase_key`: only for serverless hosts like Vercel (see 3b)
3. Pick one host:
   a. **Any host with a disk or a Node runtime**: `node server.js` (env `PORT`). Lines are kept in `data.json`.
   b. **Vercel (free Hobby, personal use)**: import your fork; add env `ADMIN_PASSWORD`, `CHANNELS_URL`, `SUPABASE_URL`, `SUPABASE_KEY` (service key). Create a free Supabase project and run `schema.sql` once. Vercel storage is not permanent, so Supabase is required there.
4. Open `https://YOUR-HOST/admin`, enter your password, add a line, copy the M3U link or Xtream login into your player.

## Channel list format
See `channels.example.json`. Each channel needs `name` and an `http(s)` stream URL. Only add streams the owner publishes officially.

## Limits
Live channels only (no movies/series, no EPG, no reseller credits yet). Connection limits are not enforced because streams are not proxied.
