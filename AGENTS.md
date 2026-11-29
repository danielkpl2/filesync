# AGENTS.md

Design spec: `s3-device-file-sync-design.md` (source of truth for requirements).

## Layout

- `backend/` — ASP.NET Core API, .NET 10 (LTS). Secrets in `backend/.env` (gitignored); template in `backend/.env.example`.
  - SDK pinned to 10.0.x via `backend/global.json` (the machine also has .NET 11 installed as a Homebrew dependency of `dotnet-sdk@10`). Run `dotnet` commands from inside `backend/`; projects target `net10.0`.
- `backend/web/` — React + TypeScript dashboard, served by the backend.
- `mobile/` — React Native / Expo app.

## Git

- Commit messages: short, descriptive. NEVER add `Co-Authored-By:` trailers, "Generated with ..." lines, or any other tool/AI attribution.
- Never commit `.env` files or local databases.

## AWS

- IAM user `filesync`, bucket `filesync-backend-s3` (us-east-1), prefix `device-sync/`.
- The IAM policy only allows listing within the prefix, so `HeadBucket` returns 403 by design; don't use it for health checks.
- Real-S3 smoke tests must write under `device-sync/_test/`.
