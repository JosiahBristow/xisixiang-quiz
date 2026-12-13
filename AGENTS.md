# AGENTS.md

Chinese quiz SPA (Vue 3 + Vite, hash routing) with a generated question bank and optional Supabase backend. Detailed user-facing docs are in `README.md` (Chinese).

## Commands

- `npm install`
- `npm run dev` — `predev` runs `npm run parse`; Vite serves on `:5173`
- `npm run build` — `prebuild` runs parse; output to `dist/`
- `npm run preview`
- `npx vue-tsc --noEmit` — the only typecheck. `npm run build` does **not** typecheck.
- `npm run parse` — regenerate `src/data/questions.json` from the Word bank

There is no test runner, linter, formatter, or pre-commit hook. CI (`.github/workflows/deploy.yml`) only runs `npm ci` + `npm run build` on Node 22 and deploys `dist/` on pushes to `main`.

## Question pipeline (read before changing content)

- Source of truth is `习思想题库更新版/*.docx`; `src/data/questions.json` is generated **and committed**. Never hand-edit the JSON — edit the docx or `scripts/parse-bank.mjs`, then run `npm run parse`.
- Parser format per block: a tag line such as `[多选题][难度2][认知目标# xxx]`, stem ending in `（AB）`, then options `A. …`. Chapter order/title come from the docx filename (Chinese numerals; 导论 = 0). Keep names like `第X章 … 题库.docx`.
- Question IDs are `q{chapterOrder}-{sequence}` and are persisted in attempts, favorites, and Supabase rows. Inserting/deleting/reordering questions renumbers later IDs and orphans user progress; prefer appending or plan a data migration.
- Parse prints anomalies with chapter/question numbers. Treat them as real data errors, not noise.
- Current bank: 18 chapters / 485 questions (249 single, 236 multi).

## Architecture

- `src/views/` — route screens; `src/stores/` — module-level reactive singletons (no Pinia), imported directly; `src/lib/` — domain helpers.
- Questions are imported statically (`src/lib/bank.ts`); no runtime question API. Answer checking is client-side.
- `createWebHashHistory()` plus `base: './'` are deliberate for GitHub Pages. Do not switch to history mode or an absolute base without changing deployment.

## Progress and sync invariants

- `qz.attempts.v1` is an append-only attempt log (except the explicit reset action). Progress, accuracy, wrong book, points, and badges all derive from the **latest** attempt per question. Use `recordAttempt` / `recordAttempts`; never rewrite history.
- Every attempts mutation must dispatch `window` event `qz:attempts-changed` (auth: `qz:auth-changed`). Sync and reactive stats listen for these; skipping the event leaves UI/cloud stale.
- Supabase is optional: `src/lib/supabase.ts` exports `null` without env vars, and the site must remain fully usable offline. Local storage is authoritative; cloud sync merges by attempt uuid (`qz.sync.watermark.v1` prevents re-pulls).
- Other persisted keys use the `qz.*` prefix (`qz.settings.v1`, `qz.favorites.v1`, `qz.test.session.v2`). Keep version suffixes when changing schemas.

## Database / Supabase

- SQL in `supabase/migrations/` is applied **manually**, in order, via the Supabase SQL Editor; neither dev nor build runs it. `0003` does not exist; add new migrations after `0012`.
- Keep migrations idempotent (`create table if not exists`, `create or replace function`).
- The reward catalog is duplicated: `src/lib/rewards.ts` must stay in sync with the `reward_items` seeds in `0007_rewards.sql` (themes/badges) and `0011_layouts.sql` (layouts).
- Admin access is a hardcoded email in `public.is_admin()` (`0009_board.sql`); change only that function.
- Frontend uses the anon key only. Access control belongs in RLS/RPC; never introduce a `service_role` key.
- `.env` is ignored; configure `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` from `.env.example`. These are public build-time values, supplied as GitHub Actions **variables** in production.

## UI conventions

- UI copy, comments, and docs are Chinese; there is no i18n layer.
- Themes/layouts are applied as `data-theme` / `data-layout` on `<html>` and styled with CSS variables in `src/styles/themes.css` and `layouts.css`. Use existing variables instead of hardcoded colors.
- Paid themes/layouts are gated through `src/stores/rewards.ts`; do not expose them unconditionally.
- Match existing style: `<script setup lang="ts">`, scoped styles, 2 spaces, single quotes, no semicolons.

## Feature quirks

- PK uses single-choice questions only and a seeded shuffle so both clients get the same order; option shuffling must stay disabled there. Last question scores ×2.
- `settings.skipCorrect` defaults on and applies everywhere except the wrong-book (`/quiz/wrong`) and favorites (`/quiz/fav`) scopes.
