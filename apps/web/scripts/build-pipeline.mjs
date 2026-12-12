/**
 * Build policy and release-publish orchestration for @trakr/web.
 *
 * Single source of truth shared by:
 *  - `vite.config.ts` (source-map / Sentry / analyzer wiring),
 *  - `scripts/build-web.mjs` (the `npm run build` entry that stages the
 *    build and atomically publishes `dist`),
 *  - `scripts/build-pipeline.test.mjs` (regression tests).
 *
 * Contract (see the build hardening task):
 *  - No Sentry upload settings -> ordinary production build ships without
 *    source maps and never makes an upload request.
 *  - Sentry upload settings present -> maps are generated for the build, the
 *    Sentry plugin uploads them (against SENTRY_URL when set, e.g. a local
 *    receiver), deletes the maps from the staged output, and any upload
 *    failure rejects the build.
 *  - `build:analyze` builds into its own directory so the deployable `dist`
 *    is never created or modified by analysis.
 *  - The release build always writes to a staging directory first; `dist` is
 *    replaced only after the whole Vite build (including upload) succeeds.
 *    A failed build leaves an existing `dist` at its original paths and
 *    bytes untouched and removes the staging directory.
 */

import { rmSync, renameSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const RELEASE_DIR = 'dist'
export const STAGING_DIR = 'dist-staging'
export const BACKUP_DIR = 'dist.backup'
export const ANALYZE_DIR = 'dist-analyze'
export const ANALYZE_REPORT_FILE = 'bundle-analysis.html'

/**
 * Passed as the Sentry plugin `errorHandler`. The plugin otherwise logs
 * upload errors and keeps the build green (its internal handler defaults to
 * `throwByDefault = false`); rethrowing here makes a rejected upload fail
 * `vite build` and therefore `npm run build:web` with a non-zero exit code.
 */
export function rethrowSentryError(error) {
  throw error
}

/**
 * Resolve the build behaviour for one Vite mode / environment.
 *
 * @param {{ mode?: string, env?: Record<string, string | undefined> }} input
 * @returns {object}
 */
export function resolveBuildPolicy({ mode = 'production', env = process.env } = {}) {
  const analyze = mode === 'analyze'
  // Keep the original activation condition: production Vite build plus the
  // original build-time upload credentials. `SENTRY_URL` selects a
  // self-hosted/local receiver (the Sentry plugin and sentry-cli both read
  // it); it is optional and falls back to the Sentry SaaS URL.
  const sentryUpload = mode === 'production' && Boolean(env.SENTRY_AUTH_TOKEN)

  const outDir = analyze ? ANALYZE_DIR : env.TRAKR_BUILD_OUT_DIR || RELEASE_DIR

  return {
    mode,
    analyze,
    sentryUpload,
    outDir,
    // Maps are only useful when they are about to be uploaded. With no
    // upload configured they must not exist as standalone files and the
    // emitted JS/CSS must not reference them (Vite only emits
    // sourceMappingURL comments when sourcemaps are enabled).
    sourcemaps: sentryUpload,
    analyzer: analyze
      ? {
          // One-shot static report: the default `server` mode keeps an HTTP
          // server (and the process) alive forever in headless runs. The
          // Vite reporter still prints every chunk and its size to stdout.
          // An absolute fileName is required: the analyzer resolves it
          // against the build output directory.
          analyzerMode: 'static',
          openAnalyzer: false,
          summary: true,
          fileName: path.join(WEB_ROOT, ANALYZE_DIR, ANALYZE_REPORT_FILE),
        }
      : null,
    sentry: sentryUpload
      ? {
          url: env.SENTRY_URL || undefined,
          // The plugin globs these relative to the package root (cwd). The
          // driver builds into STAGING_DIR, so the upload never sees a
          // previous release's artifacts.
          assets: [`./${outDir}/**`],
          // Original `filesToDeleteAfterUpload` intent, scoped to the
          // directory this build actually produced.
          deleteAfterUpload: [`${outDir}/**/*.map`],
          errorHandler: rethrowSentryError,
        }
      : null,
  }
}

export function removePath(target) {
  rmSync(target, { recursive: true, force: true })
}

/**
 * Replace `dist` with the staged build using same-filesystem renames.
 * The previous release is moved aside first and removed only after the new
 * release is in place; if the swap fails the previous release is restored.
 *
 * @param {{ webRoot?: string, dist?: string, staging?: string }} [options]
 * @returns {{ hadPreviousRelease: boolean }}
 */
export function publishStaging({
  webRoot = WEB_ROOT,
  dist = RELEASE_DIR,
  staging = STAGING_DIR,
} = {}) {
  const distAbs = path.join(webRoot, dist)
  const stagingAbs = path.join(webRoot, staging)
  const backupAbs = path.join(webRoot, BACKUP_DIR)

  if (!existsSync(stagingAbs)) {
    throw new Error(`Cannot publish: staging directory does not exist: ${stagingAbs}`)
  }

  // Clear a backup left by an interrupted earlier swap.
  removePath(backupAbs)

  const hadPreviousRelease = existsSync(distAbs)
  if (hadPreviousRelease) {
    renameSync(distAbs, backupAbs)
  }

  try {
    renameSync(stagingAbs, distAbs)
  } catch (error) {
    // Best-effort rollback so the previous release keeps its paths.
    if (hadPreviousRelease && existsSync(backupAbs)) {
      try {
        renameSync(backupAbs, distAbs)
      } catch {
        // Preserve the backup for manual recovery if rollback also fails.
      }
    }
    throw error
  }

  removePath(backupAbs)
  return { hadPreviousRelease }
}

/**
 * Run one release build against the staging directory and publish only on
 * success. `runVite` is injectable so the failure/preservation contract is
 * unit-testable without spawning Vite.
 *
 * @param {object} options
 * @param {(ctx: { cwd: string, env: Record<string, string|undefined> }) => number} options.runVite
 * @param {string} [options.webRoot]
 * @param {Record<string, string|undefined>} [options.env]
 * @returns {{ ok: boolean, code: number | null, published: boolean, hadPreviousRelease?: boolean }}
 */
export function executeWebBuild({ runVite, webRoot = WEB_ROOT, env = process.env }) {
  const stagingAbs = path.join(webRoot, STAGING_DIR)
  removePath(stagingAbs)
  mkdirSync(webRoot, { recursive: true })

  const buildEnv = { ...env, TRAKR_BUILD_OUT_DIR: STAGING_DIR }
  const code = runVite({ cwd: webRoot, env: buildEnv }) ?? 0

  if (code !== 0) {
    // Upload rejection, type/plugin error, etc.: discard the partial
    // staging output. The existing `dist` was never touched.
    removePath(stagingAbs)
    return { ok: false, code, published: false }
  }

  const { hadPreviousRelease } = publishStaging({ webRoot })
  return { ok: true, code: 0, published: true, hadPreviousRelease }
}
