# S3 Device File Sync

**Rough design specification · Version 2.0**

**Technology:** React Native / Expo, ASP.NET Core / C#, React, SQLite, Amazon S3.

**Goal:** Build a simple end-to-end file synchronisation system that allows Android and iOS devices to upload files to S3 reliably, including in the background, with a web dashboard for monitoring devices, files, and synchronisation progress.

The initial implementation is one-way synchronisation (device → cloud), with two-way synchronisation (device ↔ cloud) described as a subsequent extension.

## Implementation progress

Progress is also recorded next to the relevant sections as `> **Status:**` notes.

| Phase | Status | Notes |
| --- | --- | --- |
| Phase 1 — Backend foundation | **Done** (2026-11-29) | API, auth, inventory, multipart uploads, dashboard (login, devices, device files), 71 backend + 19 dashboard tests; verified end-to-end against the real S3 bucket. |
| Phase 2 — Mobile app foundation | **Done** (2026-11-29) | Expo SDK 54 app (`mobile/`): login, device registration, SQLite inventory, Auto/Manual + connectivity settings, manifest reporting, test-file generation/import; 48 Jest tests; verified on Android 16 emulator and iOS 18.3 simulator against the local backend. |
| Phase 3 — Foreground multipart uploads | **Done** (2026-11-29) | Shared upload orchestration + JS stand-in executor; deletion (device / cloud / everywhere) end to end; verified against real S3: 200 MB upload, network-cut resume, kill-and-relaunch resume, Wi-Fi-only gating, deletions. Maestro flow deferred. |
| Phase 4 — Background uploads | **In progress** | Native executors built: Android WorkManager (Kotlin, 3 sequential lanes per job) and iOS background URLSession (Swift, file-backed part uploads). Plus a headless `expo-background-task` sweep and job-scoped completion tokens so native code can complete uploads while the app is frozen. Verified on the Android emulator (release build):
<br>• uploads continue in the background (25/25 parts with the app backgrounded), resume and re-attach after relaunch;
<br>• part workers run as a **foreground service** (`dataSync`) with an "Uploading… / Waiting for network…" notification;
<br>• a 64 MB upload with the screen off and a 30 s network cut kept its notification, resumed by itself and completed without the app being opened;
<br>• opening the app takes over queued background parts;
<br>• the backend refreshes active uploads from S3 every 10 s, so the dashboard tracks real progress.
<br>• the worker enforces connectivity and Wi-Fi only itself, so WorkManager no longer stops the foreground service on network loss; a screen-off network cut (Wi-Fi + mobile) resumed within ~15 s and completed. (The emulator can't rejoin Wi-Fi while the screen is off, since it lacks PNO scan support, so Wi-Fi-only screen-off tests need a real phone.)
<br>**iOS simulator:** URLSession executor built and working:
<br>• a 64 MB upload continued with the app in the background and completed without the app (native completion token);
<br>• after `simctl terminate` (like a user force-quit) iOS stopped the transfers, as documented in 13.2, and relaunching resumed the same job and completed it.
<br>**Known gaps:** uploads *started* from the background task can't use the Android foreground service (Android 12+); system-terminated (not force-quit) iOS behaviour and Samsung battery management need real-device testing. |
| Phase 5 — Dashboard and reconciliation polish | **Done** (2026-11-29) | Dashboard deletion (cloud now; device via a pending request the device picks up from sync-state; both). Cloud-only files stay listed. Per-file "Verify" (HeadObject). Storage page: incomplete multipart uploads with tracked/orphan status and abort, plus lifecycle-rule status. Backend refreshes active uploads from S3 every 10 s. Playwright E2E (4 tests). |
| Two-way sync (section 20) | **2a–2d done** (2026-11-29) | 2a: cloud inventory, Direction setting, locations, cloud-only files. 2b: dashboard uploads into a device's area (browser → S3 multipart; bucket CORS required), device download URLs (an explicit download restores a file deleted on the device). 2c: native background downloads (Android WorkManager foreground service with Range resume; iOS background URLSession), Auto downloads, pending-download rows adopted by the scan. 2d: version tracking (`DeviceFile.CloudETag` vs the object's ETag), `cloudChanged` / `localChanged` / `conflict` flags, automatic update of files changed in the cloud only, conflicts never transferred automatically, resolution Keep device / Keep cloud / Keep both (server-side copy to "name (cloud copy)") with a device default Ask / Keep both / Newest wins, dashboard Replace. Verified on the iPhone simulator: a file replaced in S3 was re-downloaded automatically on launch. Remaining: 2e real-device and Android tests; S3 versioning is a bucket setting (console). |
| Deployment (section 24.3) | **Done** (2026-11-30) | Ubuntu 24.04 server (hostname and SSH target in the gitignored `deploy/.env`): self-contained .NET build under systemd (dedicated user, loopback only, hardened), Caddy TLS (Let's Encrypt), ufw 22/80/443, nightly SQLite backup. `deploy/deploy.sh` for releases. |

Run tests: `cd backend && dotnet test` · `cd backend/web && npm test`. Simulate a device without the app: `backend/scripts/simulate-device.py` (see section 24.2).

---

## 1. Overview

Build a system consisting of three main components.

### 1. Mobile application

React Native + Expo, targeting Android and iOS.

Responsibilities:

- Discover and manage files within an app-managed directory.
- Generate test files (images, videos and arbitrary binary files).
- Maintain a persistent local SQLite database.
- Maintain a durable upload queue.
- Report device inventory and file state to the backend.
- Upload files to S3 using multipart uploads.
- Support background uploads when the app is backgrounded or closed, subject to OS restrictions.
- Allow users to choose between Auto and Manual synchronisation.
- Allow users to choose Wi-Fi-only or Wi-Fi-and-mobile-data connectivity.
- Display local files, their synchronisation status and upload progress.
- Allow users to delete files from the device, from the cloud, or both (see section 17).

### 2. Backend API

ASP.NET Core / C#.

Responsibilities:

- Authenticate users and devices.
- Register devices.
- Maintain a central inventory of files reported by each device.
- Persist device and file metadata in SQLite.
- Manage S3 multipart upload lifecycles.
- Generate presigned URLs for individual multipart upload parts.
- Reconcile upload progress against S3.
- Expose device, file and synchronisation information to the web dashboard.
- Maintain a record of completed uploads and their associated devices.
- Execute cloud file deletions and queue device deletion commands.
- Eventually support cloud inventory and download coordination for two-way synchronisation.

### 3. Web dashboard

React + TypeScript.

Responsibilities:

- Password-protected access.
- Display registered devices.
- Display files reported by each device.
- Show files waiting to be uploaded.
- Show files currently uploading and their progress.
- Show completed/synced files.
- Display device connectivity and last-seen information.
- Delete files from the cloud and request deletion of files on a device.
- Eventually show cloud-only files and per-device synchronisation state.

The application should be deliberately simple. The objective is to demonstrate reliable background file synchronisation rather than build a fully featured cloud storage product.

## 2. High-level architecture

```text
                 +-----------------------------+
                 |       React Dashboard       |
                 |                             |
                 | - Login                     |
                 | - Device list               |
                 | - Device file inventory     |
                 | - Upload progress           |
                 | - Sync status               |
                 +--------------+--------------+
                                |
                                | HTTPS / JWT
                                |
                 +--------------v--------------+
                 |       ASP.NET Core API      |
                 |                             |
                 | - Authentication            |
                 | - Device registration       |
                 | - Device inventory          |
                 | - Upload job management     |
                 | - Multipart upload API      |
                 | - S3 reconciliation         |
                 | - Dashboard API             |
                 +---------+-----------+-------+
                           |           |
                  +--------v---+   +---v----------------+
                  | SQLite DB  |   | Amazon S3         |
                  |            |   |                   |
                  | Devices    |   | Multipart uploads |
                  | DeviceFiles|   | Uploaded parts    |
                  | UploadJobs |   | Completed objects |
                  | CloudFiles |   |                   |
                  +------------+   +-------------------+
                           ^
                           |
                           | HTTPS / JWT
                           |
                 +---------+-------------------+
                 | React Native / Expo App     |
                 |                             |
                 | - Login                     |
                 | - Auto / Manual             |
                 | - Connectivity preferences  |
                 | - Local file inventory      |
                 | - Upload queue              |
                 | - Background transfers      |
                 +--------------+--------------+
                                |
                         +------v------+
                         | Local SQLite|
                         |             |
                         | Files       |
                         | Queue       |
                         | Settings    |
                         | Task state  |
                         +-------------+
```

### Sources of truth

An important architectural distinction is that the mobile app, backend and S3 each have different responsibilities.

| Information | Source of truth |
| --- | --- |
| Actual local file contents | Device filesystem |
| Local file inventory and transfer queue | Mobile SQLite |
| Device-reported inventory | Backend SQLite |
| Device registration and metadata | Backend SQLite |
| Upload/download job metadata | Backend SQLite |
| Accepted multipart upload parts | Amazon S3 |
| Completed cloud objects | Amazon S3 |
| Cloud object inventory | S3, indexed by backend |
| Currently transmitted bytes | Native transfer callbacks (best effort) |

**The backend must maintain its own device file inventory.**

S3 cannot tell us about files that exist on a device but haven't been uploaded yet.

For example, a device might have captured 100 images, but only 20 have been uploaded. The backend should know about all 100 images and their individual states.

The backend database is therefore an important part of the system, not simply a cache of S3 information.

## 3. Authentication and security

Both the mobile app and web dashboard must be password protected before they can access any data.

For the initial implementation, use a single shared password configured through an environment variable.

### Configuration

Backend `.env`:

```dotenv
APP_PASSWORD=ChangeMe-Immediately-2026!
JWT_SIGNING_KEY=replace-with-a-long-random-secret

AWS_REGION=eu-west-2
S3_BUCKET=your-demo-bucket
S3_PREFIX=device-sync/

AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=

DATABASE_PATH=./data/sync.db

ACCESS_TOKEN_LIFETIME_MINUTES=15
WEB_SESSION_LIFETIME_HOURS=12
PRESIGNED_URL_LIFETIME_HOURS=24
```

The initial development password is:

`ChangeMe-Immediately-2026!`

This is a development placeholder and must be changed before exposing the service to a network or the internet.

### Authentication flow

> **Status: Implemented in Phase 1** (`backend/FileSync.Api/Auth/`). Dashboard cookie is `filesync_session` (HttpOnly, SameSite=Strict, Secure on HTTPS). Device access tokens are additionally checked against the database on every request, so revocation takes effect immediately rather than at the next refresh. Login and device-login are rate limited per IP (`LOGIN_RATE_LIMIT_PER_MINUTE`, default 10); refresh is limited to 60/min. `TOKEN_GENERATION` is implemented: bumping it invalidates all device tokens and dashboard sessions.

The shared password must be entered in both the mobile app and the web dashboard before either can access anything. After that, the two clients hold different credentials, because their needs differ: the dashboard is used interactively, while the mobile app must keep working in the background long after the user typed the password.

#### Web dashboard (cookie session)

1. User opens the dashboard and is shown a login screen.
2. Dashboard sends the password to `POST /api/auth/login`.
3. Backend validates the password and sets a session cookie (`HttpOnly`, `Secure`, `SameSite=Strict`), valid for `WEB_SESSION_LIFETIME_HOURS`.
4. The dashboard is served by the backend from the same origin, so the cookie is sent automatically. No token is stored in JavaScript or local storage.
5. `POST /api/auth/logout` clears the session. When the session expires, the password must be entered again.

#### Mobile app (device token + short-lived access token)

1. User opens the app and is shown a login screen.
2. App sends the password plus its device details to `POST /api/auth/device-login`:

   ```json
   {
     "password": "...",
     "deviceId": "client-generated-uuid",
     "deviceName": "Samsung Galaxy A52",
     "platform": "android",
     "appVersion": "1.0.0"
   }
   ```

3. Backend validates the password, registers or updates the device, and returns:
   - a **device token**: long-lived, random, scoped to this one device, and revocable. The backend stores only a hash of it.
   - a **short-lived access JWT** (`ACCESS_TOKEN_LIFETIME_MINUTES`).
4. App stores the device token in `expo-secure-store` (Keychain / Android Keystore), where native background code can also read it.
5. App sends the access JWT with API requests. When it expires, the app (or native background code) exchanges the device token for a new one via `POST /api/auth/refresh`, with no password prompt.
6. Signing out calls `POST /api/auth/device-logout`, which revokes the device token and wipes local credentials.

The password itself is never stored on the device. It is only used to obtain the device token.

#### Revocation

- The dashboard can revoke an individual device (`POST /api/devices/{deviceId}/revoke`). Its next refresh fails and the app returns to the login screen.
- Changing `APP_PASSWORD` affects new logins only. To force every device to log in again, revoke all device tokens (dashboard action, or `TOKEN_GENERATION` setting incremented on restart).

#### Background uploads and credentials

- When an upload starts, the app requests presigned URLs for **all parts at once**, valid for `PRESIGNED_URL_LIFETIME_HOURS` (up to 7 days is possible with IAM user credentials). Native background transfers can therefore upload every part without calling the backend, even if iOS defers them for hours.
- Completion (`CompleteMultipartUpload` via the backend) happens the next time the app or native code gets execution time. If needed it refreshes its access token using the device token.
- If presigned URLs do expire before use, fresh ones are requested as normal (section 14).

### Security requirements

- Never embed the password in the React Native or React application.
- Never expose AWS credentials to either client.
- Keep secrets out of source control.
- Use HTTPS outside local development.
- Add basic login rate limiting.
- Use short-lived access tokens; long-lived credentials are limited to per-device, hashed, revocable device tokens.
- Protect all API endpoints except health checks, login and token refresh.
- Use least-privilege IAM permissions for S3.
- Treat presigned URLs as temporary bearer credentials.
- Avoid logging presigned URLs or passwords.

For the initial demo, a single shared password is sufficient. Multi-user authentication and permissions are outside the initial scope.

## 4. Mobile application

> **Status: Foundation implemented in Phase 2** (`mobile/`).
> - **SDK choice:** Expo **SDK 54** (React Native 0.81, React 19.1). SDK 55+ needs Xcode 26.2+ (SDK 56–58 need 26.4+, which requires macOS Tahoe), and this Mac stays on macOS 15.3 / Xcode 16.2. SDK 54 is the newest that builds with Xcode 16. It is past Expo's maintenance window, so plan an SDK upgrade together with a macOS/Xcode upgrade.
> - **Structure:** Expo Router with routes in `src/app/` (`login`, `index` = sync screen, `settings`), protected by `Stack.Protected` so nothing is reachable before login. Logic lives in `src/lib/`:
>   - `api.ts`: device login, single-flight token refresh, retry after 401;
>   - `db.ts`: SQLite migrations and repositories;
>   - `inventory.ts`: filesystem/DB reconciliation;
>   - `manifest.ts`: batching;
>   - `syncPolicy.ts`: network and connectivity rules;
>   - `syncEngine.ts`: serialised scan and report;
>   - `fileStore.ts`: managed directory, test files, import.
> - **Modules:** `expo-sqlite`, `expo-secure-store` (device token stored `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` so background code can read it later), `expo-file-system` (new `File`/`Directory` API), `expo-network`, `expo-crypto`, `expo-device`, `expo-application`, `expo-document-picker`, `expo-build-properties`, `expo-dev-client`.
> - **Defaults:** new installs default to **Manual + Wi-Fi only**. Plain HTTP is allowed only in non-production builds (`APP_VARIANT` ≠ `production`, configured in `app.config.ts`).

### Technology

- React Native.
- Expo.
- TypeScript.
- Expo development build / prebuild.
- `expo-sqlite`.
- `expo-secure-store`.
- `expo-file-system`.
- Native Swift and Kotlin background transfer implementations.

The application should use Expo for the majority of the UI and application logic.

However, reliable background uploads require native platform integration. Expo Go will not be sufficient.

Use Expo development builds and implement native modules where necessary.

### Main screens

#### Login

- Password input.
- Login button.
- Error feedback.

No device or file information should be accessible before authentication.

#### Main synchronisation screen

Display:

- Device name.
- Platform.
- Last successful synchronisation.
- Current connectivity.
- Auto / Manual mode.
- Connectivity preference.
- Summary of files by status.
- List of files and their upload progress.

Example:

```text
---------------------------------------
             DEVICE SYNC
---------------------------------------

Device: Samsung Galaxy
Status: Connected

Sync mode:
[ AUTO ] [ MANUAL ]

Connectivity:
[ Wi-Fi only          v ]

---------------------------------------

Files

  Synced                 12
  Uploading                2
  Waiting                 15
  Failed                   1

---------------------------------------

holiday-01.jpg
1.2 MB
[✓ Synced]

holiday-02.jpg
2.4 MB
[✓ Synced]

video-01.mp4
200 MB
[Uploading: 65%]
[============------]

video-02.mp4
50 MB
[Waiting to upload]

photo-03.jpg
3.2 MB
[Waiting to upload]
[Upload]

---------------------------------------
```

The actual interface can be simple. The important thing is to make the synchronisation states obvious.

#### Settings / diagnostics

- Device name.
- Application version.
- Platform.
- Current connectivity.
- Sync mode.
- Connectivity policy.
- Last successful manifest report.
- Background transfer status.
- Sign out.

## 5. Synchronisation modes

The app should provide two explicit modes.

### Auto mode

Automatically upload eligible files when they are discovered.

- Files are added to the local queue.
- Inventory is reported to the backend.
- Uploads start automatically.
- Background uploads are scheduled.
- Failed transfers are retried.
- Connectivity policy is respected.

### Manual mode

Files are added to the queue but aren't uploaded automatically.

- Files are added to the local queue.
- Inventory is reported to the backend.
- Each file displays an Upload button.
- An optional Upload All button is provided.
- Transfers only start following explicit user action.

Switching from Auto to Manual should stop scheduling new uploads.

An upload already running may be allowed to finish its current request before pausing. The app should show the actual transfer state rather than pretending it has stopped immediately.

The selected mode should be persisted in local SQLite and reported to the backend for visibility.

The device is responsible for enforcing the setting.

## 6. Connectivity preferences

Add a separate connectivity setting.

The user should be able to choose:

1. **Wi-Fi only**
2. **Wi-Fi and mobile data**

This setting applies independently of Auto / Manual.

| Mode | Connectivity | Behaviour |
| --- | --- | --- |
| Auto | Wi-Fi only | Automatically upload when connected to Wi-Fi |
| Auto | Wi-Fi and mobile data | Automatically upload on either network |
| Manual | Wi-Fi only | Only manually requested uploads on Wi-Fi |
| Manual | Wi-Fi and mobile data | Only manually requested uploads on either network |

The connectivity policy should be stored in mobile SQLite and reported to the backend.

The device must check network conditions before starting transfers.

If connectivity changes from Wi-Fi to mobile data while Wi-Fi-only is selected, the app should safely pause or defer subsequent transfers.

Display useful states such as:

- Waiting for Wi-Fi.
- Waiting for network.
- Upload paused.
- Uploading.
- Retry scheduled.

### Android

Use WorkManager network constraints where possible.

For example, Wi-Fi-only work should require an unmetered network where appropriate.

### iOS

Use background URLSession configuration, including cellular access and discretionary scheduling settings as appropriate.

iOS ultimately controls background scheduling, so transfers may be deferred even when connectivity is available.

The app should accurately represent this behaviour.

## 7. Local file inventory and SQLite

> **Status: Implemented in Phase 2** (`mobile/src/lib/db.ts`, `inventory.ts`, `fileStore.ts`).
> - **Managed directory:** `<documents>/sync-files/` with `test-files/` and `imported/` subfolders.
> - **Tables:** `settings` (key/value), `local_files` and `transfer_tasks` (created now, used from Phase 3), with schema versions tracked in `PRAGMA user_version`.
> - **Columns added to `local_files`:** `last_error`, `exclude_from_auto_upload`, `deleted_at` (tombstone) and `created_at`.
> - **Reconciliation:**
>   - files are matched by relative path;
>   - new files get a UUID and status `queued`;
>   - a changed size or modification time re-queues the file under the same ID;
>   - files gone from disk are kept but marked `is_present_locally = 0`.

The mobile app must maintain its own SQLite database.

The database stores metadata and synchronisation state. Actual file contents remain in the app's filesystem.

Use an app-managed directory for the initial implementation.

Example:

```text
app-data/
  test-files/
    image-small-01.jpg
    image-large-01.jpg
    clip-short-01.mp4
    clip-large-01.mp4

  database/
    sync.db
```

Do not scan the entire device filesystem in the first version.

Only manage files generated by the app or imported into its managed directory.

### Suggested SQLite tables

#### LocalFile

| Field | Description |
| --- | --- |
| Id | Stable UUID |
| RelativePath | Path within managed directory |
| Filename | Original filename |
| SizeBytes | File size |
| MimeType | MIME type |
| ModifiedAt | Last modification |
| ChecksumSha256 | Optional content hash |
| IsPresentLocally | Whether file physically exists |
| LocalStatus | Current sync state |
| UploadedBytes | Last known uploaded bytes |
| UploadJobId | Associated backend job |
| UpdatedAt | Last update |

#### Settings

| Field | Description |
| --- | --- |
| SyncMode | Auto / Manual |
| ConnectivityPolicy | Wi-Fi only / Wi-Fi and mobile data |
| DeviceId | Stable device ID |
| LastManifestSync | Last successful inventory report |

#### TransferTask

| Field | Description |
| --- | --- |
| Id | Transfer ID |
| LocalFileId | Associated file |
| Direction | Upload / Download |
| JobId | Backend job ID |
| State | Queued / Running / Paused / Failed |
| RetryCount | Number of retries |
| NativeTaskId | Native OS task identifier |
| LastError | Last transfer error |

The local queue must survive application restarts and device reboots.

A database record alone must never be treated as proof that the physical file still exists. Reconcile the inventory against the filesystem.

## 8. Device inventory reporting

> **Status: Backend implemented in Phase 1** (`ManifestService`). Request shape: `{ scanId, isFinalBatch, syncMode, connectivityPolicy, files[] }`, with at most 1000 files per batch. Batches of one scan share a `scanId` and the final batch must be sent last. Only the final batch marks files not seen in that scan as absent, so partial manifests never imply deletion. Upserts are idempotent. Device-reported `completed` is stored but never treated as synced without S3 verification. Tombstone handling for explicit deletions comes with section 17.

This is an important part of the architecture.

The app should periodically report its local file inventory to the backend.

This allows the backend to maintain a central view of files that exist on each device, including files that have never been uploaded.

### Manifest reporting

The app sends a manifest after:

- Initial login.
- Device registration.
- File discovery.
- File generation/import.
- Upload state changes.
- File deletion.
- Periodically while the app is active or background execution permits.

Example:

```json
{
  "deviceId": "device-123",
  "syncMode": "auto",
  "connectivityPolicy": "wifi-only",
  "files": [
    {
      "id": "file-001",
      "filename": "holiday.jpg",
      "relativePath": "photos/holiday.jpg",
      "sizeBytes": 1200000,
      "mimeType": "image/jpeg",
      "status": "completed",
      "isPresentLocally": true
    },
    {
      "id": "file-002",
      "filename": "video.mp4",
      "relativePath": "videos/video.mp4",
      "sizeBytes": 209715200,
      "mimeType": "video/mp4",
      "status": "queued",
      "isPresentLocally": true
    }
  ]
}
```

The backend should upsert these records into its SQLite database.

### Important considerations

- Manifest requests must be idempotent.
- Use stable device-scoped file IDs.
- Support batching for large inventories.
- Include a scan ID or generation number.
- Only mark files as absent after a complete inventory scan.
- Do not interpret an incomplete manifest as deletion.
- Track the last successful manifest report.
- Show stale device inventories in the dashboard.

Suggested API:

```http
PUT /api/devices/{deviceId}/manifest
```

The backend should distinguish between:

- Device-reported state.
- Backend-verified cloud state.

For example, a device might report that a file has completed uploading, but the backend should only consider it synced after verifying that the corresponding S3 object exists and matches the expected size/checksum where available.

## 9. Backend API

### Technology

- .NET 10 (LTS).
- ASP.NET Core Web API.
- C#.
- AWS SDK for .NET (`AWSSDK.S3`).
- Entity Framework Core.
- SQLite.
- JWT authentication.
- Swagger/OpenAPI for development.

### Suggested API endpoints

> **Status: Phase 1 implemented the auth, device, upload and dashboard summary endpoints below.** Differences from this list:
> - `GET /api/health` added (public, no S3 call).
> - `GET /api/auth/me` added (dashboard session check).
> - `GET /api/dashboard/devices` and `/api/dashboard/devices/{deviceId}/files` were folded into `GET /api/devices` and `GET /api/devices/{deviceId}/files`, which the dashboard may call for any device and a device only for itself.
> - `POST /api/uploads/{jobId}/status` (in-flight progress reported by the device) is not implemented yet; planned for Phase 3.
> - `GET /api/dashboard/buckets/...` (S3 browser, section 16) and the deletion/command endpoints (section 17) are not implemented yet.
> - `POST /api/uploads/{jobId}/parts/{partNo}/ack` re-derives progress from S3 `ListParts` rather than trusting the client's report.
> - `POST /api/uploads/{jobId}/parts/urls` returns URLs for all parts when `partNumbers` is omitted.
> - OpenAPI document at `/openapi/v1.json` in Development.

**Authentication**

```http
POST /api/auth/login            # dashboard: password -> session cookie

POST /api/auth/logout           # dashboard

POST /api/auth/device-login     # mobile: password + device details -> device token + access JWT (also registers the device)

POST /api/auth/refresh          # mobile: device token -> new access JWT

POST /api/auth/device-logout    # mobile: revoke own device token
```

**Devices**

```http
GET  /api/devices

GET  /api/devices/{deviceId}

POST /api/devices/{deviceId}/heartbeat

PUT  /api/devices/{deviceId}/manifest

GET  /api/devices/{deviceId}/files

GET  /api/devices/{deviceId}/sync-state

POST /api/devices/{deviceId}/revoke
```

**Upload jobs**

```http
POST /api/uploads

GET  /api/uploads

GET  /api/uploads/{jobId}

POST /api/uploads/{jobId}/start

POST /api/uploads/{jobId}/parts/urls

POST /api/uploads/{jobId}/parts/{partNo}/ack

POST /api/uploads/{jobId}/reconcile

POST /api/uploads/{jobId}/complete

POST /api/uploads/{jobId}/abort

POST /api/uploads/{jobId}/status
```

**Dashboard**

```http
GET /api/dashboard/summary

GET /api/dashboard/devices

GET /api/dashboard/devices/{deviceId}/files

GET /api/dashboard/buckets/{bucket}/objects

GET /api/dashboard/buckets/{bucket}/uploads
```

**Deletion and device commands** (see section 17.6)

```http
POST   /api/devices/{deviceId}/files/{fileId}/deleted-locally

DELETE /api/devices/{deviceId}/files/{fileId}/cloud

POST   /api/devices/{deviceId}/files/{fileId}/delete-local

GET    /api/devices/{deviceId}/commands

POST   /api/devices/{deviceId}/commands/{commandId}/ack
```

All endpoints except health checks and login require authentication.

## 10. Backend SQLite database

> **Status: Implemented in Phase 1** (`backend/FileSync.Api/Data/`) for `Device`, `DeviceFile` and `UploadJob`. Differences:
> - `DeviceFile` has a composite key `(DeviceId, Id)` because file IDs are device-scoped.
> - Added `DeviceFile.CloudVerifiedAt` (set only after `HeadObject` verification) and `LastSeenScanId`; added `Device.LastManifestScanId`.
> - Added `UploadJob.MimeType` and `PartCount`.
> - A unique partial index allows at most one active (`queued`/`uploading`) job per device file.
> - `DeletedOnDeviceAt` / `CloudDeletedAt` columns exist but are not used yet (section 17).
> - The `CloudObject` table is not created yet; it will be added with deletion/cloud inventory work.

The backend should maintain a persistent database containing the central device inventory and synchronisation state.

Use SQLite initially. It is sufficient for this demo and easy to deploy.

### Device

```text
Id                  string
Name                string
Platform            android | ios
AppVersion          string
SyncMode            auto | manual
ConnectivityPolicy  wifi-only | wifi-and-cellular
LastSeenAt          datetime
LastManifestAt      datetime
CreatedAt           datetime

DeviceTokenHash     string
TokenIssuedAt       datetime
RevokedAt           datetime nullable
```

### DeviceFile

```text
Id                   string
DeviceId             string
RelativePath         string
Filename             string
SizeBytes            long
MimeType             string
ModifiedAt           datetime
ChecksumSha256       string nullable

IsPresentOnDevice    bool
DeviceStatus         string

LastReportedAt       datetime
LastError            string nullable

CloudObjectKey       string nullable
CloudObjectVersionId string nullable
```

`IsPresentOnDevice` is the last state reported by the device, not a live assertion.

### UploadJob

```text
Id                  string
DeviceId            string
DeviceFileId        string

Bucket              string
ObjectKey           string

SizeBytes           long
ChecksumSha256      string nullable

Status              string
S3UploadId          string nullable

PartSizeBytes       int nullable
UploadedBytes       long

CreatedAt           datetime
UpdatedAt           datetime
CompletedAt         datetime nullable

LastProgressAt      datetime
LastError           string nullable
```

### CloudObject

This table is particularly useful for the future two-way sync implementation.

```text
Id                  string
Bucket              string
ObjectKey           string
VersionId           string nullable

SizeBytes           long
MimeType            string
ChecksumSha256      string nullable

LastModifiedAt      datetime
LastSeenAt          datetime

IsPresentInCloud    bool
```

The backend should persist aggregate upload progress and job state, but S3 remains authoritative for accepted multipart parts.

Do not maintain a separate authoritative database of every uploaded part.

## 11. S3 multipart uploads

Use S3 multipart uploads for large files.

The backend manages the multipart lifecycle, while the mobile application uploads file parts directly to S3.

The API should never proxy large file bodies.

### Multipart upload flow

> **Status: Backend side implemented in Phase 1** (`backend/FileSync.Api/Uploads/`), verified against real S3. Part size defaults to 8 MiB (`PART_SIZE_BYTES`) and grows automatically to stay within 10,000 parts. Every file, including small and zero-byte files, uses multipart. Object keys are `{S3_PREFIX}{deviceId}/{fileId}/{safeFilename}`. If a file is re-requested with a different size, the old job is aborted and replaced. Lost completion responses and expired uploads are handled via `HeadObject`. The device side (steps 1–3, 10, 18–19 in the app) comes in Phases 2–3.

1. Device discovers a file.
2. Device creates a local SQLite record.
3. Device reports the file to the backend.
4. Backend stores the file metadata in SQLite.
5. If Auto mode is enabled, or the user manually requests upload, the device requests an upload job.
6. Backend calls `CreateMultipartUpload`.
7. Backend stores the S3 upload ID.
8. Backend returns the upload ID and part size.
9. Device requests presigned URLs for individual parts.
10. Device uploads parts directly to S3.
11. S3 returns an ETag for each successfully uploaded part.
12. Device reports successful part completion to the backend.
13. Backend can reconcile against S3 using `ListParts`.
14. Once all parts are uploaded, the device requests completion.
15. Backend calls `CompleteMultipartUpload`.
16. Backend verifies the completed object using `HeadObject`.
17. Backend marks the upload job as completed.
18. Device updates its local SQLite record.
19. Device reports its updated manifest.

### Multipart part sizes

Use a configurable part size.

For example:

```ts
const PART_SIZE = 8 * 1024 * 1024;
```

This gives a manageable number of parts for large files.

S3 requires non-final multipart parts to be at least 5 MiB, with additional limits on part count and maximum part size.

The final part may be smaller.

### Example API request

Register an upload:

```http
POST /api/uploads

{
  "deviceId": "device-123",
  "fileId": "file-002",
  "filename": "video.mp4",
  "sizeBytes": 209715200,
  "mimeType": "video/mp4"
}
```

The client never chooses the object key. The backend derives it as `{S3_PREFIX}{deviceId}/{fileId}/{filename}`, which keeps keys unique per file and confined to the configured prefix.

The request is idempotent per `(deviceId, fileId)`: if a non-terminal job already exists for that file, the existing job is returned instead of creating a new one.

Response:

```json
{
  "jobId": "job-123",
  "status": "queued"
}
```

Start multipart upload:

```http
POST /api/uploads/job-123/start
```

Response:

```json
{
  "uploadId": "s3-upload-id",
  "partSizeBytes": 8388608,
  "partCount": 25
}
```

Request presigned URLs:

```http
POST /api/uploads/job-123/parts/urls

{
  "partNumbers": [1, 2, 3, 4]
}
```

Response:

```json
{
  "parts": [
    {
      "partNumber": 1,
      "url": "https://presigned-s3-url...",
      "expiresAt": "2026-11-28T12:00:00Z"
    }
  ]
}
```

The backend should validate the expected bucket, key, upload ID and part numbers before issuing URLs.

Presigned URLs should have a limited lifetime. The app can request fresh URLs when required.

## 12. Upload progress and reconciliation

S3 provides APIs that make it possible to retrieve multipart upload state without maintaining a separate part ledger.

### ListMultipartUploads

Returns incomplete multipart uploads.

Useful information includes:

- Object key.
- Upload ID.
- Initiation timestamp.

### ListParts

Returns uploaded parts for a specific multipart upload.

For example:

```json
{
  "Parts": [
    {
      "PartNumber": 1,
      "Size": 5242880,
      "ETag": "..."
    },
    {
      "PartNumber": 2,
      "Size": 5242880,
      "ETag": "..."
    },
    {
      "PartNumber": 3,
      "Size": 2097152,
      "ETag": "..."
    }
  ]
}
```

Calculate durable uploaded bytes:

```ts
const uploadedBytes = parts.reduce(
  (total, part) => total + part.Size,
  0
);
```

Calculate progress:

```ts
const progress = uploadedBytes / fileSize;
```

The expected file size must be stored when the upload job is created because S3 does not expose the intended total size of an incomplete multipart upload.

### Progress accuracy

There are two different types of progress:

**Durable progress**

Based on parts successfully accepted by S3.

This is authoritative and can be reconstructed using `ListParts`.

**In-flight progress**

Based on bytes currently being transmitted by the native upload task.

This is an estimate and can be displayed as an occasional update.

For example:

```text
Uploaded: 80 MB / 200 MB
Progress: 40%
Last checked: 11:42:30
```

The backend can cache aggregate progress in SQLite for dashboard responsiveness, but should refresh it from S3 periodically.

There is no need to continuously poll S3 every second.

For the demo, a refresh interval of approximately 5–10 seconds is sufficient for visible active uploads.

## 13. Background uploads

Background uploads are one of the most important requirements.

The app must be able to upload files while backgrounded and recover after being terminated or restarted.

A JavaScript timer or ordinary React Native background task is not sufficient for reliable long-running uploads.

Use native background transfer facilities.

### 13.1 One upload pipeline for foreground and background

There is **one** upload pipeline, not a foreground uploader plus a separate background uploader. Requirements:

- An upload started while the app is open must keep going after the app is backgrounded, closed or killed (within OS limits, see 13.2).
- An upload started in the background must carry on, with live progress, when the app is opened.

The pipeline has two layers:

1. **Orchestration (TypeScript, shared).**
   - Decides which files to upload (Auto/Manual, connectivity policy, exclusions).
   - Creates and starts the backend job, requests presigned part URLs, reconciles with `ListParts`, acknowledges parts, completes the upload and updates local SQLite.
   - All state lives in SQLite, the backend and S3, never only in memory, so whichever process resumes (foreground app, relaunched app or background task) can reconstruct exactly where an upload stands.
2. **Transfer executor (behind the `BackgroundMultipartUploader` interface below).** Moves the bytes of individual parts to S3.
   - **Final design:** the executor is the OS background transfer service (iOS background `URLSession`, Android WorkManager) **in all cases, including while the app is in the foreground**.
   - There is therefore no handover when the app goes to the background: the same OS-owned tasks keep running, and the foreground UI only observes them.
   - All part URLs for a job are requested up front (valid for `PRESIGNED_URL_LIFETIME_HOURS`) and enqueued at once, so queued parts need no app execution time.
   - When the last part finishes, the OS wakes the app or background task, which calls `complete`, refreshing the access token with the device token from secure storage if needed.

**Starting work in the background:**
- A periodic background task (`expo-background-task`, which uses WorkManager on Android and `BGTaskScheduler` on iOS) runs the TypeScript orchestration headlessly.
- Each run rescans, reports the manifest, completes finished jobs and, in Auto mode, enqueues new uploads with the executor.
- When the app opens, it asks the executor for outstanding tasks, reconciles with `ListParts`, shows their progress and enqueues anything missing.

**Phasing:**
- Phase 3 builds the full orchestration with a simple **JavaScript stand-in executor**. It uploads byte ranges with `fetch` while the app is in the foreground, which validates the S3 flow, resume and deletion end to end.
- Phase 4 replaces only the executor with native Swift/Kotlin implementations, used for all uploads, and adds the background task.
- The stand-in remains for unit tests and as a reference implementation.

### 13.2 OS limits to communicate in the UI

| Situation | iOS | Android |
| --- | --- | --- |
| App backgrounded | Queued transfers continue | Work continues |
| App terminated by the system (memory pressure) | Transfers continue; app relaunched in background on completion | Work continues |
| **User force-quits** (swipe away in app switcher) | **iOS cancels the app's background transfers.** They resume (missing parts only) the next time the app is opened. | Swiping from recents: work continues. **Settings → Force stop** cancels all work until the app is opened again. |
| Starting new work while backgrounded | Only when iOS grants background task time (may wait for charging/Wi-Fi; not in Low Power Mode) | WorkManager schedules it subject to constraints; some OEM battery savers delay or kill it |
| Device reboot | Transfers resume after the app next runs | WorkManager reschedules persisted work |

In every case, durable progress is reconstructed from S3 `ListParts`, so already uploaded parts are never re-sent and missing bytes are never reported as uploaded.

### iOS

Use:

`URLSessionConfiguration.background`

Implementation:

- Create a named background URLSession.
- Upload each multipart part using a file-backed `URLSessionUploadTask`.
- Write individual parts to temporary files before scheduling uploads.
- Persist native task IDs.
- Associate each task with the file ID, upload ID and part number.
- Handle background completion callbacks.
- Reattach to outstanding tasks when the app launches.
- Update SQLite when tasks complete.
- Continue scheduling remaining parts when the app is given execution time.

iOS controls when background transfers execute.

Transfers may be deferred because of:

- Low Power Mode.
- Connectivity restrictions.
- System scheduling.
- Background execution limitations.

Do not promise uninterrupted execution.

### Android

Use:

- WorkManager.
- Foreground workers/services where appropriate.
- Network constraints.
- Persistent notifications for long-running user-visible transfers.

Implementation:

- Persist WorkManager identifiers.
- Associate workers with local file IDs and multipart upload IDs.
- Use network constraints for Wi-Fi-only operation.
- Implement retry/backoff.
- Recover interrupted work.
- Query S3 to determine which parts have already completed.

WorkManager may stop and restart workers. Every operation must therefore be idempotent and recoverable.

### Shared native interface

Keep the native transfer implementation behind a small TypeScript interface.

For example:

```ts
interface BackgroundMultipartUploader {

  enqueuePart(input: {
    jobId: string;
    uploadId: string;
    partNumber: number;
    presignedUrl: string;
    bodyFileUri: string;
  }): Promise<{ taskId: string }>;

  pauseJob(jobId: string): Promise<void>;

  resumeJob(jobId: string): Promise<void>;

  cancelJob(jobId: string): Promise<void>;

  getTasks(): Promise<Array<{
    taskId: string;
    jobId: string;
    state: string;
    bytesSent?: number;
    expectedBytes?: number;
  }>>;
}
```

The exact interface can change during implementation.

The important thing is to keep the UI and queue orchestration in TypeScript while native code handles durable transfers.

## 14. Retry and recovery

> **Status: Implemented in Phase 3** for the foreground executor (`uploadCoordinator.ts`).
> - **Recovery on launch:** files with status `uploading` are resumed first. `POST /api/uploads` returns the existing active job (idempotent), then `reconcile` (S3 `ListParts`) yields the missing parts, and only those are enqueued.
> - **Failures:**
>   - connectivity loss pauses without counting a failure;
>   - an expired or rejected URL gets a fresh one;
>   - other errors back off exponentially;
>   - a job that ends server-side (aborted or expired) is replaced by a new job;
>   - a lost `complete` response is recovered by the backend via `HeadObject`;
>   - a file the backend doesn't know yet triggers a manifest report first.
> - **After each manifest the app adopts backend-verified state from `sync-state`:** verified files become Synced (if the size matches), and cloud-deleted files are excluded from Auto re-upload.
> - Re-attaching to native tasks after a relaunch arrives with the Phase 4 executors (`getTasks()` is already part of the interface).

The system must be designed around interruptions.

Potential problems include:

- Network disconnects.
- Application termination.
- Device reboot.
- Presigned URL expiration.
- API restart.
- S3 request failure.
- Native worker termination.

Recovery should work as follows:

1. App launches.
2. Read local SQLite queue.
3. Reattach to native background tasks where possible.
4. Query backend for current upload jobs.
5. Query S3 `ListParts` for active multipart uploads.
6. Reconcile locally known parts with S3.
7. Resume missing parts.
8. Request new presigned URLs when required.
9. Complete uploads when all parts are available.

A retry for an existing part should use the same part number. S3 replaces the previous contents for that part number.

Store ETags returned from successful uploads, but reconcile with S3 before completion.

Do not mark an upload completed until `CompleteMultipartUpload` succeeds and the resulting object is verified.

### Idempotency

- Deduplicate upload jobs on `(deviceId, fileId)`; repeated create requests return the existing active job.
- Repeated start requests must not create duplicate multipart uploads.
- Persist upload IDs before returning them to the client.
- Check `HeadObject` if completion responses are lost.
- Abort multipart uploads when explicitly cancelled.
- Configure S3 lifecycle cleanup for abandoned multipart uploads.

## 15. React web dashboard

> **Status: Devices page and device files page implemented in Phase 1** (`backend/web/`, React 19 + Vite, built into the API's `wwwroot`). Includes summary bar, stale and revoked indicators, status filters, progress bars, last-reported times, a stale-inventory warning and device revocation. Polling: devices every 10 s, device files every 5 s, paused while the tab is hidden. Deletion actions (section 17) are not implemented yet.

Build a simple React + TypeScript application.

The dashboard should provide an overview of all registered devices and their file inventories.

### Devices page

Example:

```text
-------------------------------------------------
DEVICE SYNC DASHBOARD
-------------------------------------------------

Devices

Samsung Galaxy A52
Android
Last seen: 2 minutes ago
Mode: Auto
Connectivity: Wi-Fi only

Files:
  Synced:       12
  Uploading:     2
  Waiting:      15
  Failed:        1

-----------------------------------------------

iPhone
iOS
Last seen: 5 minutes ago
Mode: Manual
Connectivity: Wi-Fi and mobile data

Files:
  Synced:       25
  Uploading:     0
  Waiting:       8
  Failed:        0

-------------------------------------------------
```

Clicking a device opens its file inventory.

### Device files page

Display:

- Filename.
- File size.
- Device presence.
- Cloud presence.
- Synchronisation status.
- Upload progress.
- Last update.
- Last error if applicable.

Example:

```text
-------------------------------------------------
DEVICE: Samsung Galaxy A52
-------------------------------------------------

File                 Size       Status

holiday.jpg          1.2 MB     ✓ Synced

video-01.mp4         200 MB     ↑ Uploading 65%

video-02.mp4          50 MB     Waiting

photo-03.jpg          3.2 MB    ✓ Synced

photo-04.jpg          4.1 MB    Waiting

-------------------------------------------------
```

For the initial one-way implementation:

- Device-only files appear as Waiting.
- Files with active multipart uploads appear as Uploading.
- Files verified in S3 appear as Synced.
- Failed transfers appear as Failed.

The dashboard should show the last reported inventory timestamp.

If a device has been offline, make it clear that its inventory may be stale.

### Dashboard polling

Use simple polling initially.

For example:

- Refresh devices every 10 seconds.
- Refresh active upload progress every 5–10 seconds.
- Avoid repeatedly refreshing completed files unnecessarily.

WebSockets or SSE can be introduced later if needed.

## 16. S3 bucket browser (optional initial feature)

The backend can also expose a basic view of S3 contents.

Useful AWS APIs:

| API | Purpose |
| --- | --- |
| `ListBuckets` | List buckets |
| `ListObjectsV2` | List completed objects |
| `ListMultipartUploads` | List incomplete uploads |
| `ListParts` | List uploaded parts |
| `HeadObject` | Verify completed objects |

This would allow a basic browser-like view:

```text
my-bucket/

  device-sync/

    device-123/

      holiday.jpg
      video-01.mp4
      video-02.mp4
```

Incomplete multipart uploads are not normal objects and won't appear in `ListObjectsV2`.

The backend must merge object listings and multipart upload listings if it wants to show both.

For the initial version, the primary dashboard should be device-centric. A full S3 file browser is optional.

## 17. File deletion

> **Status: Device-initiated deletion implemented in Phase 3** (sections 17.1–17.3, 17.5–17.7).
> - **Backend:** `POST /api/devices/{id}/files/{fileId}/deleted-locally` and `DELETE /api/devices/{id}/files/{fileId}/cloud` (`FileDeletionService`).
>   - Both abort active uploads first and are idempotent.
>   - Cloud deletion verifies the object is gone with `HeadObject` and is allowed from the device itself or the dashboard.
>   - Tombstoned files are ignored by later manifests, so they can't be resurrected.
>   - If a file's content changes (size or modification time), the backend stops treating the old cloud copy as verified.
> - **Mobile:**
>   - a single dialog per file picks Device / Cloud / Everywhere and states exactly what will be deleted;
>   - local deletions made offline are reported before the next manifest;
>   - cloud-deleted files are marked `exclude_from_auto_upload` and shown as "Device only (removed from cloud)" with an Upload button.
> - **Not implemented yet:** dashboard-initiated deletion and device commands (17.4); these are planned for Phase 5. The `CloudObject` table is still not needed: object state lives on `DeviceFile`.

Users must be able to delete files, on the device and/or in the cloud, from both the mobile app and the web dashboard.

Deletion is always an **explicit user action on specific files**. It is never inferred from a file missing in a manifest, and deleting a file in one place never automatically deletes it in the other unless the user chose that.

### 17.1 Deletion actions

| Action | Effect | Mobile app | Web dashboard |
| --- | --- | --- | --- |
| Delete from device | Removes the local file. Cloud copy is untouched. | Yes (immediate) | Yes (queued as a device command, see 17.4) |
| Delete from cloud | Removes the S3 object. Local copy is untouched. | Yes | Yes |
| Delete everywhere | Both of the above. | Yes | Yes |

- Only offer actions that apply (e.g. "Delete from cloud" only when the file is verified in S3).
- Always show a confirmation dialog stating exactly what will be deleted and where. Cloud deletion should be clearly marked as permanent (unless bucket versioning is enabled, see 17.7).
- Multi-select / bulk deletion is a nice-to-have, not required initially.

### 17.2 Deleting from the device (mobile app)

1. If the file has an active or queued upload: cancel native transfer tasks, abort the job via `POST /api/uploads/{jobId}/abort` (backend calls `AbortMultipartUpload`), and remove temporary part files.
2. Delete the file from the managed directory.
3. Mark the `LocalFile` row as a tombstone (`DeletedAt` set, `IsPresentLocally = false`) rather than removing the row immediately.
4. Report the deletion to the backend as an explicit event (`POST /api/devices/{deviceId}/files/{fileId}/deleted-locally`).
5. Backend sets `IsPresentOnDevice = false` and `DeletedOnDeviceAt` on the `DeviceFile`.

If the device is offline, the local deletion happens immediately and the deletion event is queued and sent later. The event must be idempotent.

### 17.3 Deleting from the cloud

Cloud deletes are always executed by the backend. Clients never receive delete-capable credentials or presigned `DELETE` URLs.

Backend steps for `DELETE /api/devices/{deviceId}/files/{fileId}/cloud`:

1. If an upload job is active for the file, abort the multipart upload and mark the job `cancelled`.
2. Call `DeleteObject` on the file's object key.
3. Verify with `HeadObject` (expect 404).
4. Update state: `CloudObject.IsPresentInCloud = false`, `DeviceFile.CloudDeletedAt` set, `CloudObjectKey` cleared.
5. The device learns about the cloud deletion via `sync-state` / the manifest response and updates its local status.

**A cloud deletion must not trigger re-upload.** If the device still holds the file, Auto mode would otherwise upload it again immediately. After a cloud deletion the local file is marked `ExcludeFromAutoUpload = true` and shown as "Device only (removed from cloud)". A manual Upload action clears the flag.

### 17.4 Dashboard-initiated device deletion

The backend cannot delete files on a device directly. When the dashboard user chooses "Delete from device":

1. Backend creates a pending `DeviceCommand` (`type = delete-local`).
2. The device fetches pending commands on app launch, heartbeat and manifest reporting (`GET /api/devices/{deviceId}/commands`).
3. The device executes the deletion as in 17.2 and acknowledges the command (`POST /api/devices/{deviceId}/commands/{commandId}/ack`), including success or an error.
4. The dashboard shows "Deletion pending on device" until the command is acknowledged.

Commands must be idempotent (deleting an already-deleted file succeeds). This remains consistent with the principle that the device is authoritative for its local files: the device carries out an explicit user instruction, the backend does not delete on its behalf.

### 17.5 Data model additions

**Mobile `LocalFile`**

| Field | Description |
| --- | --- |
| DeletedAt | Tombstone timestamp, nullable |
| ExcludeFromAutoUpload | Set after a cloud deletion so Auto mode does not re-upload |

**Backend `DeviceFile`**

```text
DeletedOnDeviceAt    datetime nullable
CloudDeletedAt       datetime nullable
```

**Backend `DeviceCommand`**

```text
Id                  string
DeviceId            string
DeviceFileId        string
Type                delete-local
Status              pending | completed | failed
CreatedAt           datetime
CompletedAt         datetime nullable
LastError           string nullable
```

Retain tombstones for a period (e.g. 30 days) so a late or replayed manifest does not resurrect a deleted file.

### 17.6 API endpoints

```http
POST   /api/devices/{deviceId}/files/{fileId}/deleted-locally   # device reports a local deletion

DELETE /api/devices/{deviceId}/files/{fileId}/cloud             # delete S3 object (app or dashboard)

POST   /api/devices/{deviceId}/files/{fileId}/delete-local      # dashboard requests device deletion

GET    /api/devices/{deviceId}/commands                         # device polls pending commands

POST   /api/devices/{deviceId}/commands/{commandId}/ack         # device acknowledges a command
```

### 17.7 S3 considerations

- The backend IAM policy needs `s3:DeleteObject` on the configured prefix only.
- If bucket versioning is enabled, `DeleteObject` only adds a delete marker; earlier versions remain and continue to incur storage costs. For the demo, either leave versioning disabled or add a lifecycle rule that expires non-current versions.
- Object keys must be unique per file (e.g. include the file ID) so deleting one file can never remove another file that shares a filename.

### 17.8 Relationship to two-way sync

This section covers explicit, user-initiated deletion only. Automatic deletion propagation (deleting on one side because the file disappeared on the other) remains out of scope (see 20.9). The tombstones and device commands introduced here are the foundation for that later work.

## 18. Test data generation

> **Status: In-app generator implemented in Phase 2.** The sync screen offers the six kinds in the table below (1.5 MB, 12 MB, 20 MB, 64 MB, 200 MB, 32 MB). It names them `<stem>-NN.<ext>` and writes pseudo-random bytes in 1 MiB chunks to a staging folder, then moves the file into `sync-files/test-files/` so a half-written file is never inventoried. Contents are random data with media extensions, not playable media; real media can be added with **Import** (document picker). Generation refuses to run with less than the file size plus 200 MB free. Measured on the Android emulator: 200 MB in about 15 s. FFmpeg-generated real videos remain optional.

The app should include a development-only option to generate test files.

The goal is to exercise different file sizes and upload scenarios.

Suggested test set:

| File | Approximate size | Purpose |
| --- | --- | --- |
| `image-small-01.jpg` | 0.5–2 MB | Small upload |
| `image-large-01.jpg` | 8–15 MB | Larger image |
| `clip-short-01.mp4` | 10–30 MB | Short video |
| `clip-medium-01.mp4` | 50–80 MB | Multipart upload |
| `clip-large-01.mp4` | ~200 MB | Background upload stress test |
| `binary-large-01.bin` | 20–50 MB | Arbitrary binary data |

### FFmpeg

Use FFmpeg on a development machine to generate synthetic video files.

Example:

```bash
ffmpeg \
  -f lavfi -i testsrc2=size=1280x720:rate=30 \
  -f lavfi -i sine=frequency=1000:sample_rate=44100 \
  -t 120 \
  -c:v libx264 \
  -preset veryfast \
  -b:v 12M \
  -c:a aac \
  -b:a 128k \
  -movflags +faststart \
  clip-large-01.mp4
```

The resulting size depends on duration and bitrate.

Verify the generated files using:

```bash
ls -lh
ffprobe clip-large-01.mp4
```

Other possibilities:

- Generate JPEGs using an image library.
- Bundle a few licensed sample images.
- Generate deterministic binary files using a simple script.

There is no requirement to bundle FFmpeg inside the mobile app.

Generating test assets externally is simpler.

## 19. Implementation plan

Build the application in stages.

### Phase 1 — Backend foundation

> **Status: Done (2026-11-29).** All tasks and acceptance criteria met. Verified end-to-end with `scripts/simulate-device.py` against the real bucket: a 12 MB 2-part upload completed and was verified with `HeadObject`; an in-progress upload showed 40% in the dashboard and was aborted from it.

- [x] Create ASP.NET Core API. (`backend/FileSync.Api`, .NET 10, minimal APIs)
- [x] Configure SQLite and EF Core. (EF migrations, applied on startup; WAL mode)
- [x] Implement password authentication. (dashboard cookie session + mobile device login, section 3)
- [x] Implement JWT handling. (short-lived access JWT + revocable device token + refresh)
- [x] Implement device registration. (part of `POST /api/auth/device-login`)
- [x] Implement device manifest reporting.
- [x] Implement device inventory persistence.
- [x] Implement upload job registration.
- [x] Integrate AWS SDK. (`AWSSDK.S3` behind `IObjectStorage`)
- [x] Implement multipart upload creation.
- [x] Implement presigned part URL generation.
- [x] Implement ListParts reconciliation.
- [x] Implement completion and abort.
- [x] Create basic React dashboard with login and device listing. (also device files page, status filters, revoke)
- [x] Set up backend test project (xUnit, `WebApplicationFactory`, fake S3) and dashboard tests (Vitest); add tests for auth, manifests and upload job idempotency.

**Acceptance criteria:**

- [x] Backend starts successfully.
- [x] `dotnet test` and dashboard tests pass without AWS credentials.
- [x] Authentication works.
- [x] Devices can register.
- [x] Device inventories can be submitted.
- [x] Files waiting for upload appear in the dashboard.
- [x] Upload jobs can be created.

### Phase 2 — Mobile app foundation

> **Status: Done (2026-11-29).** Development builds were built locally and run on the `Pixel_8_API_36` emulator (Android 16) and the iPhone 16 Pro simulator (iOS 18.3, Xcode 16.2).
> - Verified end to end: login with the shared password; device registration; generating 12 MB and 200 MB test files (200 MB takes about 15 s); inventory shown in the app and received by the backend as "waiting".
> - Mode and connectivity changes are reported via heartbeat and survive an app restart. The device stays signed in across restarts through its device token.
> - A file deleted on disk is marked "Missing on device" and absent in the backend after the next complete scan.
> - Sign-out revokes the device token on the backend.

- [x] Create Expo application. (Expo SDK 54, Expo Router, dev client; see section 4 for why SDK 54)
- [x] Implement login. (server URL + password; device token in secure storage)
- [x] Register device. (via `POST /api/auth/device-login`; stable UUID device ID)
- [x] Implement local SQLite. (`expo-sqlite`, versioned migrations)
- [x] Implement local file inventory. (full scan of the managed directory, diffed against SQLite)
- [x] Implement Auto / Manual controls.
- [x] Implement Wi-Fi-only / Wi-Fi-and-mobile-data setting.
- [x] Implement manifest reporting. (on login, launch, foregrounding, every 60 s while active, after generate/import, pull to refresh)
- [x] Implement file listing UI.
- [x] Implement test-file generation/import.
- [x] Set up Jest (`jest-expo`) with unit tests for settings, local inventory and API token refresh.

**Acceptance criteria:**

- [x] App authenticates.
- [x] App registers a device.
- [x] App generates test files.
- [x] Files appear in local SQLite.
- [x] Backend receives file inventory.
- [x] Dashboard shows device files, including files not yet uploaded.
- [x] Auto and Manual settings are persisted and reported.

### Phase 3 — Foreground multipart uploads

Builds the shared orchestration (section 13.1) with a JavaScript stand-in executor behind the `BackgroundMultipartUploader`-style interface. Uploads in this phase run while the app is in the foreground; the same orchestration drives the native executor in Phase 4.

> **Status: Done (2026-11-29), except the Maestro flow.** Verified on the Android 16 emulator and iOS 18.3 simulator against the real S3 bucket:
> - **200 MB upload:** 25 parts in about 1 min 40 s; objects in S3 with exact sizes; app shows ✓ Synced; backend/dashboard show synced.
> - **Network cut mid-upload:** Wi-Fi and data turned off at 38%. The app showed "Paused 88% — waiting for network". On reconnect it sent only the missing part and completed.
> - **App killed mid-upload:** force-stopped at 64%. After relaunch the same job resumed from 64% (no duplicate job) and completed.
> - **Wi-Fi only:** on mobile data a new file showed "Waiting for Wi-Fi" and no job was created; it uploaded once Wi-Fi returned. Under Wi-Fi + mobile it uploaded over mobile data.
> - **Manual mode (iOS):** files wait until Upload is tapped; Upload works.
> - **Deletion:**
>   - from cloud: S3 object gone, the file shows "Device only (removed from cloud)" and Auto mode did not re-upload it;
>   - from device: the file is gone locally and from the dashboard list, and the S3 copy is kept;
>   - everywhere: gone from device, backend list and S3.
> - **No incomplete multipart uploads were left in S3.**
>
> **Bugs found and fixed during testing:**
> - `expo-network` could report a transient "no network" during a Wi-Fi to mobile hand-over without a follow-up event. The app now re-queries 2 s after each event and polls every 15 s.
> - Android dialogs show at most 3 buttons, so "Delete everywhere" was dropped. Cancel is now implicit on Android (back / tap outside).

- [x] Implement multipart upload orchestration. (`mobile/src/lib/uploadCoordinator.ts`)
- [x] Implement the transfer executor interface and the JavaScript stand-in executor. (`transfer.ts`, `jsTransferExecutor.ts`: `expo/fetch` PUT of file byte ranges read with `FileHandle`, 3 parts in parallel)
- [x] Request upload jobs from backend.
- [x] Generate presigned URLs. (all missing parts requested up front, in batches of 100)
- [x] Upload file parts directly to S3.
- [x] Report successful part uploads. (ack; the backend re-derives durable progress from `ListParts`)
- [x] Reconcile using ListParts. (before enqueuing, after a `complete` 409, and on resume)
- [x] Implement retry logic. (network: wait without counting a failure; S3 403: fresh URL, up to 3×; other errors: exponential backoff 2 s→60 s, failed after 5 attempts; job aborted/expired server-side: new job)
- [x] Implement completion.
- [x] Update local SQLite. (migration 2: `upload_requested`, `deletion_reported`; partial-column updates so the scanner and uploader don't overwrite each other)
- [x] Update backend SQLite.
- [x] Display progress in the mobile app and dashboard. (durable progress per acknowledged part; Uploading / Paused / Waiting for Wi-Fi / Queued / Device only / Failed states)
- [x] Implement file deletion from the mobile app (device, cloud, both), including aborting in-progress uploads.
- [ ] Add unit tests for queue scheduling, recovery from `ListParts` and deletion rules; add the first Maestro happy-path flow. *(Unit tests done: 34 new mobile tests and 10 new backend tests. Maestro is not installed yet; deferred.)*

**Acceptance criteria:**

- [x] Upload a 200 MB test file.
- [x] Verify multipart upload in S3.
- [x] Interrupt network connectivity.
- [x] Resume missing parts.
- [x] Complete the upload.
- [x] Dashboard shows the completed file.
- [x] App shows Synced.
- [x] Deleting a file from the cloud removes the S3 object and does not trigger a re-upload.
- [x] Deleting a file from the device removes it locally and the dashboard reflects it.

### Phase 4 — Background uploads

Replaces the Phase 3 stand-in executor with native executors used for **all** uploads, foreground and background (section 13.1), and adds headless background runs of the orchestration.

- Implement native iOS background URLSession uploads.
- Implement Android WorkManager / foreground worker uploads.
- Use the native executors for foreground uploads too, so uploads started in the foreground continue after the app is backgrounded, closed or killed.
- Add a periodic background task (`expo-background-task`) that rescans, reports, completes finished jobs and enqueues Auto-mode uploads headlessly.
- Show OS limits in the UI (section 13.2), e.g. that transfers resume on next launch after an iOS force-quit.
- Persist native task mappings.
- Handle background completion callbacks.
- Recover tasks after application relaunch.
- Implement network constraints.
- Test Wi-Fi-only behaviour.
- Test application termination and device restart.

**Acceptance criteria:**

- Auto mode schedules uploads.
- Uploads continue when backgrounded where permitted by the OS.
- An upload started in the foreground continues after the app is closed, and an upload started in the background shows live progress when the app is opened.
- Interrupted uploads recover.
- Manual mode does not automatically start queued uploads.
- Connectivity restrictions are respected.
- Progress is reflected in the mobile app and dashboard.

### Phase 5 — Dashboard and reconciliation polish

> **Status: Done (2026-11-29).**
> - **Device deletion from the dashboard:** a `DeleteOnDeviceRequestedAt` field on the file rather than a separate command table. The device sees it in `sync-state`, deletes and tombstones the file, then reports `deleted-locally`, which completes the request. Offline devices act when they next sync; the dashboard shows "Deletion pending" meanwhile.
> - **Lifecycle status:** the backend's IAM key can't read lifecycle rules (`s3:GetLifecycleConfiguration`), so the storage page says so and points to the S3 console.
> - **Real-S3 check:** the storage page listed 0 incomplete uploads. Device deletion requested from the dashboard was carried out by the iPhone simulator on its next sync.

- [x] Add device detail page.
- [x] Add file filters.
- [x] Add upload progress. (backend reconciles active uploads with S3 every 10 s)
- [x] Add failure and retry information. (last error per file)
- [x] Add last-reported timestamps.
- [x] Add stale device indicators.
- [x] Add S3 object verification. (per-file Verify; a missing or wrong-size object un-verifies the file)
- [x] Add incomplete multipart upload visibility. (storage page; untracked uploads can be aborted)
- [x] Add lifecycle cleanup configuration. (status shown; the rule itself is set in the S3 console)
- [x] Add dashboard deletion (cloud delete, and device delete via device commands).
- [x] Add Playwright E2E tests for dashboard login, device list and file views. (`backend/web/e2e`, `npm run e2e`)

**Acceptance criteria:**

- [x] Dashboard accurately represents device inventory.
- [x] Device-only files are visible. (and cloud-only files, deleted on the device but still in S3)
- [x] Uploading files show progress.
- [x] Completed files are verified against S3.
- [x] Stale device inventories are clearly indicated.

---

## 20. Optional extension: two-way synchronisation

**Future phase.**

The initial application implements one-way synchronisation:

**Device → Cloud**

Once that is working reliably, the architecture can be extended to support two-way synchronisation:

**Device ↔ Cloud**

The intention would be to provide something similar to a synced folder.

Files can exist in one of three primary states relative to an individual device:

1. Device only.
2. Cloud only.
3. Synced (both).

Additional states represent active transfers, failures and conflicts.

### 20.0 Decisions (2026-11-29)

> **Status:** Design agreed. **2a–2d implemented** (see the progress table); 2e (device tests) pending. These decisions take precedence over the rest of section 20 where they differ.

**1. Scope: per device.**
- Each device syncs with **its own cloud area** (`device-sync/{deviceId}/…`), the key layout already in use. There is no shared library across devices.
- Other devices' areas are visible in the dashboard but not synced.
- Each device's sync state is therefore between its local files and its own cloud area.

**Sources of cloud files.** A device's area receives files from:
- the device's own uploads (restore after a local deletion or reinstall; re-download of cloud-modified files);
- **uploads from the dashboard.** The dashboard can add or replace files in a device's area from the browser, with direct-to-S3 multipart uploads using presigned URLs like the phones. The device then downloads them according to its Direction/Trigger.

Copying between devices' areas and whole-area restore onto a new phone are not planned for now.

**2. Direction and trigger are separate settings, per device.**

| Direction | Meaning |
| --- | --- |
| Upload only (today) | Device → cloud. Cloud-only files are shown but never downloaded automatically. |
| Download only | Cloud → device. Local-only files are shown but never uploaded automatically. |
| Two-way | Both directions. |

| Trigger | Meaning |
| --- | --- |
| Auto | The chosen direction(s) run by themselves. Auto + download only/two-way **downloads everything** in the device's cloud area (no selective sync initially). |
| Manual | Nothing transfers until the user taps Upload / Download / Sync (per file or all). |

- "Sync-all" = two-way + Auto; "sync-to-cloud" = upload only; "sync-to-device" = download only.
- Wi-Fi only / Wi-Fi + mobile applies to both directions.
- Disk-space checks apply before downloads, with a safety margin like the test-file generator. When space runs out, downloads pause with "Not enough space" instead of failing repeatedly.

**3. Conflicts: the user chooses, per conflict, with a remembered default.**
- **Detection:** for every file, the device stores the version it last synced: the S3 version ID, or the ETag plus size, plus the local size and mtime/checksum at that time. A side has changed if it differs from that version. A conflict is both sides changed since the last sync.
- **Never overwrite silently.** A conflicting file shows "⚠ Conflict" and nothing transfers for it until resolved.
- **Options:**
  - keep both: the cloud copy is downloaded as `name (cloud copy).ext`, and the local file uploads as a new version;
  - keep the device version: upload it, replacing the cloud version;
  - keep the cloud version: download it, replacing the local copy.
- **Default:** a device setting "When both changed: Ask (default) / Keep both / Newest wins". Newest wins compares modification times, and its choice is logged so it can be reviewed.
- **Safety net:** enable S3 versioning on the bucket, so replaced cloud versions stay recoverable (with a lifecycle rule to expire non-current versions).

**4. Deletion: always explicit, same three choices as today.**
- A deletion is never inferred from a missing file in a manifest, and never propagated automatically.
- Deleting asks, as now: **delete from device / delete from cloud / delete everywhere**. This applies in the app and the dashboard, whatever the sync direction.
- In download-only or two-way mode, a file deleted on the device only becomes **cloud-only** and is *not* re-downloaded automatically, the mirror image of today's "removed from cloud" exclusion. A file deleted in the cloud only stays on the device as **device-only** and is not re-uploaded automatically, as today.
- A file missing locally without an explicit deletion (e.g. removed by another app) is reported as missing and shown as "Missing on device". It is re-downloaded only in Auto with download only or two-way, after a complete scan.

**5. Transfers: downloads mirror uploads.**
- Downloads use presigned GET URLs issued by the backend.
- Large files download with `Range` requests in chunks, written to a temporary file, then verified (size and ETag/checksum) and moved into place.
- The native executors gain a download operation with the same background behaviour: Android WorkManager in a dataSync foreground service with the hand-off on app open (section 13.1), iOS background `URLSession` download tasks.
- Resume after interruption continues from the last verified chunk.

**6. Phases**

- **2a. Cloud inventory and states:**
  - a `CloudObject` table populated from upload completions and periodic `ListObjectsV2` of each device's prefix;
  - per-device file states (device only, cloud only, synced, newer on device, newer in cloud, conflict, uploading, downloading, failed) in the app and dashboard;
  - the Direction setting, defaulting to upload only so nothing changes for existing devices.
- **2b. Dashboard uploads and manual downloads:** upload or replace files in a device's area from the dashboard (browser multipart to S3 via presigned URLs); in the app, per-file and "Download all" downloads via presigned GETs, chunked and resumable, through the native executors with background support.
- **2c. Auto download:** download only and two-way + Auto download everything missing locally, with the disk-space checks.
- **2d. Changes and conflicts:**
  - last-synced version tracking;
  - re-upload of locally modified files and re-download of cloud-modified files;
  - conflict detection and resolution (Ask / Keep both / Newest wins);
  - S3 versioning.
- **2e. Tests:**
  - unit tests for state derivation and conflict rules;
  - integration tests for download URLs and cloud inventory;
  - emulator/simulator end-to-end tests for background downloads and conflicts.

### 20.1 File states and visual representation

The app should use icons and colours to make synchronisation state immediately obvious.

| State | Icon | Colour | Description |
| --- | --- | --- | --- |
| Device only | Smartphone + upload arrow | Blue | File exists locally but not in cloud |
| Cloud only | Cloud + download arrow | Purple | File exists in cloud but not locally |
| Synced | Check circle | Green | Matching file exists in both places |
| Uploading | Upload arrow / spinner | Blue | Upload in progress |
| Downloading | Download arrow / spinner | Purple | Download in progress |
| Conflict | Alert triangle | Amber | Local and cloud versions differ |
| Failed | Alert circle | Red | Transfer failed |

Do not rely on colour alone. Always include an icon and/or descriptive status text.

### 20.2 How the backend determines file state

The backend maintains:

- Cloud object inventory.
- Device-reported file inventory.
- Per-device synchronisation state.

For each device, compare its local inventory with the cloud inventory.

Example:

| File | Device | Cloud | Result |
| --- | --- | --- | --- |
| `photo1.jpg` | Yes | Yes | Synced |
| `photo2.jpg` | Yes | No | Device only |
| `photo3.jpg` | No | Yes | Cloud only |
| `photo4.jpg` | No | No | Not present |

The backend can calculate this relationship and expose it to both the app and dashboard.

However, **the backend should not force a device to upload or download anything.**

Each device decides what it wants to synchronise based on:

- Its own Auto / Manual setting.
- Its connectivity policy.
- Local storage availability.
- User actions.
- Current transfer state.

The backend maintains the shared inventory and coordination information.

The device remains authoritative about its own local file presence and transfer policy.

### 20.3 Manual mode

In Manual mode:

- Device-only files show an Upload button.
- Cloud-only files show a Download button.
- Synced files show a completed status.
- No transfers start automatically.

The user explicitly chooses which files to upload or download.

### 20.4 Auto mode

In Auto mode:

- Device-only files are automatically queued for upload.
- Cloud-only files are automatically queued for download.
- Both upload and download operations run in the background where permitted.
- Both respect the connectivity policy.
- Interrupted transfers are resumed.
- The backend is updated as the device reports state changes.

The same Auto / Manual and Wi-Fi-only / Wi-Fi-and-mobile-data settings should control both directions.

### 20.5 Mobile UI example

The file list should include cloud-only files, even though their contents are not yet stored locally.

For example:

```text
---------------------------------------
           SYNCED FOLDER
---------------------------------------

Mode: AUTO
Connectivity: Wi-Fi only

---------------------------------------

holiday.jpg
1.2 MB
[✓ Synced]

video.mp4
200 MB
[↑ Uploading 65%]

photo-new.jpg
3.2 MB
[📱 Device only]

document.pdf
5.4 MB
[☁ Cloud only]

archive.zip
80 MB
[↓ Downloading 25%]

---------------------------------------
```

Cloud-only files should be represented as virtual entries.

They must not be considered locally present until the download has completed and the file has been verified.

### 20.6 Additional backend state

Extend the backend schema to support cloud inventory and per-device sync state.

**CloudObject**

```text
Id
Bucket
ObjectKey
VersionId

SizeBytes
MimeType
ChecksumSha256

LastModifiedAt
LastSeenAt

IsPresentInCloud
```

**DeviceFile**

The existing DeviceFile table should contain:

```text
DeviceId
FileId
RelativePath

IsPresentOnDevice
DeviceStatus

LastReportedAt
ChecksumSha256
SizeBytes
```

Device presence must be tracked per device.

For example, one phone may have downloaded a file while another has not.

Do not put a single global `IsOnDevice` flag on CloudObject.

**TransferJob**

Extend the existing transfer job:

```text
Id
DeviceId
FileId

Direction
  upload | download

ObjectKey
ObjectVersionId

SizeBytes
ChecksumSha256

Status
RetryCount
LastError

S3UploadId

CreatedAt
UpdatedAt
CompletedAt
```

### 20.7 Download implementation

S3 supports HTTP Range requests for downloading objects.

This makes resumable downloads relatively straightforward.

The app should:

1. Request a download job from the backend.
2. Retrieve the object metadata and expected size.
3. Download the file into a temporary location.
4. Resume from the last downloaded byte offset using HTTP Range requests.
5. Persist download progress and metadata.
6. Verify the completed file size and checksum.
7. Move the completed file into the synced folder.
8. Update local SQLite.
9. Report the updated device manifest to the backend.

If the application is interrupted, retain the partial file and resume only if the remote object version/ETag still matches.

Otherwise, restart the download to avoid combining bytes from different object versions.

#### iOS downloads

Use:

`URLSessionDownloadTask`

with a background URLSession configuration.

Persist task IDs and temporary-file information so downloads can be recovered after relaunch.

#### Android downloads

Use WorkManager with a foreground worker for long-running downloads.

Write to a temporary file and use Range requests to resume interrupted transfers.

Both platforms must obey the connectivity policy.

### 20.8 Cloud inventory

The backend needs to know what exists in S3 independently of what individual devices report.

For the initial implementation of two-way sync, periodically use:

`ListObjectsV2`

to populate the CloudObject table.

Later, S3 event notifications (for example through SQS) could be used to update the inventory more efficiently, with periodic full reconciliation as a safety net.

S3 object keys are flat strings. Folder structures are represented through prefixes.

Define a consistent mapping between local relative paths and S3 object keys.

### 20.9 Conflict handling

Two-way synchronisation introduces additional complexity.

For example:

- A file is modified locally.
- The cloud version is also modified.
- Both versions now differ.

The system needs a conflict resolution strategy.

For the first implementation, avoid silently overwriting files.

A reasonable initial approach is to preserve both versions using conflict-suffixed filenames.

Also consider:

- File renames.
- File deletions.
- Cloud deletion propagation.
- S3 versioning.
- Duplicate filenames.
- Storage limits on mobile devices.
- Selective synchronisation.

**Do not implement automatic deletion propagation initially.**

Explicit, user-initiated deletion of individual files on the device or in the cloud is in scope from the start (section 17). What is deferred is automatic propagation, where a deletion on one side is mirrored to the other.

A missing file in a partial manifest must not be interpreted as an intentional deletion.

Use explicit deletion events and tombstones in a later iteration.

### 20.10 Suggested two-way implementation phases

1. Implement cloud object inventory.
2. Compare cloud inventory with each device's latest complete manifest.
3. Display Device only / Cloud only / Synced states.
4. Add manual downloads.
5. Implement resumable Range-based downloads.
6. Add native background download support.
7. Enable automatic downloads in Auto mode.
8. Add conflict handling and versioning.
9. Add deletion and rename semantics.
10. Eventually support selective synced folders.

---

## 21. Failure scenarios and testing

### 21.1 Failure scenarios

The following scenarios should be tested.

| Scenario | Expected behaviour |
| --- | --- |
| App backgrounded during upload | Native transfer continues where permitted |
| App force-quit | Recover/reconcile on next launch |
| Device loses connectivity | Pause or retry |
| Wi-Fi changes to mobile data | Respect connectivity preference |
| Presigned URL expires | Request a new URL |
| Part upload succeeds but response is lost | Reconcile using ListParts |
| Backend restarts | Recover jobs from SQLite |
| Device reboots | Recover persistent queue |
| User switches Auto to Manual | Stop scheduling new transfers |
| User taps Upload repeatedly | Avoid duplicate jobs |
| S3 multipart upload expires/aborts | Mark job appropriately and restart if needed |
| Local file deleted | Update device inventory |
| User deletes file while it is uploading | Abort multipart upload, clean temp parts, no orphaned S3 parts |
| User deletes file from cloud in Auto mode | Object removed; device does not re-upload it |
| Dashboard requests device deletion while device offline | Command stays pending; executed and acknowledged on next contact |
| Deletion event sent twice | Idempotent; no error, no duplicate state |
| Old manifest arrives after a deletion | Tombstone prevents the file being resurrected |
| Device goes offline | Preserve last reported inventory |
| Insufficient local storage | Report failure without corrupting files |
| iOS defers background transfer | Show queued/deferred state |
| Android worker is stopped | Retry/reconcile safely |

For every recovery scenario, verify that the app does not incorrectly report missing bytes as uploaded.

Many of these scenarios (background execution, force-quit, reboot, OS deferral) are only realistically testable by hand on emulators and real devices. Keep a short manual test checklist based on this table and run it before each phase is signed off.

### 21.2 Automated tests

> **Status (after Phase 3):** All of these pass without AWS credentials.
> - **Backend:** 81 unit and integration tests, including deletion, tombstones and outdated cloud copies.
> - **Dashboard:** 19 component tests.
> - **Mobile:** 82 Jest tests. Phase 2 tests cover inventory, manifest, policy, settings, API token refresh and the sync engine. Phase 3 added:
>   - the upload coordinator against a fake backend/S3: happy path, resume from `ListParts`, Wi-Fi gating, pausing when connectivity is lost or on switching to Manual, expired URLs, backoff to failure, missing parts at completion, server-side job ended, report-before-upload, ordering;
>   - the stand-in executor: byte ranges, concurrency, failure classification, cancellation;
>   - deletion rules.
> - **Not done yet:** the optional real-S3 smoke test (to write under `device-sync/_test/`), Playwright E2E (Phase 5) and Maestro flows (deferred from Phase 3; Maestro is not installed).

The project should include a basic, fast automated test suite. The aim is not full coverage, but to protect the core logic (auth, idempotency, state transitions, deletion rules) and the main happy paths so regressions are caught early. Tests are written alongside each phase, not at the end.

#### Backend (`backend/`) — xUnit

**Unit tests** for pure logic:

- Object key derivation (`{prefix}{deviceId}/{fileId}/{filename}`), including rejecting path traversal and keys outside the prefix.
- Part size / part count calculation, including files smaller than one part and the 5 MiB minimum.
- Progress calculation from a `ListParts` result.
- Manifest merge rules: upserts, incomplete manifests never mark files absent, tombstones are not resurrected.
- Status transitions for upload jobs and device commands.

**Integration tests** using `WebApplicationFactory` with a temporary SQLite database and a **fake S3 implementation** behind an `IObjectStorage` interface (no AWS calls):

- Login: correct password succeeds, wrong password fails, rate limiting triggers.
- Protected endpoints return 401 without a valid session or token; revoked device tokens are rejected on refresh.
- Device login registers a device; repeated login updates it rather than duplicating it.
- Manifest submission is idempotent.
- Creating an upload job twice for the same file returns the same job.
- Start → presigned URLs → complete flow updates job and file state.
- Cloud deletion aborts an active upload and marks the file; device delete commands are created, fetched and acknowledged.

**Optional S3 smoke test** (skipped by default, enabled with an environment variable): runs a small real multipart upload, completion and deletion against the real bucket under a `test/` prefix.

#### Dashboard (`backend/web/`) — Vitest + React Testing Library

- Login form: error shown on failure, redirect on success.
- Device list and device files page render the expected statuses from mocked API responses (Waiting, Uploading %, Synced, Failed, stale device indicator).
- Delete actions show a confirmation and call the correct endpoint.

#### Mobile (`mobile/`) — Jest (`jest-expo`)

Keep the sync logic in plain TypeScript modules separate from UI and native code so it can be unit tested with the native uploader and network state mocked:

- Queue scheduling respects Auto / Manual and Wi-Fi-only / Wi-Fi-and-mobile-data.
- Switching Auto → Manual stops new uploads from being scheduled.
- Files marked `ExcludeFromAutoUpload` are not auto-uploaded.
- Recovery: given local queue state and a `ListParts` result, only missing parts are re-uploaded.
- Local deletion cancels transfers and creates a tombstone.
- API client refreshes the access token using the device token on 401.

#### End-to-end tests

- **Dashboard E2E (Playwright):** start the backend with the fake S3 implementation and a seeded database, then test login, viewing devices and files, and logout.
- **Mobile E2E (Maestro, on Android emulator and iOS simulator):** a small number of flows against a locally running backend: log in, generate a test file, see it listed, upload it in Manual mode and see it reach Synced (real S3 bucket, `test/` prefix), then delete it.

Mobile E2E tests are slower and need emulators, so they are run manually or before releases rather than on every change.

#### Running tests

Each part of the project should have a single command to run its tests (e.g. `dotnet test` in `backend/`, `npm test` in `backend/web/` and `mobile/`), documented in the project's `AGENTS.md` / README. Unit and backend integration tests must not require AWS credentials or a running emulator.

## 22. Security and operational requirements

- Require HTTPS outside local development.
- Never expose AWS credentials to the mobile app or browser.
- Use presigned URLs for individual multipart parts.
- Restrict S3 access to the configured bucket and prefix.
- Validate object keys and part numbers on the backend.
- Limit maximum file size.
- Limit multipart part count.
- Limit concurrent uploads.
- Avoid logging presigned URLs.
- Configure S3 lifecycle cleanup for incomplete multipart uploads.
- Use server-controlled object key prefixes.
- Enable encryption at rest.
- Use least-privilege IAM permissions.
- Add API rate limiting.
- Do not trust device-reported upload completion without verifying S3.
- Do not infer device file deletion from an incomplete inventory report.
- Only the backend may delete S3 objects; never issue presigned DELETE URLs to clients.

## 23. Definition of done

The initial one-way implementation is complete when:

**Backend**

- ASP.NET Core API runs successfully.
- Password authentication works using environment configuration.
- SQLite stores devices, device inventories and upload jobs.
- Device manifests can be submitted and queried.
- S3 multipart uploads can be created and completed.
- Presigned URLs are generated securely.
- Multipart progress can be reconciled against S3.
- Completed objects are verified.

**Mobile**

- Expo app works on Android and iOS.
- Login is required.
- Device registration works.
- Local SQLite persists inventory and queues.
- Test files can be generated.
- Auto and Manual modes work.
- Wi-Fi-only and Wi-Fi-and-mobile-data settings work.
- Files are reported to the backend.
- Multipart uploads work.
- Progress is visible.
- Background transfers are implemented using native platform facilities.
- Interrupted transfers can recover.
- Files can be deleted from the device, the cloud, or both.

**Dashboard**

- Login is required.
- Devices are listed.
- Device metadata is displayed.
- Device file inventories are displayed.
- Files waiting for upload are visible.
- Active uploads show progress.
- Completed uploads are visible.
- Failed uploads are identifiable.
- Last inventory report is displayed.
- Stale device information is clearly identified.
- Files can be deleted from the cloud, and device deletions can be requested and tracked.

**Future two-way extension**

- Cloud inventory is maintained.
- Device-only and cloud-only files are identified.
- Synced files are identified.
- Manual uploads and downloads work.
- Automatic uploads and downloads work.
- Background downloads work.
- Connectivity restrictions apply to both directions.
- Conflicts and deletion semantics are defined.

**Testing**

- Backend unit and integration tests pass without AWS credentials (section 21.2).
- Dashboard component tests and the Playwright login/device-list E2E test pass.
- Mobile sync-logic unit tests pass.
- Maestro happy-path flow (login → generate → upload → synced → delete) passes on at least one Android emulator and one iOS simulator.
- The manual failure-scenario checklist (section 21.1) has been run.

---

## 24. Project layout, local development and deployment

### 24.1 Repository layout

```text
filesync/
  s3-device-file-sync-design.md
  backend/                 ASP.NET Core API (C#)
    web/                   React + TypeScript dashboard (Vite), built into the API's wwwroot
  mobile/                  React Native / Expo app (TypeScript + native Swift/Kotlin modules)
```

The dashboard is built as static files and served by the ASP.NET Core backend from the same origin as the API. This means:

- a single process and a single port in production;
- the dashboard's session cookie works without any cross-origin (CORS) setup;
- in development, the Vite dev server proxies `/api` to the local backend.

### 24.2 Local development

> **Status (Phase 1):** Working. Commands:
>
> ```bash
> cd backend && dotnet run --project FileSync.Api        # API + built dashboard on http://localhost:5080 (reads backend/.env)
> cd backend/web && npm run build                        # build dashboard into FileSync.Api/wwwroot
> cd backend/web && npm run dev                          # dashboard dev server on :5173, proxies /api to :5080
> cd backend && dotnet test                              # backend tests (no AWS needed)
> cd backend/web && npm test                             # dashboard tests
> cd backend && dotnet ef migrations add <Name> --project FileSync.Api -o Data/Migrations
> python3 backend/scripts/simulate-device.py --password '<APP_PASSWORD>' --files 2 --size-mb 12   # fake device, real S3
> ```
>
> The local database is `backend/data/sync.db` (gitignored). Extra optional settings: `PART_SIZE_BYTES`, `MAX_FILE_SIZE_BYTES` (default 5 GiB), `STALE_DEVICE_MINUTES` (default 15) and `LOGIN_RATE_LIMIT_PER_MINUTE` (default 10).
>
> **Mobile (Phase 2):**
>
> ```bash
> emulator -avd Pixel_8_API_36 &                         # Android emulator
> cd mobile && npx expo run:android                      # build + install the Android dev build (first build ~8 min)
> cd mobile && npx expo run:ios --device "iPhone 16 Pro" # build + install the iOS dev build
> cd mobile && npx expo start --dev-client               # Metro bundler for already-installed dev builds
> cd mobile && npm test && npm run typecheck && npm run lint
> ```
>
> The backend listens on `http://*:5080` (IPv4 and IPv6) in development, because the iOS simulator may resolve `localhost` to `::1`.

- Backend listens on `http://*:5080` in development (port configurable) using a local `.env`, so emulators and physical devices on the LAN can reach it.
- The mobile app's API base URL is configuration, never hard-coded:

| Client | Backend URL |
| --- | --- |
| iOS simulator | `http://localhost:5080` |
| Android emulator | `http://10.0.2.2:5080` |
| Physical device on the same Wi-Fi | `http://<mac-lan-ip>:5080` |
| Production | `https://<hetzner-ip>` |

- Plain HTTP is allowed only in development builds. Android needs cleartext traffic enabled for debug builds only. iOS needs an App Transport Security exception (`NSAllowsLocalNetworking`, or a dev-only arbitrary-loads exception for LAN IPs).
- Uploads go directly from the device or emulator to S3 over HTTPS, so emulators need normal internet access. Local development uses the real S3 bucket.

### 24.3 Production hosting (Hetzner)

The backend runs on a Hetzner Linux server reachable by **IP address only (no domain)**.

```text
Internet ──HTTPS :443──> Caddy (TLS, reverse proxy) ──HTTP 127.0.0.1:5080──> ASP.NET Core API (+ dashboard)
                                                                                  │
                                                                                  └── SQLite file on local disk
```

- **TLS without a domain.** Let's Encrypt issues publicly trusted certificates for IP addresses (generally available since January 2026). They require the `shortlived` profile (about 6 days validity) and HTTP-01 or TLS-ALPN-01 validation. Caddy obtains and renews them automatically:

  ```caddyfile
  <hetzner-ip> {
    tls {
      issuer acme {
        profile shortlived
      }
    }
    reverse_proxy 127.0.0.1:5080
  }
  ```

  Use a recent Caddy release (IP-certificate issuance via profiles was fixed during 2026). Ports 80 and 443 must be open for validation and renewal. Because certificates only last about 6 days, renewal must be fully automatic; monitor certificate expiry.
- **Fallback** if IP certificates cause problems: use a free wildcard-DNS hostname such as `<ip-with-dashes>.sslip.io` with a normal Let's Encrypt certificate. A custom domain can be added later without changing the architecture.
- The API binds to `127.0.0.1` only; Caddy is the only public entry point. Firewall: allow 22, 80 and 443 only.
- Run the API as a `systemd` service under a dedicated non-root user. Publish with `dotnet publish` (framework-dependent, or self-contained so the server needs no .NET runtime).
- Secrets go in an environment file readable only by the service user (e.g. `/etc/filesync/filesync.env`), never in the repository.
- SQLite lives on local disk (e.g. `/var/lib/filesync/sync.db`) in WAL mode, with a scheduled backup (e.g. a nightly `sqlite3 .backup` copied off-box).
- ASP.NET Core must be configured for forwarded headers from Caddy so it knows requests arrived over HTTPS (needed for `Secure` cookies and correct scheme).

### 24.4 AWS setup

- One S3 bucket with all public access blocked and default encryption (SSE-S3) enabled.
- Versioning disabled for the demo (see 17.7).
- Lifecycle rule: abort incomplete multipart uploads after 1–3 days.
- Dedicated IAM user for the backend with an access key, limited to the bucket and `S3_PREFIX`:
  - `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload`, `s3:ListMultipartUploadParts` on `arn:aws:s3:::<bucket>/<prefix>*`
  - `s3:ListBucket`, `s3:ListBucketMultipartUploads` on `arn:aws:s3:::<bucket>`, conditioned on the prefix.
- Long-term IAM user credentials (rather than temporary credentials) are used so presigned URLs can be valid for up to 7 days (see section 3).
- S3 CORS is not needed for native mobile uploads. It is only needed if the dashboard later downloads or previews objects directly from S3.

### 24.5 Source control

- The whole project (`backend/`, `backend/web/`, `mobile/`, this design document) lives in a single Git repository rooted at `filesync/`, default branch `main`.
- Commit in small, logical steps as work progresses (e.g. per feature or phase milestone), with tests passing.
- Commit messages are short and descriptive, focusing on why the change was made.
- **Commit messages must not contain tool or AI attribution of any kind**: no `Co-Authored-By:` trailers, no "Generated with ..." lines, no other suffixes.
- Secrets never enter the repository: `.env` files, local databases and build output are gitignored; only `.env.example` templates are committed.

---

## 25. Key architectural decisions

To summarise the important decisions:

1. **SQLite on both mobile and backend.** Mobile SQLite stores the local inventory and durable queue. Backend SQLite stores the central device inventory, reported file states and transfer jobs.
2. **Device inventory reporting is essential.** The mobile app must tell the backend what files it has, including files that have never been uploaded.
3. **S3 is authoritative for cloud data.** Use S3 to verify completed objects and accepted multipart parts. Don't maintain a duplicate authoritative part ledger.
4. **Uploads go directly to S3.** The backend controls the multipart lifecycle and issues presigned URLs, but does not proxy large file contents.
5. **Use native background transfers.** iOS background URLSession and Android WorkManager/foreground execution are required for reliable background behaviour.
6. **Auto and Manual are independent of connectivity.** Auto schedules transfers automatically; Manual requires user action. Wi-Fi-only and Wi-Fi-and-mobile-data control which networks may be used.
7. **The backend maintains shared state, not device authority.** It stores each device's last-reported inventory, but the device decides what it actually has and whether to upload or download.
8. **Start with one-way sync.** Get reliable device-to-cloud uploads working before introducing downloads, conflicts, deletions and full synced-folder semantics.
9. **Design for recovery.** Every transfer must survive network interruptions, application restarts and background execution constraints.
10. **Keep the initial implementation deliberately small.** One bucket, one shared password, a handful of devices, generated test files and a straightforward dashboard.
11. **Password at the door, device tokens for the long haul.** Both clients require the shared password. The dashboard then uses a same-origin session cookie; the mobile app uses a revocable per-device token so background uploads keep working without storing the password.
12. **Explicit deletion only.** Users can delete files on the device, in the cloud, or both, but deletions are never inferred or propagated automatically.
13. **One deployable backend.** The API serves the dashboard, runs behind Caddy on a Hetzner box addressed by IP, and uses a Let's Encrypt IP certificate for HTTPS.

**The overall objective:** a simple but properly engineered file synchronisation system, where devices maintain their own durable queues, the backend maintains a central inventory, and S3 stores the actual cloud files. The same architecture can then evolve naturally into a two-way synced-folder system.
