# Remotion effect workspace

All generated and edited works use one three-layer ReAct workflow. Outer routes a request with
`tools.plan_execute`; delegation starts one `build` or `edit` step. Plan designs additional steps when requested
or recovers a blocked step. Executor edits `Effect.tsx` and `effect.json`, checks and saves the result, then reports
with `tools.report_step`. The host publishes only the latest task candidate whose files are unchanged and whose
acceptance image reached Executor. Questions and greetings can finish without a version; a delegated task cannot
replace its result with an ordinary answer. Ambiguities are resolved with sensible choices and suggestions unless
the task actually requires user input.

The previous Preset composition path, built-in effect recipes and `IMV_REMOTION_AGENT` setting have been removed.
Older records remain readable. Opening an older work for a model edit silently converts a copy into this workspace;
manual parameter saves keep their existing model-free path and historical versions remain immutable.

## Free-form effects

The tool contracts are in `docs/remotion-agent-tool-contracts.md`. New works start with a component and a manifest;
all historical versions open through `restore_version_files` in the same task-local workspace.

- **Workspace** (`tools/workspace.py`, `tools/effect_tools.py`). The Executor writes `Effect.tsx`, a default-exported
  component that may import the content runtime `"imv"` (`remotion/imv-runtime.tsx`), and `effect.json`, the manifest
  `EffectManifest`: kind, description, layout box, for text effects `text` (sample content, keywords, line starts,
  bilingual, keyword look and its default switch, font size, one font per line, gaps, arrangement) and `params`, the effect's own style
  parameters with schema, default, title and `group` (stored as `x-imv-group`, a panel label rather than a value constraint). A new work starts from a still starter of its kind that passes
  every check and follows the new-chat switches; an edit restores the accepted version's files with the user's
  current parameter values written back into the manifest. `keyword_look` declares the keyword appearance capability;
  `keyword_enabled` supplies its `keywordEffect` default (true when omitted). Turning it off keeps the capability and
  controls, and the free-form category gate accepts either boolean default. Restoring older manifests with fewer font
  entries than lines expands them before applying each line's saved font, weight and size ratio.
- **Assembly.** `assemble` derives a text effect's configuration parameters from `text` with `text_configuration`
  (the same names, schemas and titles as a text block, without `effect{k}`), merges the style parameters (bounds, a
  colour pattern, titles and out-of-range defaults are corrected and noted; numeric enums keep any optional bounds,
  and a host configuration name is left out)
  and bundles the single instance `effect` with `compose_source`, which inlines the runtime. The Sprite stores the
  manifest in `SpriteDraft.effect`; its code still imports only React and Remotion, so publication, templates, the
  bus and video composition are unchanged. A sample that fits no shape (1 to 4 non-empty lines for regular text,
  or 2/4 alternating Chinese/English lines for 双语), differs from the selected physical `line_count`, or misses a
  switch the user turned on is refused with its field. Legacy 双栏 requests require two content groups, so both
  assembly and the save gate require four physical lines when the generated effect is bilingual, otherwise two.
- **Runtime.** `useTextContent` splits `text`/`textEn` into the lines the bus fills (by `lineStartFrames`, pairing a
  bilingual effect's lines), cuts each line at the first literal hit of each keyword and gives each line's start,
  font and size; `TextRoot` lays the lines out (stack or overlap, `lineGap`, `translationGap`), sets the fonts, keeps
  a line that has not started hidden with its space and carries the `data-imv-tier` markers; `KeywordRun` applies the
  six keyword options and `data-imv-keyword`; `useTiming` and `splitGlyphs` are optional helpers. It holds no effects.
- **Gate.** `validate.check` and `effect.save` run the component's own source policy and TypeScript check, the
  category's required parameters and, in the isolated browser, transparency, both render lengths, `text_fit` (with an
  empty `text_fit_parameters` for new components, so lines may be timed independently but must not jump; historical
  components retain their layout check as described below) and the `effect_contract`
  probes of the validation worker: other injected text must be what it shows, a keyword hit takes keywordColor and
  keywordBold with the keyword effect off, every default line is shown in full on frame `duration_frames // 2` (the
  middle-frame sample used for one-/two-frame text intervals, with every line starting at zero), lowering `fontSize` between two legal
  sizes at least 25% apart shrinks the text. Style parameters (and `keywordEffect`) are sampled between their two ends
  (screenshot comparison with alpha preserved, so white text can disappear visibly). If defaults hide a parameter, its endpoints are also compared with each
  other boolean flipped, then all other booleans on or off, always holding those controls fixed between endpoints.
  These bounded probes do not enumerate every combination or change saved defaults. No visible difference is only an
  advisory `notes` entry on check/save: periodic endpoints or limited samples cannot prove a control unused. It does
  not block saving or frame capture, and the Executor should not remove controls or retry solely to clear the note;
  the user can inspect the result and ask for adjustments. Actual runtime errors and the required content/layout
  checks still fail. A check failure is a
  `passed: false` result; a save failure is `CODE_VALIDATION_FAILED` listing every problem.
- **Observations.** `preview.render` (at most 12 per task, never cached as a publication report), `effect.save`'s
  acceptance sheet and
  `image.inspect` crops reach the Executor once, as a message appended to its window; that message numbers its own
  images from 1, independently of reference images and earlier observation messages. An edit starts with the accepted
  version's middle frame, rendered once by the host and shared with the Plan layer, which sees it after the reference images
  (`accepted_version_images`) when it designs or recovers an edit. This baseline always uses the accepted source and
  saved parameters, including after checkpoint recovery; unfinished workspace edits never become baseline evidence.
  Long-text previews preserve the line/language shape and count inserted newlines within their 100-character budget.
- **Motion from the running code, pictures as the fallback.** Each capture also measures every line and keyword hit on the
  trial frames (`measureSubjects` in the validation worker: text box centre and width with transforms applied, painted
  opacity, share of characters painted), and `tools/workspace.motion_facts` turns that into sentences in `motion` on the
  `effect.save` and `preview.render` replies, relative to the resting position on the middle frame, such as "first painted
  at frame 3 (0.10 s), 700 px to the right of its resting position". The Executor judges direction and order from them.
  `effect.save` sends only the middle frame, for what cannot be measured (colours, fills, clipping, doubled text); a preview
  shows keyframes on request. An edit gets the accepted version's measurements as `base.motion` and its middle frame.
- **Keyframes.** Unless a preview names frames, the host shoots trial frames (every 3 frames in the opening, the closing
  and after each later line appears; a few elsewhere; the middle frame) and `tools/workspace.keyframes` keeps at most 8:
  the first and last visible and the middle frame, and frames spaced evenly by summed brightness change, at least 3 frames apart. A
  step below 20% of the biggest counts as no motion, so a pulsing glow does not take an entrance's frames; a still effect gets only the fixed ones.
- **Loop.** The three layers stay. The host's default plan is one step, `build` or `edit`, done when the latest save's
  result reached the window and the files did not change since. Every publication route checks this, including Plan
  completion and automatic completion at the tool limit; an exhausted task with unsaved edits fails instead of delivering
  an older candidate. Steps with the `effect` module can supply `steps.<id>.outputs.sprite` to later steps.
  A step the Plan layer designs without the effect module
  is done when `validate.check` passed on the files as they stand. Outer gets low-detail images and relays the user's
  intent without inventing unrequested motion, staggered timing or keyword highlighting (requests that name no motion
  stay still) or guessing fine visual details; it separates the underlying video scene from text-attached translucent
  or full-width backdrops, while Executor inspects full-resolution references for text backdrops (using `x: 0, width:
  1080` when a band spans the canvas width, with horizontal text padding inside `Effect.tsx`). Executor may batch
  `workspace.write`/`workspace.edit` directly with `effect.save` when extra preview frames are not needed; if a
  workspace write or edit fails inside a batch, the host stops subsequent valid tool calls in that batch with
  `NOT_EXECUTED` so `effect.save` cannot save stale workspace contents. Once a candidate is saved, `needs_input` and `ask` are refused through both tool calls and text-protocol replies:
  the last step's `tools_report_step` carries `choices` and `suggestions`, stored as `GenerationJob.reply` and shown
  as the assistant message (suggestions as options) instead of the fixed success text.
- **Prefix cache.** Model providers bill cached input far lower, and a cache hit needs an identical prefix, so every
  Executor request of a step extends the previous one. The system prompt and the whole workspace tool list stay the same for
  the task; `StepWindow` never evicts group by group (dropping the oldest group would change everything after it), and
  `AgentRun` replaces it whole only past `WINDOW_BYTES` or `WINDOW_IMAGES`, with the current files and the newest small
  exchanges. The request, step, task facts, font library, files and reference images sit at its start and remain pinned
  when the provider trims old exchanges for the token budget, both on dispatch and after compaction. Inline files have
  a shared 64 KB serialized UTF-8 budget; larger files stay intact in the workspace, listed under `files_omitted` with
  instructions to read them. `workspace.read` returns bounded pages; pass its `next_offset` back as `offset` until the
  field is absent (offsets count Unicode characters). Images are held by path and
  encoded when sent (`provider.expand_image_paths`); after the window comes only `turn_state`. A step the Plan layer
  adds gets a new window, keeping the system prompt and tools cached.
- **Turns.** The runtime appends a `Host record (data):` entry with each task's outcome to the Outer window and
  re-sends the images of earlier messages (newest first, eight images in all); the Executor's handoff lists the
  earlier turns. The snapshot lists the work's `versions` (including older composed versions), and `workspace.read {path, version}` returns an
  earlier version's files with its parameter values, so an edit can go back to it. Style parameter schemas may carry `x-imv-group`, which publication copies into
  `SpriteParameter.group` so the template editor shows grouped cards that templates adjust per placement.
- **Library.** Accepted generation atomically archives the complete `Effect.tsx`/`effect.json` pair in
  `remotion_effect_sources`, deduplicated by content hash. Every user can search descriptions with `library.search`
  and read files with `library.read`, even before asset publication. Reuse copies source into a fresh workspace.

### Opening historical versions

`restore_version_files` copies the accepted candidate's complete TSX into `Effect.tsx`. It stores the exact schema
and current defaults in `effect.json` under `contract.parameter_schema` and `contract.default_parameters`, including
nested instance props, local schema references and manual parameter revisions. Preview keywords and the original
content box are retained; the latter preserves the published transform pivot. The source already draws the whole
canvas, so assembly bundles it directly without placing it in another layout box or re-running a role composer.

