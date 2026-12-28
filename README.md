# Another Damned Workout App

ADWA is a self-hosted workout app with private accounts, a common exercise catalogue, routines, planning, completed-session logs, personal records, and optional imports. Manual workflows work without an AI provider or API key. The installable PWA supports offline library editing, planning, logging, and later resynchronization after initial online setup. External demonstrations and imports need network access.

Each installation has its own address, accounts and data.

[Registry images](#install-from-github-container-registry) · [Run locally](#run-locally) · [Screenshots](#screenshots) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

![ADWA desktop interface](docs/release/screenshots/adwa-1440.png)

## Feature status

| Available in the current build | Scope |
| --- | --- |
| Accounts and private libraries | First-account setup, sign-in/out, display-name profiles, per-account ownership |
| Exercises and routines | 32 starters including Walk/Run, editable definitions/images/links, filters and equipment exclusions, ordered prescriptions |
| Reviewed imports | Links, text, photos and short-video audio; optional local/cloud AI, explicit consent and request limits |
| Scheduling and planning | Date/time plans, routine snapshots, rescheduling, completion/skipping |
| Interval timer | Custom exercise sequences with individual durations, rest between rounds, pause/resume/reset, timed-movement presets, four offline sound cues |
| Completed training | Actual reps, kilograms, duration, distance and steps; history correction/deletion |
| Records and activity summaries | Best weights/reps/durations/distances/steps, fastest times at equal distances, pace and daily totals/charts |
| Offline PWA | Installation on trusted HTTPS, offline reopening/editing/logging, durable queues, explicit conflicts, resync and safe updates |

AI starts disabled and requires a configured provider for AI extraction. Walk/run measurements are manual. First sign-in, imports, uploads, profile changes and external demonstrations need a connection. Random routines, reminders, automatic sensors, richer progress analysis and rewards remain planned.

## Run locally

Install Node.js 24 or later, then run:

```sh
npm start
```

Open <http://localhost:3000> and create the first account. No package installation or build step is needed: the server uses Node's built-in HTTP, crypto, and SQLite modules, and the interface uses browser-native JavaScript. Node versions that label SQLite experimental may print a warning.

On an empty installation, read the setup code on the server with `cat data/setup-code.txt` (or use your configured data directory). Enter it in the first account form over localhost or trusted HTTPS. The code changes at each restart until setup completes and is removed after registration. Keep it private. Existing installations with accounts skip this step. Further registration is closed by default. To allow another person to create an account, restart with:

```sh
ADWA_ALLOW_SIGNUP=true npm start
```

Each account has its own private library. Return the setting to `false` when additional registration is no longer needed. Profiles currently support a display name; email changes and password recovery are not part of this increment.

## Install from GitHub Container Registry

Check [Releases](https://github.com/justcarver/adwa/releases) for published versions and the [package page](https://github.com/justcarver/adwa/pkgs/container/adwa) for available tags. Until the first images are public, use the [source build](#run-with-docker-compose). The tags below are examples. Each published tag selects Linux AMD64 or ARM64 automatically.

| Channel | Standard | With ffmpeg and yt-dlp |
| --- | --- | --- |
| Pinned beta | `0.1.0-beta.1` | `0.1.0-beta.1-video` |
| Latest beta | `beta` | `beta-video` |
| Pinned stable | `0.1.0` | `0.1.0-video` |
| Latest stable | `latest` | `latest-video` |

For a new installation, download the release source, open its directory and choose one tag. Pin a version for predictable upgrades. For example, after the first beta images are published:

```sh
cp .env.example .env
echo 'ADWA_TAG=0.1.0-beta.1' >> .env
echo 'COMPOSE_FILE=compose.registry.yaml' >> .env
docker compose pull
docker compose up -d --no-build --wait
docker compose exec adwa cat /app/data/setup-code.txt
```

Open <http://localhost:3000> and enter the private code. Skip the code command for existing installations. To switch from a source build, keep your current directory, Compose project name, volume and `.env`. Add or edit the two settings above without copying over your configuration.

For video, choose the matching `-video` tag, set `ADWA_AI_VIDEO_ENABLED=true` and configure the [transcription provider](#import-workouts). Pull and start again. Switching back requires setting the flag to `false` and selecting the standard tag. To pull either image directly:

```sh
docker pull ghcr.io/justcarver/adwa:0.1.0-beta.1
docker pull ghcr.io/justcarver/adwa:0.1.0-beta.1-video
```

Before upgrading, sync devices, record the current version and [back up the volume](#backup-and-restore). Update `ADWA_TAG`, run `docker compose pull` and `docker compose up -d --no-build --wait`, then check sign-in, history and images. For rollback, stop writes, preserve the newer volume, select the previous version and restore its matching backup into an empty volume before starting. Never delete the only copy of your data.

## Run with Docker Compose

To build from source, leave `COMPOSE_FILE` unset.

```sh
cp .env.example .env
docker compose up -d --build
docker compose exec adwa cat /app/data/setup-code.txt
```

Run the final command only on a fresh installation after startup. Enter its private code at <http://localhost:3000>. The named `adwa-data` volume holds the database and uploaded images, and survives container replacement. `docker compose down` retains it; `docker compose down -v` deletes it.

The default Node 24 Alpine image omits video tools. After changing `ADWA_AI_VIDEO_ENABLED` in `.env`, run `docker compose up -d --build`. For standalone builds, pass `--build-arg ADWA_AI_VIDEO_ENABLED=true` and also enable the setting at runtime. To refresh the base and installed packages, run `docker compose build --pull --no-cache` followed by `docker compose up -d`.

For access from a phone on your local network, set `ADWA_BIND_ADDRESS=0.0.0.0` in `.env`, restart Compose, and visit `http://<server-LAN-IP>:3000`. For internet access, use an HTTPS reverse proxy, set `ADWA_SECURE_COOKIES=true`, and preserve the original request `Host` and `Origin`. The app rejects cross-origin writes; configure the proxy to forward those headers consistently. Keep initial account setup reachable only by you until you finish creating it.

## Use the library

1. Start with 32 common exercises: bodyweight movements, core exercises, powerlifting lifts, dumbbell strength work, Walk, and Run. The 30 strength/bodyweight entries include original cues and technique demonstration links; Walk and Run link to NHS guidance. New accounts receive private editable copies. Existing accounts receive Walk and Run once on upgrade without restoring previously deleted starters. Restarting preserves edits and deletions. **Restore starter exercises** adds missing entries without overwriting your definitions. See [exercise sources](docs/exercise-sources.md) for external links and publisher attribution.
2. Create your own exercises with instructions, equipment, and tags. Leave equipment empty for bodyweight exercises. Attach a PNG, JPEG, GIF, or WebP image up to 5 MB, or provide an image URL. Source and technique links are editable.
3. Search the library and filter by tag, required equipment, or equipment to exclude. Equipment exclusion omits exercises requiring any listed item.
4. Build routines from your exercises. Set the order, sets, reps, duration, weight in kilograms, distance in meters, steps, and notes for each entry. You can repeat an exercise in a routine.
5. Edit routines as needed. To delete an exercise used by a routine, remove it from that routine first.

Remote image URLs are loaded by your browser when viewed. Uploaded images stay on your server and require your session to access. Technique links open the publisher's video/animation page only when selected; the app does not embed or download those demonstrations.

Uploaded files are retained when an exercise is deleted or its image is replaced; automatic cleanup is not included yet. Include these files when estimating storage and backing up the instance.

## Plan and record training

- **Plan** schedules a routine or an ad-hoc workout on a local calendar date, with optional time and notes. Reschedule it, mark it completed/skipped, or log its actual performance. Schedules preserve their original routine and exercise definitions when the library changes.
- **History** records completed sessions, from a plan or independently. Enter actual reps, kilograms, duration, distance, and/or steps per set. Prescribed targets appear as hints; actual fields start blank. Edit or delete logs to correct mistakes. Historical definitions survive library edits and deletions.
- **Walk** and **Run** use the same exercise library and log. Enter distance in meters, kilometers, or miles, elapsed minutes/seconds, and optional step count. These are manual entries; automatic GPS and step sensors are not implemented.
- **Records** shows best weight, reps, longest duration, distance, and steps per completed set. Fastest times compare the same exact distance and show pace. Recorded movement time, steps, and distance feed totals and daily charts. Correcting or deleting a log recalculates results. Uncompleted sets and prescribed targets do not count.

## Time a workout or movement

Open **Timer**. Enter a workout name and name each exercise with its own minutes/seconds. Use **Add exercise** to build a sequence of 1–100 exercises, and **Move up**, **Move down**, or **Remove** to adjust it. Set rest minutes/seconds and rounds, then press **Start**. Each round runs the entire exercise sequence without rest between exercises, then rests before repeating. For example: Sprint 30s → Squats 45s → Plank 20s → Rest 15s. The timer finishes after the last exercise of the last round, with no final rest. Zero rest moves straight to the next round. Each exercise lasts 1 second to 24 hours, rest can be zero to 24 hours, and rounds range from 1–100. Choosing a timed routine movement replaces the sequence with that movement and prefills its duration and set count; rest stays manual.

Use **Pause**, **Resume**, or **Reset**. The clock shows the current exercise and what comes next. The timer continues when navigating to another ADWA view, with an active-timer strip to reopen it. Separate generated cues mark a round starting (high double tone), the next exercise (alternating triple tone), rest starting (low tone), and session completion (rising chime). Sound previews, mute, and volume controls are available. Start/Resume or a sound-test button enables audio through your browser's user-interaction rules; no microphone permission or audio downloads are needed.

The prepared timer works offline. Settings and interrupted progress stay on the same device/account; reopening restores a paused timer and requires Resume to enable sound. These settings are not synchronized across devices. Timer completion does not create a workout log or infer actual performance: enter it in History separately. Browser storage can be cleared by the user/OS, so timer recovery is best effort.

Keep ADWA open, visible, and your device volume on for dependable cues. The app requests a screen wake lock when supported. Locked screens, background tabs, battery restrictions, and suspended apps can delay or silence sounds; this is not a background alarm. Deadline-based timing catches up when callbacks resume, without a burst of missed interval beeps. See [browser audio](https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API/Best_practices) and [screen wake behavior](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API).

## Install and use offline

Open the app online and sign in once to prepare its browser storage. Use **Install app** or **Install & offline help**; iPhone/iPad Safari uses Share → Add to Home Screen. Installation and reliable offline reopening require trusted HTTPS (localhost is suitable for desktop development). Plain `http://<LAN-IP>:3000` can test online features but cannot prepare a phone's service worker.

After preparation, exercises, routines, plans, workout logs, and records work offline. Changes are stored in IndexedDB before the UI reports them saved. Reopening or refreshing retains pending work. The sync bar shows connectivity, pending count, errors, and a manual **Sync now** control. Synchronization runs on reconnection, focus, and reopening while the app is active. Closed-app background synchronization is not promised.

Conflicts preserve both versions for explicit review: keep the server version or keep yours against its current revision. Dependent changes remain queued if a referenced snapshot no longer matches; review/edit or export them. Retried requests use persistent receipts to avoid duplicate workouts after a lost response. Updates wait for an explicit action so active forms are not forcibly reloaded, and preserve the pending queue.

Imports (including AI), uploads, profile changes, starter restoration, and external demonstration/guidance links need a connection. Uploaded or remote exercise images are not cached for offline use. First account creation and sign-in require the server. An expired or changed account retains pending work under its original owner; sign back into that account to synchronize it. Logout refuses to discard pending work without confirmation. Browser storage can be cleared by the browser, OS, or user; **Export pending** saves a recovery JSON file, not a full backup or an automatic restore/import facility. Server backups do not include changes still pending on a device.

### App updates versus workout synchronization

Deploying new code and syncing workouts are separate operations. The server hashes the web assets at startup; restart/redeploy the workout app container after updating its source. Its service worker downloads a complete new shell when an online device checks for updates. The app checks on opening/registration, reconnection, focus and becoming visible (focus checks are throttled), and **Sync now** forces a check. An offline device keeps its cached version until it can connect.

When **Update available** appears, save/close any open form and finish or reset a running/paused timer, then select it and confirm the reload. The app does not force an update over those activities. A downloaded worker can also activate when all older ADWA windows close; reopen online to use the new version. The IndexedDB workout queue survives updates, and interrupted timer state restores paused on the same device. Closing just one of several browser/PWA windows may leave the old worker in use.

Workout/library changes synchronize independently while ADWA is open; updating app files does not upload pending changes or overwrite them. There is no guaranteed instant push of new app code to an already-open or offline phone. If a release is not visible, open online, select Sync now, wait for Update available, and finish the update action. The public landing page is a separate deployment from the workout app and its PWA cache.

### HTTPS behind a reverse proxy

Choose your own hostname, for example `https://adwa.example.com`. Configure that hostname's trusted certificate and forward to this computer's HTTP port 3000, preserving the original `Host` and `Origin`. Keep the upstream reachable from the proxy. Once using HTTPS, restart ADWA with `ADWA_SECURE_COOKIES=true` (export it for direct Node, or set it in Compose's `.env` and recreate the container). Secure cookies prevent direct plain-HTTP LAN sign-in, so use the HTTPS hostname thereafter.

Test from the phone: open that HTTPS address online, sign in, wait for synchronization, install, enable airplane mode, reopen, and save a test walk. Reconnect and verify it appears once in History. DNS/TLS/proxy forwarding and phone verification remain installation steps. The public `anotherdamnedworkout.app` landing page is separate from this installation. No public hosting is required for PWA support.

## Import workouts

Choose **Import workout**, select a link, pasted text, photo, or video, then **Extract workout**. Inspect the draft, correct prescriptions, choose existing exercises or create new ones, and save explicitly. Discarding a draft creates no exercises or routine. Saving never calls a model and never overwrites reused exercise definitions. The original source is preserved on the routine and newly created exercises.

The workflow is inspired by [Norish's import options](https://docs.norish.dev/recipes/importing/), adapted for exercise routines. AI is off by default. A separately unchecked permission is required for each AI extraction, with mode and remaining request counts shown beforehand.

Without AI, paste structured workout JSON or a simple list such as:

```text
Home circuit
Push-up 3 x 10
Plank 3 x 30 sec
```

Public links are checked for structured workout data or simple exercise text first. Arbitrary prose needs optional AI. Imports read public HTML/text only: JavaScript-rendered, protected, paywalled, and sign-in-only pages may require pasted text or screenshots. Source requests cannot access loopback/private/reserved networks, credentials, or nonstandard ports; DNS and redirect destinations are checked and connections pinned. Reads are bounded to 2 MB and 15 seconds.

### Configure optional AI

The instance owner configures an OpenAI-compatible endpoint on the server; credentials are never sent to browsers. Use `local` for a provider running on loopback or a private LAN, or explicitly select `cloud` with HTTPS and a key. A concrete model name must be supplied. The chat endpoint must accept `/chat/completions`, JSON response mode, and an output-token cap.

For a model you already run locally, export settings before direct Node startup:

```sh
export ADWA_AI_MODE=local
export ADWA_AI_BASE_URL=http://127.0.0.1:11434/v1
export ADWA_AI_MODEL=your-installed-model
npm start
```

Replace `your-installed-model` with its actual identifier. This endpoint shape is supported by [Ollama's local compatibility API](https://docs.ollama.com/api/openai-compatibility); compatible LM Studio or local gateways can also be configured. Local mode rejects public endpoint addresses and obvious cloud-routed model names. The model server itself must also have cloud forwarding/fallback disabled: ADWA cannot inspect what an operator-controlled gateway does behind its endpoint.

For Compose, set the same variables in `.env` and recreate the container. A model on the Docker host can use `http://host.docker.internal:11434/v1`, provided its listener is reachable from the container; `127.0.0.1` inside the container refers to the app container. Keep that model listener accessible only to your trusted network.

For cloud mode, set `ADWA_AI_MODE=cloud`, an HTTPS `ADWA_AI_BASE_URL`, `ADWA_AI_MODEL`, and `ADWA_AI_API_KEY`. Choosing a cloud provider and consenting to extraction sends the source material to that provider and may incur charges.

Photo import accepts one PNG/JPEG/WebP up to 5 MB. Enable `ADWA_AI_VISION_ENABLED=true` only for a vision-capable model. Images are checked by signature and size, not fully decoded on the server.

Video import accepts public HTTPS YouTube, Instagram, TikTok, and Vimeo links to clips up to five minutes/25 MB. Enable `ADWA_AI_VIDEO_ENABLED=true` and set `ADWA_AI_TRANSCRIPTION_MODEL`. The **same configured provider endpoint** must support both `/audio/transcriptions` and chat completions; a text/vision server alone does not imply transcription support. Source builds with Compose install ffmpeg and yt-dlp from Alpine only when video is enabled. Direct Node installs need these tools on `PATH`. No cookies or sign-in credentials are used for videos. Downloads pass through a per-import public-address filtering proxy; temporary clips/audio are deleted after processing. Site restrictions and upstream extractor changes can prevent a download. Paste a transcript with its source URL or use screenshots when a clip is unavailable.

Video extraction uses spoken audio, so movements or measurements shown only on screen can be missed. Review them against the source or import a screenshot. A video extraction reserves **two** provider requests, one for transcription and one for extraction; other AI extractions reserve one. No automatic retry or background enrichment runs. Already-started requests can still count when a preview is cancelled.

Daily request-attempt caps default to **20 across the instance** and **5 per account**, persisted across restarts and reset at midnight UTC. Failed, timed-out, and interrupted attempts count conservatively. Output defaults to at most 4,000 tokens per extraction. These controls bound requests and output; **they are not a guaranteed currency budget**. Provider-side billing limits remain useful for cloud services.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Node server listening address |
| `PORT` | `3000` | Node server port |
| `ADWA_DATA_DIR` | `./data` | SQLite database and uploaded images |
| `ADWA_ALLOW_SIGNUP` | `false` | Permit registration after initial setup |
| `ADWA_SECURE_COOKIES` | `false` | Send session cookies only over HTTPS |
| `ADWA_BIND_ADDRESS` | `127.0.0.1` | Compose host binding |
| `ADWA_PORT` | `3000` | Compose host port |
| `ADWA_AI_MODE` | `disabled` | `disabled`, `local`, or explicit `cloud` |
| `ADWA_AI_BASE_URL` | Local `/v1` endpoint; cloud uses `https://api.openai.com/v1` | Compatible API base URL |
| `ADWA_AI_MODEL` | Empty | Required chat model when AI is enabled |
| `ADWA_AI_API_KEY` | Empty | Server-only key; required in cloud mode |
| `ADWA_AI_VISION_ENABLED` | `false` | Allow screenshot/photo input |
| `ADWA_AI_VIDEO_ENABLED` | `false` | Allow video download and transcription |
| `ADWA_AI_TRANSCRIPTION_MODEL` | Empty | Audio model required for video |
| `ADWA_AI_DAILY_LIMIT` | `20` | Instance-wide UTC daily request attempts |
| `ADWA_AI_USER_DAILY_LIMIT` | `5` | Per-account UTC daily request attempts |
| `ADWA_AI_MAX_OUTPUT_TOKENS` | `4000` | Maximum extraction output tokens |
| `ADWA_AI_TIMEOUT_MS` | `90000` | Provider request timeout |

For direct Node usage, export environment variables yourself; `.env` is consumed by Docker Compose only. Sessions last up to 30 days, are stored as token hashes, and are invalidated on logout. Passwords are salted and hashed with scrypt. Library requests enforce account ownership. The app has no administrator bypass to read another user's library.

## Privacy on shared devices

Offline workouts and pending edits stay in this browser profile. An expired session preserves them for reauthentication. Use a private OS account on a locked device. Before handing the device to someone else, reconnect, confirm sync has finished, and explicitly log out. Clearing browser storage before synchronization can permanently lose pending edits. Protect exported files separately.

## Image storage

Set `ADWA_MEDIA_QUOTA_MIB=250` to allow 250 MiB of uploaded images per account. The default of zero preserves unlimited aggregate storage. The 5 MiB individual limit still applies. Restart the Node service or recreate the Compose container after a change.

Existing files remain readable when above the limit. Replaced and detached images still count because saved versions or offline changes may refer to them. Avoid deleting files directly. Increase the limit if necessary and monitor free space for the database, backups and temporary files separately.

## Backup and restore

Back up the entire data directory, including images. Stop the app while copying so the SQLite database and its WAL journal remain consistent. A database-only copy loses uploaded images.

For a direct Node installation, stop the process and copy `data/` to a separate backup location. Restore that complete directory before restarting, and ensure the server user can write to it.

For Compose, the following creates a consistent archive in the current directory:

```sh
docker compose stop adwa
docker compose run --rm --no-deps -T --user root --entrypoint tar adwa -czf - -C /app/data . > adwa-backup.tar.gz
docker compose start adwa
```

To restore, stop ADWA, preserve the current volume as a separate backup, and restore into an empty volume. With the image built and an empty volume, run:

```sh
docker compose run --rm --no-deps -T --user root --entrypoint sh adwa -c 'tar -xzf - -C /app/data && chown -R node:node /app/data' < adwa-backup.tar.gz
docker compose up -d
```

Restore only archives you trust. Account credentials and sessions are part of the backup; protect it accordingly.

## Upgrade and verify

Sync devices, stop the service and back up the complete data volume before changing versions. Record the current image ID or Git commit. Check out the release, run `docker compose up -d --build` with the same project name and volume, then check `/api/health`, sign-in, a historical workout and an uploaded image. If rollback is needed, stop writes, preserve the new volume separately, and restore the pre-upgrade backup to an empty volume using the previous version. Later changes will need reconciliation.

To rehearse backup and restoration with synthetic data, run `bash tools/restore-smoke.sh IMAGE_TAG` against a local image. Pass a previous compatible image tag as the second argument to test upgrading the original volume and restoring the backup with the previous image. For rootless Podman prefix the command with `ENGINE=podman`. The test uses two temporary named volumes and no host ports. It does not inspect or restore your production backup.

## Development and verification

```sh
npm run dev
npm run check
npm test
npm run test:browser
npm run test:imports
npm run test:import-metrics
npm run test:training
npm run test:interval
npm run test:offline
npm run test:pwa
```

Tests use isolated temporary directories and mock compatible providers. They cover accounts, ownership, starter migrations/seeding/restoration, reviewed import transactions, consent and persistent quotas, image/video/provider behavior, public-source network protections, schedules, immutable snapshots, actual metrics, records, revision conflicts, replay receipts, rollback, and persistence. They do not modify your normal data directory or call paid/live models.

With Chromium installed, `npm run test:browser` also runs real browser workflows against an isolated temporary server. Use `CHROMIUM_PATH` for a non-default browser executable. It covers setup, images, filtering, routine ordering, edits, profile, mobile layout, session restoration, sign-in/out, and deletion confirmations. The test browser disables its sandbox for compatibility with containerized development; use it only for this local test app. Set `ADWA_SCREENSHOT_DIR` to an existing directory to capture desktop and mobile screenshots.

`npm run test:imports` adds the integrated browser workflow for the seeded catalogue, technique links, building a routine from starters, no-AI and mock-provider imports, review/discard/save, source preservation, mobile layout, and explicit starter restoration. It also uses temporary storage and a local mock provider, with no paid model calls.

The interval browser test covers real AudioContext cue scheduling, customizable exercise sequences and durations, adding/removing/reordering exercises, work/rest rounds, completion without final rest, pause/navigation, offline restoration of the current exercise, timed presets, account separation and blocking app updates during a timer. The training browser test exercises planning, actual performance, records, mobile forms, offline hard reload, and reconnection. The offline-client browser suite covers durable queues, lost acknowledgments, account separation/expiry, concurrent tabs, and explicit conflict resolution. The PWA browser test checks manifest/icons, shell updates, offline reopening, retention of pending operations across updates, and exclusion of private APIs from the shell cache. These use Chromium on trustworthy localhost; actual installation and certificate trust on a phone require the HTTPS proxy above.

Report bugs with the release version, browser and reproduction steps. See [SECURITY.md](SECURITY.md) for private reports.

## Screenshots

[Desktop](docs/release/screenshots/adwa-1440.png) · [Workout editor](docs/release/screenshots/adwa-training-editor-390.png) · [Interval timer](docs/release/screenshots/adwa-interval-390.png)

## License

ADWA is licensed under the [GNU Affero General Public License, version 3 only](LICENSE) (AGPL-3.0-only). It comes without warranty. If you modify ADWA and let users interact with that version over a network, prominently offer those users its corresponding source for free under the license. See section 13.

External exercise links are documented in [Exercise sources](docs/exercise-sources.md). Third-party components installed by the Dockerfile retain their respective licenses.
