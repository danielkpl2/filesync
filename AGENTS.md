# AGENTS.md

Design spec: `s3-device-file-sync-design.md` (source of truth for requirements). Record implementation progress in it as you go: the "Implementation progress" table at the top, `> **Status:**` notes under the relevant sections, and checkboxes in the phase lists (section 19).

## Layout

- `backend/` — ASP.NET Core API, .NET 10 (LTS). Secrets in `backend/.env` (gitignored); template in `backend/.env.example`.
  - SDK pinned to 10.0.x via `backend/global.json` (the machine also has .NET 11 installed as a Homebrew dependency of `dotnet-sdk@10`). Run `dotnet` commands from inside `backend/`; projects target `net10.0`.
  - `FileSync.Api/` — minimal APIs grouped by feature (`Auth/`, `Devices/`, `Uploads/`, `Storage/`, `Data/`). S3 access only through `IObjectStorage`.
  - `FileSync.Api.Tests/` — xUnit; integration tests use `TestApp` (WebApplicationFactory + temp SQLite + `InMemoryObjectStorage`).
  - `scripts/simulate-device.py` — fake device (stdlib Python) for testing against a running backend and real S3.
- `backend/web/` — React + TypeScript dashboard (Vite, Vitest). `npm run build` outputs to `backend/FileSync.Api/wwwroot` (gitignored).
- `mobile/` — React Native / Expo app (not started yet).

## Commands

```bash
cd backend && dotnet build && dotnet test
cd backend && dotnet run --project FileSync.Api            # http://localhost:5080
cd backend && dotnet ef migrations add <Name> --project FileSync.Api -o Data/Migrations
cd backend/web && npm run typecheck && npm test && npm run build
```

## Toolchain (this machine)

- macOS 15.3.1 (no macOS upgrade planned), Xcode 16.2, iOS 18.3 simulator runtime (iPhone 16 family). This is why the mobile app uses Expo SDK 57 (RN 0.86, min Xcode 16.1); SDK 58+ needs Xcode 26.4 / macOS Tahoe.
- Android SDK at `~/Library/Android/sdk` with cmdline-tools (`cmdline-tools/latest/bin/sdkmanager`, `avdmanager`), emulator 37.3, platform-tools 37.0. Emulator AVD: `Pixel_8_API_36` (Android 16, Google APIs, 4 GB RAM). Start with `emulator -avd Pixel_8_API_36`.
- Java 17 (Zulu) via `JAVA_HOME`. Node 26.

## Dependencies

- Pin exact versions. Prefer releases published at least 7 days ago (check with `npm view <pkg> time` / NuGet registration API).

## Git

- Commit messages: short, descriptive. NEVER add `Co-Authored-By:` trailers, "Generated with ..." lines, or any other tool/AI attribution.
- Never commit `.env` files or local databases.

## AWS

- IAM user `filesync`, bucket `filesync-backend-s3` (us-east-1), prefix `device-sync/`.
- The IAM policy only allows listing within the prefix, so `HeadBucket` returns 403 by design; don't use it for health checks.
- Real-S3 smoke tests must write under `device-sync/_test/`. Clean up any test objects/uploads you create.