For historical still text, `contract.text_fit_parameters` retains the original layout-only cue-off switches: a cue
may remove an earlier line when the next appears, so content/layout probes temporarily disable that wrapper while
wiring probes use staggered line starts with the actual effects enabled. The original cue hold and line-jump checks
still reject hidden waiting text or displaced lines. This metadata must come from an accepted version; workspace
edits cannot invent measurement bypasses. Neither probe patches nor line starts change saved defaults or source.
Stored font controls stay open strings; the generation gate checks their defaults against the current font library
without freezing the schema again.

The converted manifest uses `contract` instead of `text`/`params`. The same preview, validation, save and publication
checks apply. A successful edit saves a normal workspace version with this contract; reopening it retains the
edited source and current defaults. `workspace.read {path, version}` performs the same conversion on demand for a
historical version without writing to storage. No migration job, confirmation prompt, old Agent route or bulk
rewrite is needed. The parameter panel keeps typed nested controls and falls back to JSON for complex schemas.

Frozen fixtures under `server/tests/fixtures/remotion_legacy` capture outputs of the removed composer. Regression
tests cover single-line, two-line, bilingual, cue and box compositions, edit/save/reopen, immutable history and content
bounds; opt-in browser checks compare frames before and after conversion and reject inverted or unwired cues.

## Tool catalog

Nine callable tools are registered in `tools/catalog.py`; there are no deferred business tools.
Provider wire names use underscores (for example `workspace_edit`).

| Tool | Behavior |
| --- | --- |
| `workspace.read` | Reads current or historical files in bounded pages, or the read-only `imv-runtime.tsx` |
| `workspace.write` | Replaces one workspace file; a malformed manifest changes nothing |
| `workspace.edit` | Applies exact replacements atomically; every old string must occur once |
| `preview.render` | Captures frames and measured motion, optionally with text or duration variants |
| `validate.check` | Runs the save gate and returns all problems without saving |
| `effect.save` | Runs the gate, saves a task candidate and provides its motion and middle frame |
| `library.search` | Searches summaries of shared accepted complete components |
| `library.read` | Reads a bounded page of an immutable source file by ID |
| `image.inspect` | Crops and enlarges a reference image |
| `tools.inspect` | Reads a named tool's typed contract, including the host controls |

Outer executes `tools.plan_execute` and optional `sprite.search`; Plan executes `tools.plan_execute`. Executor gets the fixed business tool list plus
`tools.report_step`; inspection never grants permission to execute another layer's control. Removed names such as
`preset.create`, `preset.modify`, `sprite.compose` and `sprite.create` are unknown tools. Historical loop records
may still contain those names and remain readable.

## Storage

