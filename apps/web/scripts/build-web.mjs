#!/usr/bin/env node
/**
 * `npm run build` for @trakr/web.
 *
 * Runs Vite into `dist-staging` (see build-pipeline.mjs) and only swaps it
 * into `dist` when the build — including the optional Sentry source-map
 * upload — exits successfully. On failure the staging tree is removed and
 * the process exits with Vite's code, leaving any previous `dist` intact.
 */

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { WEB_ROOT, STAGING_DIR, executeWebBuild } from './build-pipeline.mjs'

const require = createRequire(import.meta.url)

function resolveViteCli() {
  try {
    const vitePackage = require.resolve('vite/package.json')
    const cli = path.join(path.dirname(vitePackage), 'bin', 'vite.js')
    if (existsSync(cli)) return cli
  } catch {
    // Fall through to the PATH-provided `vite` binary (npm adds
    // node_modules/.bin to PATH for workspace scripts).
  }
  return null
}

const viteCli = resolveViteCli()

const result = executeWebBuild({
  webRoot: WEB_ROOT,
  env: process.env,
  runVite: ({ cwd, env }) => {
    const spawnOptions = { cwd, env, stdio: 'inherit' }
    const child = viteCli
      ? spawnSync(process.execPath, [viteCli, 'build'], spawnOptions)
      : spawnSync('vite', ['build'], { ...spawnOptions, shell: true })

    if (child.error) {
      console.error(`[build-web] Failed to start Vite: ${child.error.message}`)
      return 1
    }
    if (child.signal) {
      console.error(`[build-web] Vite terminated by signal ${child.signal}`)
      return 1
    }
    return child.status ?? 1
  },
})

if (!result.ok) {
  console.error(
    `[build-web] Build failed (exit ${result.code}); the previous release in ` +
      '`apps/web/dist` (if any) is left untouched and the staging directory ' +
      `\`${STAGING_DIR}\` was removed.`
  )
  process.exit(result.code ?? 1)
}

console.log(
  `[build-web] Release published to apps/web/dist` +
    (result.hadPreviousRelease ? ' (previous release replaced)' : ' (first release)')
)
