This is an Expo/React Native mobile application. Prioritize mobile-first patterns, performance, and cross-platform compatibility.

## Expo has changed — do not trust your training data

Expo ships breaking changes every SDK release. APIs you remember are likely renamed, moved, or removed. Before writing any code that touches an Expo, EAS, or React Native API:

1. Read the major version of the `expo` package in `package.json`.
2. Fetch the matching versioned docs: `https://docs.expo.dev/versions/v<major>.0.0/`
3. For anything else, fetch https://docs.expo.dev/llms.txt — an index of all Expo docs with corrections to common LLM misconceptions. Follow its links to the specific page you need; never answer from memory.

## Commands

Use `bunx` instead of `npx` if the project uses bun (`bun.lock` present).

```bash
npx expo install <package>  # ALWAYS use instead of npm/yarn/pnpm/bun add — resolves SDK-compatible versions
npx expo start              # start the dev server
npx expo lint               # lint
npx tsc --noEmit            # typecheck
npx expo-doctor             # diagnose dependency and config issues
npx expo install --fix      # fix incompatible package versions
```

Run lint and typecheck before declaring any task done.

## Navigation & Routing

- Use **Expo Router** for all navigation. Routes live in `src/app/` — every file there is a screen, `_layout.tsx` files define navigators. Keep non-route code (components, hooks, utils) outside `src/app/`.
- Import `Link`, `router`, and `useLocalSearchParams` from `expo-router`.
- Docs: https://docs.expo.dev/router/introduction.md

## Building with EAS

Use EAS to build, sign, and submit the app in the cloud (`eas build`, `eas submit`) and to ship over-the-air updates (`eas update`) — no local Xcode or Android Studio required. Run EAS CLI as `bunx eas-cli <command>` in Bun projects, or `npx eas-cli@latest <command>` otherwise; substitute that for bare `eas` in docs examples.
Docs: https://docs.expo.dev/eas/index.md

## Rules

- If `ios/` and `android/` directories do not exist, they are generated (Continuous Native Generation). Never create or edit them by hand — configure native behavior in `app.json` and config plugins.
- Expo Go only includes its bundled native modules. After adding a library with native code, the app needs a development build: `npx expo run:ios|android` locally, or `eas build --profile development`.
- Prefer recommended Expo modules over third-party libraries, and check your available skills before adding dependencies. Docs: https://docs.expo.dev/versions/latest/index.md

## This project

- Expo **SDK 54** (pinned `expo@54.0.38`), chosen because this Mac runs Xcode 16.2 (see root `AGENTS.md`). The versioned docs URL for v54 redirects to the latest SDK, so verify APIs against `node_modules/<pkg>/build/*.d.ts`.
- App config is `app.config.ts` (not `app.json`). Non-production builds allow cleartext HTTP to a local backend; `APP_VARIANT=production` disables it.
- Keep sync logic in plain TypeScript in `src/lib/` with injected dependencies so it is unit-testable with Jest (`npm test`); screens in `src/app/` stay thin and use `useApp()` from `src/state/AppProvider.tsx`.
- Don't put inline `<Stack.Screen options={...}>` with function-valued options inside screens that re-render frequently; it caused a "Maximum update depth exceeded" loop. Configure header options in `src/app/_layout.tsx`.
- Default backend URL: `http://10.0.2.2:5080` (Android emulator) / `http://localhost:5080` (iOS simulator); override with `EXPO_PUBLIC_API_URL` or on the login screen.
- Run `npm run typecheck && npm test && npm run lint` before declaring work done.