The backend keeps no SQLite file. Works, jobs, accepted versions, undelivered events and
overlay render tasks are tables in the shared MySQL database (`tables.py`, created on first use next to
`remotion_sprites`). The backend runs as a single instance: one in-process lock serializes write transactions,
startup interrupts jobs a previous process left running and finishes interrupted deletions. A lease row
(`remotion_instance`) enforces it: startup acquires the lease or the first Remotion request answers 503 ("another
backend instance is using this database's queue"), the instance renews it every 10 seconds and releases it on a clean
shutdown. A crashed instance's lease expires after 30 seconds, so a restart after `kill -9` may have to wait that long.
An instance that finds its lease taken (it stopped renewing, for example during a long database outage) stops
claiming jobs and sweeping. A second backend on the same database (for example a Debug desktop backend reading the
same `server/.env`) is therefore refused instead of interrupting the first one's running jobs. MySQL 8.0 or later is required: acknowledged events are deleted and clients resume after the last event
ID, which relies on InnoDB keeping its AUTO_INCREMENT counter across restarts (5.7 resets it to the highest row).

Every work belongs to the client device that created it. JSON routes of a work require the `X-IMV-Device`
header (a UUID the client keeps in its local session database) and treat another device's work as missing. A device
is recorded when it creates its first work and its activity time is refreshed at most hourly; other header values add
no rows;
browser-embedded reads (preview page, fonts, artifact download) are addressed by unguessable IDs.
Chat history lives on the client: the server buffers public messages and events only until the client stores them
locally and acknowledges the last event ID with `POST /works/{id}/ack`. The open work streams its events over SSE
(`GET /works/{id}/stream`; an idle stream sleeps until a commit appends an event of its work, with a 5 second read as a safety net, so it costs the database almost nothing); works the client is not showing catch up through `GET /works/{id}/events?after=<id>`,
one page per call in the same shape, until an empty page. There is no server-side work list: the sidebar reads the
client's local store. Acknowledged events are deleted; once a work
has no undelivered events, its finished progress, rounds and messages go too. Only the latest job's routing/status
metadata stays. Its input, questions, reply, and the work's original request are cleared after ACK or event expiry.

The client owns the original request, Outer context, outstanding questions, and recovery checkpoint. Desktop
SQLite schema 2 adds `images` (PNG BLOBs) and `image_links`; version 1 migrates without losing works/messages.
The browser uses IndexedDB version 2 with equivalent binary records. A terminal `job.updated.context` carries the
opaque Outer `state`, original `request`, task `input`, base version, questions and reference IDs. Image bytes are
stored locally before the context, status and cursor transaction commits; only then may the client ACK. Ordinary
job responses and the chat UI never expose the replay envelope. Messages and retries load it automatically from
the local database. The backend checks work/latest-job binding and validates text-only complete tool groups.
Missing context is an explicit conflict, never a silent empty conversation.

Active jobs keep a checkpoint in `input_data`: current files, plan position, completed outputs and bounded recent
exchanges. Completed tools update it before the next model request. Terminal status blocks late publication
immediately, but its event and queue-slot release wait for the runtime finalizer and its last checkpoint write.
A crash recovers the last committed checkpoint and emits one terminal delivery. ACK/TTL removes that private
input; retry or a same-base follow-up restores the client's copy into a new job. Successful generation/answers
clear the unfinished checkpoint. Render evidence is always recreated and validated. Credentials and temporary
image paths never enter the portable checkpoint. Old failures may recover successful workspace edits from their
own private audit while it remains available, without executing recorded tools.

`POST /assets` now only validates/normalizes an uploaded image and returns `{id, data}` (Base64 PNG) to save locally.
It writes no asset row, disk asset library or ZOS object. Creation/messages/retries send needed local bytes in
`assets`; the backend decodes them only into that job's private `references` directory and removes it on completion,
cancellation or startup recovery. Image normalization and staging run in worker threads for creation, messages
and retries. Creation inserts the work/task, registers credentials and schedules generation on the event loop
without yielding, so an existing FIFO worker cannot claim it with default settings. Messages/retries recheck the
work and context in the insertion transaction, then register credentials and schedule tasks without yielding.
Cancelled preparation waits for its image writer before removing scratch and inserts no new work or task.
Missing required images reject enqueue rather than silently dropping context.
The original references plus recent task/Outer references are selected deterministically, at most eight images.
Local images remain linked to their works; deleting one work removes only images no other work references.
Unlinked local images older than 24 hours are reclaimed on the next image save.

For upgrades, `/works/{id}/context` exports an undelivered envelope or the old conversation. The client also downloads
all old work images through device-scoped `GET /assets/{id}` and saves them before ACK or its next submission.
An initial legacy generation cancelled before execution may have no conversation row: its retained original
request, untouched legacy input and absence of recorded execution allow an empty-window migration. This exception
does not reset later requests, executed jobs or missing/expired deliveries under the current protocol.
Legacy `remotion_conversations`, `remotion_assets` and `remotion_work_assets` are read only; new databases do not
create them. Once the client returns its context or acknowledges the migrated delivery, old private associations
are removed; the existing orphan-image sweep handles the old cloud records. Deploy client and server together.
If both the local copy and the server's undelivered/legacy copy are gone, the work cannot resume.

Outer strings, tool arguments/IDs and message order round-trip unchanged. Local PNG bytes and reference order are
stable; task-local prompts and tools retain the existing prefix-cache strategy. This does not send the full chat:
Outer still uses eight bounded groups, and checkpoint recovery rebuilds the Executor handoff and evidence.
Provider cache reuse across retries is therefore not guaranteed; storage location itself does not create an AI cache.

Sealed version files and Sprite preview bundles are objects under `imv/remotion/`
(`object_store.py`): public-read in ZOS once `ZOS_BUCKET` is set, otherwise files under `IMV_DATA_DIR/objects`.
Every sealed file of a version is public-read under `imv/remotion/versions/<version_id>/`, including the internal
`candidate.json`, `spec.json` and `tool-validation.json` that the artifact route never serves; anyone who knows a
version ID can read them, and `GET /api/sprites` lists each published Sprite's source version ID. Old reference images already uploaded by previous releases retain their existing object ACLs; new chat images never enter ZOS.
The backend reads them through a verified cache in `IMV_DATA_DIR/cache` (SHA-256 against the MySQL record), one file
at a time (deciding whether a parameter patch is instant reads only `interactive.js`). Object uploads, downloads and
deletes run in worker threads and never under the write lock: a version is uploaded under its new ID before its record
commits and removed again if the commit fails; deletion and the upload sweep remove records and objects in separate
steps. ZOS objects are only removed when `ZOS_DELETE_OBJECTS` is true; by default a ZOS prefix delete sends nothing,
since the store bills deletions (Aliyun OSS), so records and local caches go and the objects are left unreferenced. A ZOS failure other than a missing object is an `ObjectStoreError` (an `OSError`): uploads, reference images,
downloads, diagnostics and work deletion answer a retryable 503 instead of a 500 or a misleading 422. Prefix deletes
list the objects and remove each page with one batch request that carries `Content-MD5` (`zos.storage_client` swaps
in the header botocore 1.36+ replaced with a CRC32 checksum; Aliyun OSS and similar S3-compatible stores reject a
batch delete without it). Job
scratch is removed when the job ends and the private `audit/<work_id>/<job_id>.jsonl` log outlives it (deleting the
work removes its whole audit folder, including logs of jobs already pruned). An hourly sweep (started with the runtime on the first Remotion request, which runs it immediately) applies
three retention periods: undelivered events (`IMV_UNDELIVERED_EVENT_DAYS`, 7), audit logs
(`IMV_AUDIT_RETENTION_DAYS`, 14) and the works of devices inactive for `IMV_DEVICE_RETENTION_DAYS` (90). The same
sweep retries every deletion whose cleanup failed (an expired device's work, or a user DELETE answered 503 and never
repeated), drops finished overlay render tasks with nothing left to deliver after 30 days
(`overlay_service.FINISHED_RETENTION`) and removes read-cache files unused for 30 days (`store.CACHE_IDLE`; every hit
refreshes a file's time). Each step and each work is isolated, so one storage failure only postpones itself to the
next hour.
Published Sprites survive all of these.

Existing records may contain metadata written by the free-form agent: `spec.sprite.effect` keeps the sealed
component manifest, jobs may carry a structured `reply`, and published Sprite parameters may carry `group`.
These known fields are preserved when reading versions, acknowledging jobs, or renaming assets; other unknown
contract fields still fail validation. Reading such records does not enable a different generation pipeline.
When running a separate checkout against the same local database without ZOS, copy its missing `objects/` files
as well: database rows alone do not contain the sealed exports, previews, or reference images. Keep existing
objects in the target checkout, since a preview may have been rebuilt there.

## Shared source library

`remotion_effect_sources` contains immutable accepted complete components, shared by all users. Successful Agent
version publication and source insertion share one database transaction; failed/cancelled candidates and manual
parameter revisions do not enter the library. A SHA-256 of both files deduplicates identical content. The row stores
only the source pair, generated description, kind and creation time, without chat, image or work associations.
Deleting a private work leaves this library intact. `remotion_sprites` remains exclusively the published asset
catalog; creating a source record does not publish an asset.

`library.search` segments Chinese descriptions with jieba and returns recent matching summaries, default 10 and
at most 50, within 32 KB encoded JSON. `has_more` indicates omissions. `library.read` reads the exact two files in
bounded pages, using Unicode offsets and `next_offset` like `workspace.read`. Both run in worker threads; there is
no local fallback. Storage errors use `SOURCE_STORE_FAILED`. Reuse copies source into the workspace and still
requires the full current acceptance process. Preset table searches and usage ranking are retired; inline legacy
Preset types remain solely to read and adapt sealed historical versions.

### Existing database rollout

With the backend stopped and a normal database backup available, backfill accepted Agent versions (including
old generation formats adapted to complete components) from the repository root:

```sh
uv run --project server python -m server.remotion_templates.storage_migration --backfill
```

This is idempotent and leaves original versions and published assets intact. It refuses an active queue lease or
active jobs. After clients have migrated or normal retention has removed old private rows, the separate action:

```sh
uv run --project server python -m server.remotion_templates.storage_migration --retire
```

first backfills again, then drops only `remotion_presets`, `remotion_preset_uses`, `remotion_conversations`,
`remotion_assets` and `remotion_work_assets`. It refuses to drop any of them while old conversations/images/links
remain. It never deletes ZOS objects; existing objects still follow `ZOS_DELETE_OBJECTS` (false by default).
Neither action is run automatically during startup. Remaining inactive-device works follow the 90-day retention.

## Looking at the result

`effect.save` sends the candidate's middle frame after all checks pass; `preview.render` returns requested frames
or host-selected keyframes and measured motion. Images are bounded to 720 pixels on the long side and shown on
neutral gray, which is not effect content. Each observation enters Executor's append-only window once. Edits start
with the accepted base's motion and middle frame. The host verifies delivery of the latest save's evidence before
publication, while Executor compares the result with the user's requested appearance and motion. Passing code and
runtime checks alone does not establish a visual match.

## Preview

Version previews accept `?overlay=true` to remove the page's checkerboard while reusing the sealed player bundle.
The client plays URL or local-file backgrounds in a separate bottom layer; these videos are not sent to the player or Agent.

The preview uses the saved Sprite's exact code, schema and defaults on a 1080×1920 canvas at 30 FPS.
New works use the requested `composition.duration_in_frames`; edits retain the accepted preview duration.
The manifest's layout places a new component. Converted complete sources already own their canvas coordinates,
and their retained content box is used for preview cropping and asset transforms.

### Font library

Effects can use any font of the shared font library, a MySQL registry (`remotion_fonts`, `font_store.py`) whose files
are objects in ZOS (or the local object folder while `ZOS_BUCKET` is empty). It holds three kinds of font and is never
empty: the system default `Noto Sans CJK SC` (registered when the runtime starts, no file), the preinstalled catalog
and the fonts users upload. A row is one font file; a font card is a family with up to four styles (regular, bold,
italic, bold italic, any of them missing), one file each, all rendered under the card's family, so CSS
`font-weight: 700` and `font-style: italic` use the real bold and italic files. A card's first file is keyed by the
family itself and each later file by `family<TAB>style` (the unique column still reserves the card's name). Rows are
never deleted and their family never changes, so a template that names a family keeps rendering; only how a file is
shown (label, preview strip, style) may be corrected. `GET /api/templates/fonts` lists cards with their `faces`; every
face stored by the library has a `file_url` (`GET /api/templates/fonts/{id}`), and the system default's is the installed
regular file, or null when the host does not have it, so the font library's specimen view can load each available
style's own file.

- **Preinstalled fonts**: the 16 free OFL fonts ship inside the backend package as `bundled_fonts/<file>.xz`
  (xz-compressed, about 60 MB). `font_catalog.json` pins each font's uncompressed size and SHA-256 and records where
  the file came from (`url`, provenance only). After the runtime starts, `FontStore.sync` (`fonts.py`) unpacks the
  ones the registry lacks, checks them against the pin, copies them into the object store and the registry, and
  re-syncs hourly. Nothing is downloaded, so a host that cannot reach GitHub gets the same library. A file that is
  missing or does not match its pin is skipped with a warning (`Font <id> was not installed`) and retried at the next
  sync. `IMV_INSTALL_BUNDLED_FONTS=false` installs none. To add a font, put its `.xz` in `bundled_fonts/` and add a
  catalog entry, and add its license text to `bundled_fonts/LICENSES.txt` (OFL requires it to travel with the font files; `tests/test_remotion_fonts.py` checks that the files, the catalog and the licenses agree); an existing row is never changed.
  IMS font names: `Source Han Sans CN` and `Source Han Serif CN` are the genuine Adobe fonts (OFL), registered under
  the exact `Font` value IMS uses, so a text effect and an IMS title can pick the same family. The other IMS fonts
  (Alibaba PuHuiTi, FZFangSong-Z02S, FZHei-B01S, FZKai-Z03S, FZShuSong-Z01S, SimSun, KaiTi, Microsoft YaHei,
  HappyZcool-2016) are not bundled: they are proprietary or their redistribution terms are not confirmed. Anyone
  holding a licence can upload them (the family name inside the file must match).
- **Uploads**: `POST /api/templates/fonts` (multipart `file`, optional `label` and `preview`, `X-IMV-Device`) takes a
  `.ttf`/`.otf` up to `IMV_FONT_UPLOAD_MAX_BYTES` (a larger file is a 413 that states the limit; an object store or
  database failure is a 503 logged as `Font upload failed` with its cause). The backend only reads the font's names from the `name` table with
  bounds-checked Python and never decodes the font; the sandboxed Chrome and the user's own browser do. The family is
  the font's English (default-language) name; the display name is its own Chinese name when it has one, otherwise the
  same family, and never the file name. Duplicates are found by content and uploading is idempotent: a file whose
  SHA-256 is already registered (an upload or a preinstalled font, whoever added it) is not stored again and the
  answer is 200 with that font's card instead of 201, so a retry after a client timeout or another user's copy ends
  where the first upload did (`FontExists` carries the registered font). A file equal to a preinstalled font that
  sync has not installed yet has no card to return and is refused with 422 naming that font. The file's style (name ID 17, else 2) places it: Italic or Oblique makes it an italic style, and the rest
  names the weight. Regular (or no weight) and Bold files, upright or italic, join their family's uploaded card when
  that style is still empty, in any upload order (`Smiley Sans` Oblique is that card's italic). Any other weight is a
  card of its own named after it (`Montserrat Thin`, whose Thin Italic file is that card's italic). A variable font
  ignores its weight words, which only name its default instance. Another version of a filled style, or a name that a
  preinstalled, installed or reserved font carries, goes to the legacy family (name ID 1), that name plus version
  (`Zed Sans v2.000`), or that name numbered from 2 (`Zed Sans (2)`), whichever is free or names an uploaded card with
  that style empty; preinstalled and system cards are never joined. A preinstalled font whose family an earlier
  upload took is skipped by sync with a warning. Uploads registered before the display name and style came from the
  font (labelled with their file name, all regular) get both at the next `FontStore.sync`; a strip that shows the file
  name is dropped (with its object) and the name is shown as text, and the family never changes.
  The preview strip is drawn by the uploader's browser with that display name (`client/src/features/fonts/names.ts`
  applies the same rule and sends it as `label`); a strip drawn with any other text is dropped, and only its alpha is
  kept. Fonts cannot be deleted. The library is shared, like the Sprite library.
- **Rendering**: the sandbox has no network, so the backend caches each font from the object store after checking its
  registry hash (`<data dir>/fonts/files`) and the sandbox mounts that folder read-only at `/imv-fonts` with a generated
  `fonts.conf` (`FONTCONFIG_FILE`). Chrome in every worker (validation, preview build, overlay render, video
  composition) resolves a family by its CSS name. The config holds one scan rule per font file (preinstalled and
  uploaded) that lists the file under its card's family only, so files that carry the same name inside them stay
  apart, including a preinstalled variable font's legacy name such as `Noto Sans SC Thin`, and fontconfig picks among
  a card's files by their own weight and slant (each sandbox scans the folder afresh, its fontconfig cache being in its
  own `/tmp`). The config also names the Chinese families each generic family prefers (`sans-serif`, `serif`,
  `monospace`, `system-ui`, `cursive`, `fantasy`), so a character no chosen family covers falls back to simplified Chinese glyphs. Without that rule
  Chrome, running with `LANG=C.UTF-8` under a page whose document language is English, asks fontconfig for a Han face
  without a Chinese language and on a host with `fonts-noto-cjk` gets the TTC's Japanese face (`Noto Sans CJK JP`):
  there a `Montserrat` effect, a bare `sans-serif` or `serif`, or a family the host lacks draws Chinese text with
  Japanese glyph variants. The preferred families are `Noto Sans CJK SC`, `Noto Sans SC` and `Source Han Sans CN` for
  sans-serif, system-ui, cursive and fantasy (`Noto Serif CJK SC`, `Noto Serif SC` and `Source Han Serif CN` for serif).
  Monospace prefers `Noto Sans Mono CJK SC`, then the sans-serif SC families when that face is unavailable. These
  alternatives cover hosts using the bundled library without the Noto CJK system package. Weak aliases preserve the
  generic Latin faces in Chromium's family-only fallback list; Han charset queries additionally use a strong preference
  over language scoring. Unconditional strong aliases would also replace Latin monospace glyphs. It changes only fallback: a
  Latin family keeps its own glyphs and a chosen Chinese family still resolves to itself. The browser preview
  registers each file as a `FontFace` with its weight and style; player bundles built
  before cards had styles skip italic files (their list entries carry no plain `weight`). macOS development without
  the sandbox does not load them.
- **Managed Chinese fonts**: `managed_fonts.py` selects `Noto Sans CJK SC` by its internal family and requested
  weight from `IMV_FONT_REGULAR` / `IMV_FONT_BOLD`, then supplies a standalone face to both preview APIs and workers.
  Registering a whole TTC under an SC CSS name does not select its SC member; the first member can be Japanese.
  Missing, damaged or mismatched configured fonts fall back to the already shipped, hash-pinned `Noto Sans SC`
  variable font, without downloads or a registry dependency (also when catalog installation is disabled).
  Layout/capacity checks and both render workers inspect Chrome's actual font for `关复` at weights 400 and 700,
  after the diagnostic probe has painted so CDP cannot mistake an empty pre-layout font list for a rejected face.
  The identity check also accepts CoreText's exact `_Bold` suffix at weight 700; other font names still fail.
  A mismatch replaces the worker's font with the bundled SC face once, before bundling/encoding, and continues;
  further diagnostic failures are logged rather than rejecting composition or retrying indefinitely. The validation
  host that measures text (`tool-validation-host.tsx`) loads those same faces before mounting and exposing its bridge.
  Fit/capacity diagnostics run once before the first host navigation, so replacement cannot race the page loader;
  later Sprite pages reload the selected files. The worker serves them at
  `/font-400.otf`, `/font-700.otf` and `/font-fallback.otf`, so fit and capacity are measured in the SC face the render
  paints with; the worker's page also declares `lang="zh-CN"`, since the page language decides which Han face Chrome's
  own fallback picks. A host that cannot load them still mounts and measures with the page's fallback rather than
  failing the check; missing or unreadable font files return 404 without terminating the worker. Browser loaders
  try the primary file, then the bundled SC file, with a 10-second limit per attempt; only then use local Chinese
  fonts. They set `lang=zh-CN`; a late page-load fallback is also recorded in the worker report. Explicit library font choices
  retain their existing behavior. Shared preview responses hash the emitted font for ETags, invalidating cached TTCs.
  Version evidence records the source hash, selected face hash and fallback choice per weight, plus the catalog and
  bundled-resource hashes. Version previews resolve that recorded choice and validate/serve one immutable byte snapshot;
  legacy versions with only source hashes remain readable. Content-keyed caches cannot hide updated fallback resources.
  Missing configured fonts still expose the system catalog URL, and `/managed-fonts/fallback` serves bundled SC even
  when catalog installation is disabled. Local fallback after both web-font loads fail is advisory and is recorded as
  such; its platform-selected glyphs have no managed-file fingerprint.
  Existing encoded videos need to be rendered again; immutable Sprite source and saved text are not rewritten.
- **Agent**: the Executor rules end with the library as an enum read from the database, one entry per card with the
  styles it has (bold and italic text use the card's bold and italic files). A text effect must expose
  `fontFamily` (an enum of library families, defaulting to the font chosen from the reference image or description);
  `effect.save` checks the enum against the library. The stored Sprite keeps a plain string (`maxLength` 100), since
  the library grows, and a choice is checked against the live library: `placement.resolve` when a template saves or an
  overlay is accepted, `patch_parameters` for a manual revision. Besides the user's reference images the Agent only sees
  the review frames of the Sprites it saves (see Looking at the result), not a render with every font. Older text effects without `fontFamily` keep working and show no font picker.
- **Editor**: the choice is a normal parameter override, so it is stored in the template track's
  `editor.remotion.parameters`. The client's `FontPicker` (`features/fonts/`) is used for every `fontFamily` parameter.
- **Preview**: the player page lists the fonts that have a file (`#imv-preview-fonts`) and registers each as a lazy
  `FontFace` served by `GET /api/templates/fonts/{id}`, so only fonts an effect really uses are fetched.
- **Safety**: an overlay render or text preflight whose code or parameters name a library font this host has not
  cached fetches it first and otherwise fails with `font_unavailable` instead of silently drawing the default font.

Chrome startup has a separate 90-second deadline: the locked Remotion 4.0.534
renderer hardcodes 25 seconds, so `remotion/patches/` carries a Bun dependency patch
for both CommonJS and ESM builds. Run `bun install --frozen-lockfile` in the renderer
directory to apply it after checkout; when upgrading Remotion, reassess the patch.
The outer render deadline (1800 seconds for overlays by default) still covers browser startup
and rendering; this change does not alter per-frame render timeouts.

The overlay worker captures ordered PNG frames with Remotion 4.0.534 and pipes them to FFmpeg.
Install its matching Headless Shell outside the sandbox with `ensureBrowser()` and point
`IMV_BROWSER_EXECUTABLE` at the returned absolute binary path; an existing system Chrome path is not
automatically replaced. The actual render records `parallel_encoding` and `shared_memory_capture` per
chunk. Rendering defaults live in `settings.py`; `.env.example` lists the deployment resource reserves.

The isolation is Linux-only: `POST /works`, a parameter patch on a pre-composition
(PR74) version or on a composed version whose player bundle predates injected defaults
(no `/* imv-preview-protocol N */` first line) sent to `POST /works/{id}/messages`, the retry of such a parameter job and
`POST /api/sprites/publish` return 503 naming the unsupported platform or the missing
`bwrap`, `prlimit`, `taskset` or `node` before anything is queued, so on macOS the service starts but
cannot generate templates. A parameter patch on a composed (PR76) version whose bundle
reads injected defaults never needs the sandbox (`publication.revisable`; an older bundle
would keep showing its compiled defaults, so that patch is queued, rendered and its bundle
rebuilt, after which later patches are instant): `Runtime` records the job as running outside the FIFO queue and
`PresentationBuilder.revise` checks the patch against the parameter schema, reuses the
base's `Template.tsx`, player bundle and runtime evidence (`tool-validation.json` names the
base in `inherited_from`), regenerates `Export.tsx` with the host-side `export.mjs` (parse
and format only) and seals a `user_parameters` version at once; the version preview page
injects that version's own defaults, and publishing later renders the boundary samples. Questions,
clarification replies, free-text edits and other retries are not refused up front,
because the model may answer without a validator; if it does need one, the tool call
returns `VALIDATION_UNAVAILABLE`.
For local development on macOS only, `IMV_ALLOW_UNSANDBOXED_WORKER=true` runs the
generation workers (`tool-validation-worker.mjs`, `presentation-worker.mjs` and
`worker.mjs`) as plain Node instead, and only `node` is required: generated code then
runs with no isolation and a warning is logged at startup. The switch is off by
default and ignored on every other system, so Linux and deployed servers always use
the sandbox. `overlay-worker.mjs` is not on that list: overlay rendering, including
the recovery of pending overlay tasks after a restart, always needs the Linux
sandbox and returns 503 at acceptance.
Offline tests cover tool registration, deferred-tool behaviour, immutable
storage and source consistency without a model or semantic index.

## Creating a Sprite

A Sprite is composited over the user's own video, so `effect.save` must leave that video visible. After code
validation it mounts the workspace Sprite once in the isolated browser and, on the first, last and three
in-between frames, measures how much of the canvas is nearly opaque (alpha of 242/255 or more, from a screenshot
taken without a page background). When at least 80% of the sampled frames (4 of 5) are opaque on 98% or more of
the canvas the Sprite is refused with `CODE_VALIDATION_FAILED`, the reason names the frames and what to do, and
nothing is saved. One clear frame is not enough, because a cover that fades in or starts late is clear on the
first frame and hides the video afterwards; a transition that covers the screen only for a moment is not
affected. Sampling stops once the verdict is settled. The page is opened at the canvas size (1080x1920), as the real overlay render does, so
`100vw`/`100vh`, `window.innerWidth`/`innerHeight` and media queries see the canvas. The mount is cached under
the key the host's final check reads, so completing the task does not mount the Sprite a second time. A component that throws on a sampled frame, or while its
module loads, fails the `transparency` (with the frame) or `default_render` check with its own error, so
the model gets `CODE_VALIDATION_FAILED` and the cause rather than `VALIDATION_UNAVAILABLE`. Only
generation asks for the measurement; a user's manual parameter edits and already published versions are
never blocked by it.

A text effect (`kind=text`) must also show its longest allowed text in full. In the same mount `effect.save`
fills the `text` parameter with `测` up to its declared `maxLength` and, on the same five sampled frames, measures
the text boxes of the layer: text cut off by an ancestor whose overflow is not visible (`hidden`, `clip`, `auto` or `scroll`: the
video never scrolls) or with `contain: paint`, text outside the 1080x1920 canvas, text lines shorter than 20px (the smallest `fontSize` is 24) and text of which only part is rendered (a
slice of it, or some of it hidden) are problems; text in a node without a box (`display: none`), with
`visibility: hidden` or faded out to opacity 0 is not shown. Each line is measured as its line box (at least as tall
as its font size), not as the font's whole ascent and descent, so a line in a mask exactly one line tall is not
clipped (with Noto Sans CJK the ascent and descent span 1.448em and stick out of a `lineHeight` 1 or 1.2 line).
The text is judged on the frames that show it at its full size (by the area of its lines, within 2% of the
largest): entrance and exit animations show it smaller, scaled down or typed in, and must not hide a layout that
clips it while it holds. The `text_fit` check fails when every one of those frames has a problem, so a reveal mask
or slide-in that moves the full-size text out of view for a few frames is fine, while a fixed-size box that clips
long text whenever it is shown at full size is not; it also fails when the filler text is never visibly rendered. A failure is refused with `CODE_VALIDATION_FAILED` (`text_fit: ...` with the clipped box or
size and the fix: wrap the text inside a bounded width of about 90 % of the canvas, no fixed-height `overflow: hidden` box, and use `fontSize` as given instead of deriving a size from the character count; `text.maxLength` must remain exactly 100, so text that still cannot fit requires layout and wrapping fixes, never a lower limit). The check fills the text to `maxLength` at the smallest size the host shrinks to (the declared `fontSize` minimum, at least 24), and then measures the default text at the default `fontSize`, which a user sees first and which must fit without the host's help. It is a geometric measurement, not a visual review; like the transparency
measurement it only applies to generation, and already published versions are not re-checked.

New requests may specify `line_count: 1..4` for an exact physical line count; omitted/null means automatic.
With `bilingual: true` only 2 or 4 are accepted. The initial workspace, recovery, assembly and save gate all retain
that choice; edits follow their accepted base and new instruction. Legacy `two_tier: true` remains supported and
cannot be combined with an explicit `line_count`.

Text configuration comes from the manifest: 1 to 4 non-bilingual lines, one bilingual pair, or two bilingual pairs.
`text` and `textEn` retain the two languages, with per-line fonts and size ratios, `lineGap`, `translationGap` (four-line bilingual only) and
`lineStartFrames`. Every requested content group must exist. Lines may animate independently but cannot shift when
another line starts; each line must render fully on the bus freeze frame. The shared `effect_contract` probes also
check injected content, keywords, font scaling and parameter wiring (see Free-form effects).

Contract diagnostics retain source ranges and checked excerpts. `exec` and `spawn` are refused as bare identifiers;
ordinary member names such as `RegExp.prototype.exec` are allowed.

## Loop rounds

`IMV_ENFORCE_NO_PROGRESS` defaults to true and `IMV_MAX_NO_PROGRESS_TURNS` to 6.
New tool observations, new handoffs and advancing completed steps reset the
counter. Repeated handoffs at the same step count as stalls, including valid
`delegate`/`blocked` and `continue`/`blocked` loops. Changing summaries, reasons,
plan revision numbers or batch counters does not count as progress.
The threshold counts model rounds, not individual tool calls. A round counts
at most once, and any new evidence in that round resets the counter even if
later calls repeat earlier results.
Only a successful generation-starting tool sets `generation_started`. A failed
first attempt may still be followed by an explanatory answer; failure after a
successful generation attempt does not remove the completion requirement.

Workspace sources are included in the initial handoff within its 64 KB budget; larger files use bounded reads.
Host state reports remaining calls and whether the current file hash has passed checks and been saved. The host
records outputs from successful saves. A step with `effect` needs a save in that step; a `workspace` step needs a
passing check of its current files. References are `steps.<id>.outputs.effect` (workspace summary) or
`steps.<id>.outputs.sprite` (saved candidate). Plans can reference only outputs the earlier step can produce.
`update_plan` replaces unfinished steps while completed steps remain; resent completed IDs are ignored and listed
in `ignored_step_ids`. A batch with new evidence continues automatically; a stalled batch wakes Plan.

All publication routes, including Plan completion and automatic budget completion, require unchanged files and
delivery of the latest save's acceptance image. The host cannot publish an older candidate after unsaved edits.
Only a completed handoff counts as progress. Call parsing repairs surplus closing braces after one complete JSON
object, records that repair privately, and rejects other malformed JSON with located feedback. Schema errors
include a JSON Pointer. Code checks include their source range and excerpt so fixes can target the relevant line.

Text replies remain a fallback. Executor and Plan accept a single JSON object with ordinary prose or a
markdown fence around it, and curly quotes used as JSON delimiters are straightened. They reject arrays,
quoted JSON strings, multiple objects and objects nested inside malformed JSON. Unknown task Sprite IDs in
a Plan result produce feedback without changing the active layer or Plan. When the task has saved no
Sprite at all, publication is refused with that fact and control returns to the Plan.

Every Outer → Plan → Executor turn appends one public round record through the
`job.round` delta event on the same work stream as the phase timeline. A round
carries the layer, the turn and the tools the host handled in that turn — the
canonical dotted tool ID, whether it passed, and on failure a whitelisted error
code plus a fixed host-authored message. So the chat can show what the model actually
sent, each model call carries the raw `arguments` (4000 characters) and, on failure, the
tool's real error `detail` (2000). This is published on purpose: `arguments` can hold plan
step goals (`tools.plan_execute`) and candidate source (`workspace.write`, `workspace.edit`), and `detail` is the tool's own error text, which can name server paths or
compiler output. A turn without calls carries the model's reply (`message`) or the reason
its request failed (`error_detail`, the already sanitized `ModelFailure` text); narration
that accompanies calls is not published. Everything is cut with `…`, so a cut `arguments`
is no longer valid JSON. Tool results, host steer text and the full payloads stay in the
private audit. The host's automatic lookup before delegation appears as `sprite.search`
before `tools.plan_execute`, with `source=host` and `result=candidates`, `miss` or `unavailable`;
an explicit Outer search appears once, with its effective query and host summary in the same call.
Both forms show candidate IDs, names and scores; descriptions stay in the private tool receipt
and model snapshot. A terminal job accepts no further rounds. Unknown tool
names become `unknown` with the name the model asked for in `requested_tool`; model
protocol failures are explicitly marked. Each `job.round` event carries one
round, `job.updated` omits that history, and the client keeps the rounds it has stored locally.

## Sprite assets

`POST /api/sprites/publish` copies an accepted version into a published
`imv.sprite.v1.PublishedSprite` (a row of the shared MySQL table `remotion_sprites`, `sprite_store.py`, plus the
object `imv/remotion/sprites/<id>/interactive.js`), so deleting or editing the source work never changes a
published Sprite. A save may instead name an existing asset in `target_sprite_id` (issue #246): that row is replaced
in place, keeping its `sprite_id` so every template placing it uses the new version. The optional `name` field
sets the catalog name in the same save (trimmed, at most 100 characters; longer values return 422 before writing).
An omitted or blank name uses the AI-generated name for a new asset and preserves the current catalog name for
an overwrite or repeated save. Overwrites read that name under the row lock so a rename committed during
boundary sampling is preserved. An explicit name also renames an already-saved version without another asset or sampling. The new
content must keep the target's kind, canvas (width, height, fps) and text/keyword fields, otherwise the answer is a
422 asking for a new asset; an unknown target is a 404. When the same version and field choice was already saved as
another asset the unique key makes it a 409, and repeating an overwrite of the version the target already holds only
refreshes the preview bundle without rendering boundary samples again. Overwrites also preserve every previously
editable parameter: removing/unbinding it, changing its type (except integer to number), narrowing its bounds,
enum, string lengths or array size, or adding a restrictive pattern returns 422 before sampling or writing.
Bounds/enums may widen, new parameters may be added, and defaults/internal instance schemas may change. Panel group
labels (`x-imv-group`) may be retained, added, renamed or removed without affecting compatibility. Fonts are
compared as open strings, as in placement validation. Root-level cross-parameter constraints cannot be proven
compatible with arbitrary existing overrides and changed defaults, so those versions require a new asset.
Repeated saves, overwrites, preview repairs and deletion share the asset's bundle lock. A repeated save re-reads
the publication under that lock before writing its bundle/hash or name; if another version replaced it during
the rebuild, it returns 409 without touching that newer asset.
Only the device that owns the source work may publish it (another device's version is a 404). The table is created on first use like the template table and sits in the same database as the
templates that reference its IDs, which is what lets a template save check its `remotion` tracks (422 when a
`sprite_id` is not published or the clips' Sprites do not share one width, height and fps, which an overlay render requires). The preview bundle is an object; when it is missing or no longer matches the recorded
hash (for example Sprites published while bundles were local files), the preview route rebuilds it from the
published source in the isolated worker, stores it and records the new hash, and answers 404 only if that fails.
Previews of the same asset take turns, so a library full of lost bundles rebuilds each once; after a failed rebuild
previews answer 404 for `sprites.REBUILD_COOLDOWN` (5 minutes) instead of starting a worker per request, and an
unreachable object store is a 503 that starts no rebuild. Deletion waits for a rebuild in progress, so the bundle is
never written back after it. Overlay renders only need the stored TSX.
`DELETE /api/sprites/{id}` removes a publication (anyone may delete from the shared library): its row, bundle object
and cache. While a cloud template's `remotion` track still references it the answer is 409 naming those templates
(raw configurations are scanned, so invalid templates count too); an unknown ID is a 404. The bundle objects are
removed before the row (on ZOS only with `ZOS_DELETE_OBJECTS`; by default they stay and only the row and cache go):
when the object store fails the answer is a retryable 503 and the asset stays listed, so a retry finishes it; the store's own error (code, number of failed keys and the store's request ID, Aliyun OSS's
`x-oss-request-id`) is logged as `Sprite files not deleted`. The source work and its versions are untouched, so the version can be saved to the library again.
`POST /api/sprites/{id}/rename` (`imv.sprite.v1.RenameSpriteRequest`, anyone may rename) changes the catalog name:
trimmed, 1 to 100 characters, not required to be unique (422 otherwise), an unknown ID is a 404. A placed asset can
be renamed since templates store IDs only. The name lives in the stored JSON; `sprite_store.update_data` locks the
row and merges changed fields, so a rename and a preview-hash refresh never overwrite each other. Republishing the same
version returns the renamed asset. The optional `text_category` accepts `TITLE` or `SUBTITLE` for text assets only
(422 for other kinds or invalid enum values); omitting it preserves the stored choice for older clients.
Name and category are saved atomically in the existing JSON record without changing the database schema, rendering or
template bindings. Overwrites preserve the latest manual category, including edits made during sampling.
The catalog presents five peer categories: title text effects, subtitle text effects, filters, transitions and
video effects. For text assets with no manual category, the client matches `字幕` first, then `标题`, and defaults
to subtitle effects if neither appears. Legacy unspecified kinds remain in video effects.

Published Sprite reuse search uses a server-side Chroma HTTP collection. Install the `sprite-embedding` extra and
download BAAI/bge-m3 onto the backend host, then set `IMV_SPRITE_EMBEDDING_MODEL_PATH` to that local directory.
Once the Agent model and local embedding path are configured, a background task reconciles
new, overwritten, renamed and deleted assets once when the lazy runtime starts and after in-process catalog changes.
It does not scan while idle. A failed pass is logged and retried once after 60 seconds or the
next catalog change; after a second failure it waits for another change or an explicit rebuild.
Changes made directly in MySQL while running require a manual rebuild. The repository-root
`status`, `clear` and `rebuild` commands are documented in the [server README](../../../README.md).
`status` compares IDs, index revisions and embedding model across MySQL and Chroma; matching counts
alone do not prove sync.
Reconciliation reads source JSON and vector metadata in bounded pages. A shared MySQL advisory lock serializes
background and CLI index writers; a busy writer returns a retryable incomplete result. Each upsert rechecks
the current publication after description/embedding work, and each deletion rechecks MySQL instead of trusting
an earlier inventory. Full defaults participate in the revision and description input.
It asks the configured Agent chat API to describe the published TSX and parameters in Chinese, embeds that description
together with the asset name and kind using local bge-m3, and stores the 1024-dimensional vector under `sprite_id`.
The index is rebuilt from MySQL in a new Chroma collection; an unavailable Chroma or local model does not block publication. For a new effect,
Outer searches on the initial request and decides whether later requests need retrieval. The host never forces a lookup
on delegation or reuse; explicit searches use the query chosen by Outer for the current request. Requests with reference
images skip search. Chroma recalls up to ten assets by cosine distance; their indexed revisions and code hashes
must match MySQL. Similarity is `1 - cosine_distance`. Only current assets with similarity at least
`IMV_SPRITE_MIN_SIMILARITY_SCORE` (default 0.7) and no more than `IMV_SPRITE_SIMILARITY_SCORE_GAP`
(default 0.1) below the best current match reach Outer. Similarity does not itself authorize reuse.
Outer infers the retrieval kind from the user's effect request and passes `sprite_search.kind`. Explicit text-effect requests and subtitles use `SPRITE_KIND_TEXT`; unknown kinds leave retrieval unfiltered. The request's default `sprite_kind` is not evidence of user intent.
Search rechecks that kind against the current MySQL publication in addition to the Chroma filter.
For questions about published assets, Outer summarizes
relevant candidates from their descriptions. For a new effect, Outer presents matching candidates with their IDs,
names and described looks, then asks which one to import or whether to generate a new effect from their descriptions.
Only Outer `ask` calls with explicit `sprite_ids` display host-numbered candidate lines, in the requested order.
IDs must be distinct retrieved candidates; ordinary questions omit this field and remain unchanged even after retrieval.
Plan cannot offer import options. The user replies
with one positive number to import, or 0 to generate instead. Reuse checks the latest answer against its displayed
option line, not current retrieval order; refusal, ambiguous text and a different ID cannot authorize import.
Only the explicit reuse route can import a searched asset. No additional confirmation or interpretation model is used.
The host restores candidate snapshots from prior tool receipts when the user replies; choosing reuse or new generation
does not trigger another search. Candidate tool receipts retain the offered source version ID across the question and answer.
Reuse refuses missing or changed source identities and asks for current options; the import helper checks the
publication's source again before copying, so an overwrite cannot silently substitute a newer version.
A request to generate a new effect instead delegates to Plan or Executor with the candidates as
references; it does not ask the same choice again. A selected import copies the
retained source version's verified artifacts into a new editable version
without entering Executor; a miss, stale index or failed import follows normal generation. Reuse needs the source version and its sealed artifacts, so deletion of that source falls back to generation.
Imports whose published kind differs from the sealed source kind also fall back to generation. Regeneration
retains the work's earlier versions and checkpoint callback but starts without an old task checkpoint.
Deploy this protocol with the matching client and stop the previous backend before starting the new one.
Concurrent old/new backend versions sharing the database are unsupported by the single-instance lease contract.
The index and description model treat published code and names as data, not instructions. Set the embedding model and
collection together when rebuilding an index after model changes.
Publishing re-verifies the sealed version files (409 when changed) and only accepts versions composed
with a kind and top-level parameter bindings (`spec.sprite.kind`/`bindings`); older versions are refused with a
422 that asks for an edit in chat. The requested kind defaults to the agent's choice on the client but may be
changed: the version must expose that kind's required parameters (`categories.REQUIRED`), otherwise the 422 lists
them in Chinese. Generation and new-publication validation require `text.maxLength` to be exactly 100;
already published assets retain their own sealed schema and need a new version to change it.
A text Sprite's required parameters include the keyword options the bus forwards from the IMS
title/subtitle keyword fields: `keywords`, `keywordBold`/`Italic`/`Underline`/`Strikeout`, `keywordColor` (`""`
keeps the text colour) and `keywordSize` (0 keeps the font size, otherwise 12–300; placements refuse 1–11), with `keywords` items holding at least 12
characters (the segmentation keywords the bus forwards). Their
defaults must be off (`[]`, `false`, `""`, `0`), checked by `effect.save` and again at publish. A parameter revision
(`保存配置`) validates the complete merged defaults, so every keyword option must remain off even when an old version
supplied it untouched; a refused publication names the options to restore and asks for a new version (saved versions are immutable; a previewed historical version is read-only). An older effect can also be
repaired in chat: the workspace's refusal banner offers to ask the Agent to regenerate it, and `effect.save` tells the
Agent to keep the keyword look in the keyword Preset's own style parameters while giving the options their off defaults,
so an unused keyword option keeps the plain text style. A text Sprite fixes `text_prop` to `text` and `keywords_prop` to `keywords` (text versions now always bind it;
`""` remains only for versions without a keywords binding, which only re-saves of older publications reach); other
kinds leave both empty. Every bound top-level parameter, text and
keywords included, becomes a `VISIBLE_EDITABLE` control with its bounds, enum, colour or integer format (an
`integer` schema is marked `SPRITE_PARAMETER_FORMAT_INTEGER`, since `number_value` cannot tell them apart, and
overrides with a fraction are refused), string lengths and list size; the instances' remaining nested props stay internal. `content_box` records the union of the instances'
layout boxes clipped to the canvas, the pivot of the host transform; summaries of older publications report the
whole canvas. Re-saving looks up the existing publication before any of these rules, so a publication made before
effect categories can still be re-saved to refresh its player bundle; for a version without a kind any earlier
publication of the same kind counts, because its text field was a free dot path the client no longer sends.
A new publication first renders boundary samples (`boundary.py`, `ToolValidator.validate_samples`,
the worker's `samples` mode): the defaults, every top-level parameter at its low and at its high end (numbers at
their bounds, first and last enum values, colours black and white, text filled to `maxLength` with a CJK glyph or
cut to `minLength`, keywords full or empty, the keyword colour `""` or white) combined with the host transform at its
extremes, and the middle enum values. A text Sprite also renders `keywords:styled`: the low end (longest text, every
keyword slot filled with a hit) with every keyword style, colour and size at its high end, so a styled hit is rendered. When the combined extreme breaks the schema (parameters that constrain each other), it is replaced by the
greedy combination of the extremes that still fit and by one sample per parameter extreme, each with the same end
of the host transform. Each sample must render its first, middle and last frame without an error inside the shared
host layer; a failing sample is only logged (sample name, frame) and the publication still succeeds, because
availability comes first, and a validator that cannot start is a 503 (the route checks the sandbox first). Bound
parameters may only use constraints these extremes respect (`categories.parameter_problems`); when root-level
constraints still keep some parameter's end or enum value out of every sample (`boundary.unsampled`) that is
logged too. Template overrides are then checked against the
schema only, without the sandbox. The
samples cover the extremes, not every combination: a placement that still fails to render fails its overlay task. The same source and field choice
returns the original Sprite without sampling again. `animation_frames` and `static_frame` stay 0
because composition versions carry no such evidence, and `preview_url` serves the sealed
interactive player page rather than an MP4.

`GET /api/sprites` lists summaries (no TSX) with `Cache-Control: no-store`, so a CDN or proxy in front of the
backend never serves a catalog from before a deletion. `GET /api/sprites/stream` is an SSE stream that sends
`catalog.changed` on connect and after every committed publish, rename or delete (`sprite_store` wakes the open
streams through `sprite_events`, in-process like the work streams), and a named `ping` every 15 s while idle; the
event carries no catalog, it only tells the template editor to read `GET /api/sprites` again. A record that cannot be parsed or fails its hash check is
logged and left out, so one damaged row never hides the library; reading it by ID still reports the
failure. Where a Sprite is placed is not stored here: a placement is a `remotion` track of the cloud template
(`sprite_id`, a seconds start, an optional duration and `editor.remotion` with parameter overrides and a host
transform), saved with the template in one request; the save resolves every placement with `placement.resolve`
(the override must name an editable parameter, keep its type, stay inside its bounds, enum, lengths and list size,
and the merged configuration must still satisfy the published schema; filters and transitions only take opacity;
a publication made before boundary samples, recognisable by its missing `content_box`, lists its parameters as
read-only and only takes the host transform, because its values were never rendered away from the defaults;
a text effect's font parameters (`fontFamily` and a two-tier text's `line1FontFamily`/`line2FontFamily`) are the
exception, since a placement's font is checked against the live font library when it is saved, not against an enum
frozen at publication (the video composition validates the merged configuration the same way), so a template can
still replace the font of such an older text effect), so deleting a
template removes its placements with it and the composition bus finds them with its single template lookup.
There is no separate route for placements; the template save checks that every `sprite_id` is published. The
SQLite `style_sprite_bindings` table and the `GET/POST /api/sprites/styles/{style_id}` routes of earlier versions
are gone: bindings saved there are neither read nor migrated, and an existing table is left in place. The router
lives in `sprite_router.py` on the main app and borrows the Remotion runtime.

`POST /api/sprites/render` (`imv.sprite.v1.SpriteRenderInput`, Protobuf) renders one Sprite for the bus as one complete
video. A Sprite is a fixed style (the sealed code plus `resolved_style` and `transform`, the placement's editor) with
its content: one `text` with `keywords` for the whole effect (a title), or the bus's subtitle `cues` (text, keywords
and a frame range each; ordered, non-overlapping, at least one frame), each shown once by the same Sprite in its own
frames, transparent in between. Text effects share video composition's `retiming.py` clock: each actual interval
of N frames samples the published animation's M frames from start to end, using integer frame positions. There is
no fixed seconds cutoff that disables animation. Only one/two-frame intervals sample the published `static_frame`
(when nonzero), or its middle frame, instead of sampling two potentially transparent endpoints. This sample is not
a guarantee of readability for arbitrary source code. Explicitly duration-aware assets keep their actual-length
clock; non-text effects keep their existing behavior. Duration roles use the same explicit object paths as video
composition; literal dotted keys are ignored, and absent optional parent objects stay absent. The complete config
is still schema-validated. Sources are parsed/bundled once per execution attempt in a worker thread after acquiring
the render slot and resource capacity, never executed outside the existing sandbox, and sealed code/defaults remain unchanged. The time is
`effect_total_frames`, 0.5 to 120 seconds and the output's frame count, whatever length was previewed when the Sprite
was generated. `sprite_render.py` renders the effect in one overlay worker run that writes consecutive chunks of at
most 15 seconds as frame ranges of the same composition (instances keep their absolute timing, so animations continue
across a boundary) and joins them with `ffmpeg -c copy`, then re-probes the frame count and alpha flag; the bus never
splits a request. A multi-line text effect groups up to `line_count` consecutive cues instead, starting a new group when
a cue's `sentence` changes (when both cues give one), or when one more line would exceed the text parameter's
`maxLength` or start beyond the line start limit, so cues valid on their own never fail for being grouped. Each group is one instance from its first cue's start to its
last cue's end; its text is the cues' texts one per line, its keywords theirs in order, and `lineStartFrames` holds
each cue's actual start offset. The fixed-clock wrapper maps it to the published clock and keeps waiting lines
hidden until their actual cue starts, even when slowing down repeats a source frame; the group clears together.
One/two-frame stills show every line from frame 0, and so does a multi-line `text`, which may have at
most `line_count` lines; a cue's text cannot contain a line break. The text fit measures a group only from the frame
its last line appears (`reveal_frame`). Text effects need `text` or `cues`, other
kinds take no content, keywords need a Sprite that publishes them, and content cannot be passed as a style override;
invalid input, a canvas other than the publication's or an unknown Sprite is a 422 at acceptance
(`SpriteRenderAccepted {task_id}`), and the overlay render's environment checks, plus `ffmpeg` when an effect needs joining, are 503s. The task
stores its accepted publication and content plan together, so later overwrites/deletion and process restarts cannot
change the code, defaults, canvas or cue grouping. Source is stored once per task, not once per cue. Acceptance does
not bundle source; adaptation failures become a terminal `sprite_unavailable` task error. Older tasks without a
snapshot bind to the current publication on their first recovery by this version and persist that snapshot before
waiting for admission. The task shares the overlay renders' table, render slot, recovery and callback body below, uploads to ZOS
`imv/sprite_render/{taskId}.webm`, and is read with `GET /api/sprites/render/{taskId}` (`SpriteRenderTask`); each
query endpoint only finds its own kind of task. The overlay worker bundles each distinct Sprite module once, however
many instances use it.
`GET /api/sprites/{id}/preview?overlay=true&sync=1` serves the sealed player on a transparent page for the template editor;
a sync-mode bundle has no controls or loop and seeks on `imv-preview-sync {time, duration?}` messages (`duration` is the
placement's full length in seconds, up to 120; the Player takes it as its length, so a composed Sprite lays itself out
like in the bus render), reporting `sync: true` in its
ready message. The page injects the published defaults and content box as a JSON element (`#imv-preview-host`, with
`<`, `>`, `&` and line separators escaped); the player starts from them, merges `imv-preview-update` values over
them (objects key by key, arrays and scalars replace) and applies an optional `host: {transform}` through
`remotion/host-layer.tsx`, the wrapper the overlay render uses too. The wrapper also lifts the clipping of a composed Sprite's instance boxes (the parent of each `data-imv-instance`, which Sprites sealed before this carry as `overflow: hidden`; `player_page` has the same rule for older bundles), so a larger font, keyword size or underline is bounded by the canvas only; a component's own fixed boxes are still measured as before. Such a bundle reports `host: true` when ready.
With `fonts=host` in the page URL the player does not download the managed fonts itself. The page has an opaque origin
(sandbox), so the browser keeps no HTTP cache for it and every overlay and catalog cover would fetch both files again.
Instead it posts `imv-preview-fonts-request`, and the host page answers `imv-preview-fonts` with a Blob per weight
(`400`, `700`) that it read once from `GET /api/sprites/fonts/{weight}` (`Cache-Control: no-cache`: the browser may keep the file but revalidates it by ETag, so a font replaced by a server upgrade is not served stale).
The answer `fonts: null`, or no answer within 30 seconds (the files are large, so only a parent that never answers is given up on),
makes the player fall back to the relative `fonts/{weight}` route.
`presentation.mjs` writes the host protocol it speaks as the bundle's first line (`publication.PREVIEW_PROTOCOL`).
Version 1 (`/* imv-preview-protocol 1 */`) covers frame sync, injected defaults and placement overrides. Version 2
(`/* imv-preview-protocol 2 */`) adds the host fonts. Version 3 acknowledges a cover seek after the requested clip frame has painted. Only the cover capture path requests this acknowledgement. Only that line counts, because the generated code and its
defaults are bundled too and can contain any text (`publication.bundle_protocol`). A version 1 or 2 bundle still reads
injected defaults, so parameter revisions stay instant (`revisable`), but it is not current.
Publishing rebuilds the bundle from the sealed source in the isolated worker when the sealed one
is not current and refreshes an existing publication on re-save; a failed rebuild still saves the asset, just without overlay preview.
A refresh stages the new bundle and records its hash before replacing the copy, so a failed update keeps the
previous copy working and publishing again retries it. Identical publish requests (same version and field
choice) take turns, so a double click rebuilds once.
A saved publication whose copy does not declare the current protocol is rebuilt from its published source on its first
preview. Without the protocol line it cannot take placement transforms, so an asset saved before they existed would not
follow position edits in the template editor; a version 1 copy would download its own fonts. A failed rebuild or store
serves the old copy and the next preview retries. Concurrent previews
of one Sprite rebuild once.

## Overlay renders for the bus

`POST /api/v1/overlay-renders` (`overlay_router.py`) renders **the Remotion clips of a request**
into one transparent VP9 alpha WebM, uploads it to ZOS (`imv/overlay_render/{taskId}.webm`, public-read) and
returns/notifies the public URL. Body (camelCase): `placements` (at most 100, bottom layer first, each
`{spriteId, start, duration?, editor?}`: `start` is a finite number of seconds from 0 and `duration` a number above 0, both
strict like the top-level `duration`; `editor` is the track's editor forwarded as is and may only hold `remotion`
overrides and a host transform, resolved by `placement.py` against the published parameter contract (422 at
acceptance when outside it; without it the Sprite renders its published defaults); the bus reads them from the
template's `remotion` tracks, so a template is looked up once and this module never reads the IMS template library), optional `audioUrl`, `duration` (seconds),
`callbackUrl`. `GET /api/v1/overlay-renders/{taskId}` returns `{taskId, status, result:{videoUrl}, error}`
(`queued/rendering/uploading/succeeded/failed`); the callback body is `{taskId, status: succeed|failed,
videoUrl, errorMessage}`, retried after 5/15/45 s; each attempt has a 30 s overall deadline, and a non-2xx answer, an
error (including an address httpx cannot parse) or giving up after the fourth attempt is logged. Once delivered or
given up the row is marked `notified` (a restart re-sends only unnotified terminal tasks) and the result is never
touched. A failure publishes only a stable `error.code` and a fixed
message (also the callback's `errorMessage`); the renderer's output and other root causes go to the server log.

- **Length**: TTS `audioUrl` (full ffprobe duration) wins; otherwise `duration` (a JSON number above 0, strict like
  the composition API's `videoDuration`: booleans and numeric strings are a 422); otherwise the latest clip end.
  Longer than `IMV_OVERLAY_MAX_SECONDS` (default 300 seconds / 5 minutes) is a 422 at acceptance when the length is already known (`duration`
  or the clips' end); an `audioUrl` is only probed while rendering, so an over-long one fails the task with
  `duration_too_long`.
- **Subtitle capacity**: before ASR, video composition uses the same isolated browser measurement to find how many
  full-width sample characters fit each line at the frozen placement's requested size and position. It measures
  plain and keyword variants within the published text contract, including actual fonts, spacing, tier sizes,
  host transforms and the output's cover crop. Samples use the asset's preview timing; binary search assumes
  ordinary text layout grows with length. It measures DOM text boxes, not the pixel extent of shadows or separate
  decorations; canvas-only text cannot supply these measurements. No font size or position is changed. This is a segmentation estimate,
  not a guarantee about future text or animation frames: the final render still performs the text fit below.
  See [video composition's capacity rules](../video_composition/AGENTS.md#字幕上限) for replacement, recovery and errors.
- **Text fit**: a generated text effect cannot know how long a title the bus will send, so the host fits the text a
  placement really carries (its `text` override, up to the published `maxLength`) before rendering. For every text
  Sprite with `text` and `fontSize` parameters, inside the render slot, the isolated browser mounts the placement's
  own values using the final timing wrapper and actual interval (a clip cut by the video's end is measured only
  on its rendered frames) and measures the text
  boxes the same way `effect.save` does: cut off by an ancestor whose
  overflow is not visible or that contains its paint, outside the canvas once the placement's host transform moves,
  scales and rotates it, lines under 20px tall, or only part of the text shown, judged on the frames that show the
  text at its full size. Placements that differ only in length or transform are measured separately; the
  transform's opacity does not move text and is ignored. In render preflight, text that still has a layout box and
  `visibility: visible` counts toward completeness even when its own or an ancestor's opacity is at most 0.01,
  so making one tier transparent does not produce `text_too_long`. Only painted text contributes clipping,
  size and placement measurements; missing text, `display: none` and `visibility: hidden` are still excluded.
  Completeness walks the element's text nodes in reading order: each node continues the run where the previous one
  stopped, or holds the whole remaining text itself. A keyword's glow, outline or echo copy repeating a fragment
  inside a sentence therefore is no longer taken for a gap, and `aria-hidden` makes no difference either way. Text
  that is cut, reordered or missing characters still fails, and every painted copy still participates in size,
  clipping and position measurements. Generation uses the same completeness rule, and its `text_fit` check continues
  to require visible text. Text that already fits keeps its `fontSize`; otherwise the
  host lowers `fontSize` to the largest whole size, down to the published minimum but never below 24 (smaller lines count as unreadable), at which it is shown in full
  (binary search; the size is logged, the template and the sealed source are untouched). An English title or subtitle of a
  video composition is marked `one_line`: its effect is laid out for one line, and a wrapped translation would reach into the
  other language's text, so it is lowered to the largest size that also shows it on one line, and only a text that still
  wraps at that minimum keeps the largest size that fits it whole (single line is best effort, never a failure). A video
  composition's subtitle is marked `grow`: when it still wraps, the line nearest the other language (the first line for
  `down`, the last for `up`) is measured again on one line, and the placement is moved vertically so that line sits where
  the single line would — whatever vertical alignment the effect uses (centred text moves by about half the added height,
  top- or bottom-aligned text by its full height at the far end) — keeping the line nearest the other language in place:
  the English subtitle (`down`) keeps its first line and grows below, the Chinese one (`up`) keeps its last line and grows
  above, so the two do not run into each other (never past the canvas the video shows; when the canvas leaves no room for
  the full move it is clamped, so a subtitle at the very edge can still be close; the move is logged and the saved
  placement is untouched). Rotated subtitle placements keep their original layout instead of moving the wrong way. The
  Chinese subtitle is only marked `up` while an English subtitle is enabled; without one it keeps the original centred
  growth. A `keywordSize` above 0 is
  an absolute size, so it shrinks by the same ratio (at least 12, never larger than set), keeping the keyword's
  proportion to the text instead of crowding the smaller text. If the minimum makes a keyword or the Preset's
  own smaller text unreadable while the requested size is readable, the host first finds the lowest readable
  size by measuring the actual text, then searches for the largest size that fits. A too-small keyword at the
  minimum therefore cannot reject an intermediate size that fits. If at that readable minimum the text
  still leaves the canvas only because of where it is placed (a long title whose centre sits near the top edge), the
  host moves this render's copy of the placement by the shortest distance that brings it back inside (the shift is
  logged; the saved placement is untouched, and the horizontal position changes only when the text overhangs the
  side). Text that is clipped, too small, or wider or taller than the canvas even then fails the task with
  `text_too_long` and a fixed message (the callback's `errorMessage`) so the bus can
  tell the user to shorten it, instead of publishing a clipped title. The private exception chain records the
  Sprite ID, instance, text length, measured font size, sampled frames and failure reasons; it does not include
  the text itself. Other Sprites skip the pass, and a fit sandbox
  that cannot start fails the task as `render_failed`. `POST /api/sprites/render` runs the same pass on each distinct
  text or cue, and a video composition (`video_composition/remotion.py`)
  on its titles and subtitles: it measures the code it renders (the timing wrapper of a fixed-clock asset) on the
  asset's own canvas, and only the part of that canvas the video shows after scaling it to cover counts as on the
  canvas; the failure there is `remotion_text_too_long`. All text Sprites of a render are measured in one browser
  run, each loaded in turn on the same page, under one deadline: the default validation timeout, or 5 seconds per
  distinct text plus 10 per Sprite when that is longer; the sandbox CPU cap grows with that deadline like an overlay
  render's. It is a geometric measurement, not a visual review.
- **Acceptance**: also a 503 when ZOS, ffprobe, bubblewrap, prlimit, taskset, Node, the browser or the managed fonts are
  missing (the isolated renderer is Linux-only), instead of accepting tasks that can only fail later. An empty
  `placements` (`no_placements`) or a `spriteId` that is not published (`sprite_missing`) is a 422.
- **Layout**: every asset must share width/height/fps. Clips are stacked in request order on one canvas (the first
  is the bottom layer), each inside the shared host layer (`remotion/host-layer.tsx`) that pivots around the
  Sprite's content box; each plays for its `duration` (or its own `preview_frames / fps`), which its Sprite reads as `durationInFrames`;
  the composed Sprite lays its instances out against that length (`compose.mjs`), so a longer clip keeps them
  running to its end instead of leaving the canvas blank after the preview length. Each keeps that full length when the total cuts it (so its internal animation ranges are
  unchanged), and is dropped when it starts later. Seconds become frames with half a frame rounding up, like the
  template timing, and a clip is at most `IMV_OVERLAY_MAX_SECONDS` long. Remotion clamps a Sequence to its
  composition, so the worker declares the composition up to the latest clip end and renders only the first `total`
  frames of it.
- **Output**: the public overlay and Sprite routes return a silent transparent WebM. The host re-probes the file
  (VP9, size, fps, frame count, alpha tag) before uploading.
- **Execution**: `overlay_render.py` plans, `remotion/overlay-worker.mjs` renders in the bwrap sandbox
  (`IMV_OVERLAY_RENDER_TIMEOUT_SECONDS`, default 1800 seconds / 30 minutes), `overlay_service.py` owns the MySQL `remotion_overlay_renders` task table,
  up to twelve concurrent renders by default (`IMV_OVERLAY_TASK_CONCURRENCY`, covering source adaptation, text fit and rendering while the remote audio probe and ZOS upload
  run outside each slot), recovery of unfinished tasks and pending notifications
  when the runtime is first built
  (`routes.runtime_for`, oldest first; a damaged row is logged and skipped, and the overlay routes retry if the table
  could not be read), and ZOS upload via `video_composition.zos.upload_public`. The placements are stored with the
  template overlay task; recovery uses those placements and re-reads the published Sprites. Single Sprite tasks
  instead restore their accepted publication and plan as described above. State writes retry a locked database
  three times; if it stays unwritable the row keeps its previous state (never rewritten as a failure) and the next
  start re-runs it. Sealed sources are not re-policy-checked in this worker.
- **Worker failures**: an exception exits the isolated overlay worker immediately, including a browser connection
  timeout before `openBrowser()` returns a handle. Bubblewrap cleans up the remaining processes, so the host records
  failure and releases the shared render slot instead of waiting for the full rendering deadline. The private worker
  log records browser startup/connection and sparse rendered/encoded frame counts; API `assembling` remains the
  enclosing video-composition stage and includes waiting for this slot.
- **Performance**: `IMV_OVERLAY_FRAME_CONCURRENCY` caps pages per chunk (default 4), independently of task slots.
  Admission lowers the actual page count on small hosts or CPU quotas, and passes that same count to the worker.
  `IMV_OVERLAY_CHUNK_CONCURRENCY` caps simultaneous chunks within one public WebM at 6. IMS compositions and the playground cap each task at two. Single Sprites, full overlays and
  video compositions share fixed 15-second chunks (`IMV_OVERLAY_CHUNKED=true` by default for the latter two).
  Videos up to 15 seconds use one chunk; the final chunk contains the remaining frames.
  Boundaries preserve every frame exactly once. Only multi-chunk outputs require host `ffmpeg` for joining;
  known overlay/Sprite lengths are checked at acceptance. Audio-derived lengths and resumed tasks are checked
  before rendering; a missing tool then produces `render_environment_unavailable`.
  All videos share `IMV_OVERLAY_GLOBAL_CHUNK_CONCURRENCY=36`, allowing six videos with six chunks each when resources permit; admission reduces per-video chunk concurrency to fit
  the CPU/page and memory budgets. `IMV_RENDER_CPU_RESERVE_PERCENT=25` chooses a common CPU affinity subset
  inherited by every sandbox worker and its descendants, respecting parent cgroup v2 quotas. Memory admission leaves
  `IMV_RENDER_MEMORY_RESERVE_PERCENT=25` of effective host/cgroup memory, reserving
  `IMV_OVERLAY_CHUNK_MEMORY_MB=1024` per page plus one extra unit per video.
  Absolute ceilings default to `IMV_RENDER_MAX_CPUS=144` logical CPUs and `IMV_RENDER_MAX_MEMORY_MB=153600`
  (150 GiB): 36 chunks times four pages, plus six extra browser budgets for memory. Admission uses the stricter
  of these ceilings and the remaining host/cgroup budget. Encoder threads also stay within the common CPU
  affinity range; thread counts do not grant additional CPUs. These are conservative admission budgets, not measured usage.
  At 25% CPU reserve, 128 otherwise unrestricted logical CPUs permit at most 24 four-page chunks; 36 is a ceiling.
  The host memory floor remains 25% of total RAM even when a smaller service cgroup has spare capacity.
  Cgroup quota discovery supports v2 only; v1 falls back to host affinity and memory information.
  The memory estimate is not an allocation cap;
  production should also configure systemd `MemoryHigh`/`MemoryMax` limits for the Python service and its descendants.
  Waiting for resources is bounded by `IMV_OVERLAY_RESOURCE_WAIT_SECONDS=300`; cancellation and failure release grants.
  A timeout fails the task with `resource_unavailable` (`remotion_resource_unavailable` for video compositions)
  and a retry-later message. Callers may resubmit after capacity recovers; this does not automatically retry failed tasks.
  `IMV_OVERLAY_VP9_CPU_USED` and `IMV_OVERLAY_VP9_THREADS` default to 7 and 3 in code, respectively, and can be
  overridden through environment variables. They only tune the actual VP9 encoder. All paths share the same
  worker and copy-only join, preserving absolute animation time.
  Private `performance.json` and the final `Remotion performance` service log separate planning, slot wait, text fit,
  resource wait/granted chunks/reserved memory, preparation, worker, probe, join and upload. The worker records bundle/browser/composition setup and per-chunk
  wall time. `slot_wait_ms` excludes `resource_wait_ms`, so these two wait fields do not overlap.
  With piped encoding, `rendered_ms` includes waiting for encoder backpressure and `encoded_ms` measures
  the remaining encoder drain and mux. Render deadlines and the
  timeout-times-CPU per-process cap remain in force. Use measured timings for capacity planning.

### Video composition and playground GPUs

The backend first tries GPU drawing and two H.264 NVENC outputs when the host FFmpeg provides `h264_nvenc` and the color and mask filters. IMS receives the color file as `MediaURL` and the full-range grayscale alpha file as `MaskVideoUrl`. Both must match the requested frame clock exactly. If hardware encoding cannot be admitted, GPU drawing can still feed the fast CPU VP9 encoder. If drawing also cannot be admitted, SwiftShader and CPU VP9 produce the same transparent WebM contract. Both WebM routes use the FFmpeg shipped with Remotion. A host without NVIDIA follows the software path. A canvas outside NVENC's supported dimensions falls back to WebM for that task, so the same card can still encode the next compatible canvas.

Admission consults live device memory, external processes and the outstanding part of existing reservations. After adding the candidate's peak estimate, usage must remain at or below 85% of physical VRAM. There is no per-card task count. One 1080p, four-page chunk initially reserves `IMV_OVERLAY_GPU_PAIR_MB=768` or `IMV_OVERLAY_GPU_WEBM_MB=256` MiB. Each double-stream chunk needs two slots from the host's configured NVENC budget of ten. Physical GPU 4 is excluded from both task assignment and encoder accounting: this deployment requires that no process, including external programs, uses that disabled card. Other UUID-excluded cards still count toward the host budget. The host budget (`NVENC_SESSION_LIMIT`) and additional exclusions (`EXCLUDED_GPU_UUIDS`) live in `gpu_resources.py`. Adding a board's full UUID there keeps it excluded across index changes. All processes serving the same machine share a local lease directory (`IMV_OVERLAY_GPU_LEASE_DIR`, default under the service account's temporary directory).

The full-host `nvidia-smi -q -x` snapshot has an eight-second timeout. If the initial index query is incomplete, the backend reconciles the XML with `nvidia-smi -L`. It accepts a missing or unidentified GPU 4 when every other physical index has a matching UUID and memory reading and the device counts agree. If the inventory remains incomplete, per-card recovery shares a two-second deadline and healthy cards can still draw WebM.

Concurrent claims share inventory and FFmpeg capability checks. Each claim that can use NVENC takes the host lease lock, reads current session counts and owner PIDs for every enabled index, then chooses a route and records its reservation before releasing the lock. The session query includes idle and UUID-excluded cards and can succeed when the XML count is unknown. Waiting for the lock is cancellable.

A separate process runs the NVML query with a two-second deadline for initialization, all cards and shutdown. A timeout, missing driver function or incomplete session list sends claims sharing that inventory to GPU WebM when drawing capacity is available. A new inventory retries the query. An external encoder can still start after sampling, so confirmed encoding failures retain the render fallback.

Routes run on the machine that accepted the task. Each sandbox receives only its selected card. A confirmed graphics failure excludes that card for both GPU routes, while an encoder failure still permits GPU WebM. The private `remotion_video` step records `route_selected` with the GPU, route, chunk count and reason. A confirmed failure records `route_retry` before the next selection. The CPU/RAM admission timeout still applies independently. Local media validation, uploads and IMS submission retain their existing error handling.

## Code diagnostics

`GET /api/templates/versions/{id}/diagnostics` re-runs the isolated TypeScript
language service over an accepted version's sealed source and returns its
contract and LSP diagnostics. It re-checks the sealed version files
first, so tampered bytes return 404 rather than a stale conclusion, and an
unavailable sandbox returns 503 instead of reporting "no diagnostics" for code
that was never checked. The route is read-only: it never queues work, publishes
a version or adds a diagnostics table.
