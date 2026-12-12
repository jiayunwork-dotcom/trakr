import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  resolveBuildPolicy,
  publishStaging,
  executeWebBuild,
  rethrowSentryError,
  WEB_ROOT,
  RELEASE_DIR,
  STAGING_DIR,
  ANALYZE_DIR,
} from './build-pipeline.mjs'

describe('resolveBuildPolicy — source maps and Sentry upload', () => {
  it('builds without maps or upload wiring when Sentry is not configured', () => {
    const policy = resolveBuildPolicy({ mode: 'production', env: {} })

    expect(policy.analyze).toBe(false)
    expect(policy.sentryUpload).toBe(false)
    expect(policy.sourcemaps).toBe(false)
    expect(policy.sentry).toBeNull()
    // Direct `vite build` (e.g. build:local) still targets dist.
    expect(policy.outDir).toBe(RELEASE_DIR)
  })

  it('does not send any upload request-related plugin without a token', () => {
    const policy = resolveBuildPolicy({
      mode: 'production',
      env: { SENTRY_ORG: 'trakr', SENTRY_PROJECT: 'trakr-web', SENTRY_URL: 'http://127.0.0.1:9' },
    })
    expect(policy.sentryUpload).toBe(false)
    expect(policy.sentry).toBeNull()
  })

  it('enables maps and wires the original upload settings plus a local receiver', () => {
    const env = {
      SENTRY_AUTH_TOKEN: 'token',
      SENTRY_ORG: 'org-slug',
      SENTRY_PROJECT: 'trakr-web',
      SENTRY_URL: 'http://127.0.0.1:18099',
      TRAKR_BUILD_OUT_DIR: STAGING_DIR,
    }
    const policy = resolveBuildPolicy({ mode: 'production', env })

    expect(policy.sentryUpload).toBe(true)
    expect(policy.sourcemaps).toBe(true)
    expect(policy.outDir).toBe(STAGING_DIR)
    expect(policy.sentry.url).toBe('http://127.0.0.1:18099')
    // Upload and map deletion are scoped to this build's staging directory,
    // never a previous release sitting in dist.
    expect(policy.sentry.assets).toEqual(['./dist-staging/**'])
    expect(policy.sentry.deleteAfterUpload).toEqual(['dist-staging/**/*.map'])
    // A rejected upload must propagate through the plugin's errorHandler.
    expect(() => rethrowSentryError(new Error('receiver rejected'))).toThrow(/receiver rejected/)
    expect(policy.sentry.errorHandler).toBe(rethrowSentryError)
  })

  it('keeps the original activation condition (production mode + token)', () => {
    const withTokenInAnalyze = resolveBuildPolicy({
      mode: 'analyze',
      env: { SENTRY_AUTH_TOKEN: 'token' },
    })
    expect(withTokenInAnalyze.sentryUpload).toBe(false)
    expect(withTokenInAnalyze.sentry).toBeNull()
    expect(withTokenInAnalyze.sourcemaps).toBe(false)
  })

  it('redirects analyze output away from the release directory', () => {
    const policy = resolveBuildPolicy({
      mode: 'analyze',
      env: { SENTRY_AUTH_TOKEN: 'token', TRAKR_BUILD_OUT_DIR: 'dist-staging' },
    })

    expect(policy.analyze).toBe(true)
    expect(policy.outDir).toBe(ANALYZE_DIR)
    expect(policy.outDir).not.toBe(RELEASE_DIR)
    expect(policy.analyzer).toMatchObject({
      analyzerMode: 'static',
      openAnalyzer: false,
      summary: true,
      fileName: path.join(WEB_ROOT, ANALYZE_DIR, 'bundle-analysis.html'),
    })
  })
})

describe('publishStaging — atomic release swap', () => {
  let root

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'trakr-publish-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function writeFile(relative, contents) {
    const absolute = path.join(root, relative)
    mkdirSync(path.dirname(absolute), { recursive: true })
    writeFileSync(absolute, contents)
  }

  it('publishes a first release when dist does not exist', () => {
    writeFile(`${STAGING_DIR}/index.html`, '<html>new</html>')
    writeFile(`${STAGING_DIR}/assets/index-hash.js`, 'console.log(1)')

    const result = publishStaging({ webRoot: root })

    expect(result.hadPreviousRelease).toBe(false)
    expect(readFileSync(path.join(root, RELEASE_DIR, 'index.html'), 'utf8')).toBe(
      '<html>new</html>'
    )
    expect(existsSync(path.join(root, RELEASE_DIR, 'assets', 'index-hash.js'))).toBe(true)
    expect(existsSync(path.join(root, STAGING_DIR))).toBe(false)
    expect(existsSync(path.join(root, 'dist.backup'))).toBe(false)
  })

  it('replaces the previous release with the staged bytes', () => {
    writeFile(`${RELEASE_DIR}/old-asset.js`, 'old-bytes')
    writeFile(`${RELEASE_DIR}/index.html`, 'old-html')
    writeFile(`${STAGING_DIR}/index.html`, 'new-html')
    writeFile(`${STAGING_DIR}/assets/new-hash.js`, 'new-bytes')

    const result = publishStaging({ webRoot: root })

    expect(result.hadPreviousRelease).toBe(true)
    expect(readFileSync(path.join(root, RELEASE_DIR, 'index.html'), 'utf8')).toBe('new-html')
    expect(readFileSync(path.join(root, RELEASE_DIR, 'assets', 'new-hash.js'), 'utf8')).toBe(
      'new-bytes'
    )
    expect(existsSync(path.join(root, RELEASE_DIR, 'old-asset.js'))).toBe(false)
    expect(existsSync(path.join(root, 'dist.backup'))).toBe(false)
    expect(readdirSync(path.join(root, RELEASE_DIR)).sort()).toEqual(['assets', 'index.html'])
  })

  it('refuses to publish without a staging directory', () => {
    writeFile(`${RELEASE_DIR}/keep.txt`, 'previous')
    expect(() => publishStaging({ webRoot: root })).toThrow(/staging directory does not exist/)
    // Previous release untouched.
    expect(readFileSync(path.join(root, RELEASE_DIR, 'keep.txt'), 'utf8')).toBe('previous')
  })
})

describe('executeWebBuild — failure preservation contract', () => {
  let root

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'trakr-build-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function seedPreviousRelease(bytes) {
    mkdirSync(path.join(root, RELEASE_DIR, 'assets'), { recursive: true })
    writeFileSync(path.join(root, RELEASE_DIR, 'index.html'), bytes)
    writeFileSync(path.join(root, RELEASE_DIR, 'assets', 'entry-old.js'), 'old-entry-bytes')
  }

  it('publishes staging when Vite exits 0', () => {
    const runVite = ({ cwd, env }) => {
      expect(cwd).toBe(root)
      expect(env.TRAKR_BUILD_OUT_DIR).toBe(STAGING_DIR)
      mkdirSync(path.join(root, STAGING_DIR, 'assets'), { recursive: true })
      writeFileSync(path.join(root, STAGING_DIR, 'index.html'), 'fresh')
      return 0
    }

    const result = executeWebBuild({ runVite, webRoot: root, env: {} })

    expect(result).toEqual({ ok: true, code: 0, published: true, hadPreviousRelease: false })
    expect(readFileSync(path.join(root, RELEASE_DIR, 'index.html'), 'utf8')).toBe('fresh')
    expect(existsSync(path.join(root, STAGING_DIR))).toBe(false)
  })

  it('on upload rejection (non-zero exit) keeps the previous dist paths and bytes', () => {
    const previousIndex = '<html>previous-release-bytes-1234</html>'
    const previousEntry = '// previous entry bytes \u0000\u0001'
    seedPreviousRelease(previousIndex)
    writeFileSync(path.join(root, RELEASE_DIR, 'assets', 'entry-old.js'), previousEntry)

    const walk = (dir) => {
      const out = []
      for (const name of readdirSync(dir)) {
        const abs = path.join(dir, name)
        if (statSync(abs).isDirectory()) out.push(...walk(abs))
        else out.push(abs)
      }
      return out
    }
    const beforeFiles = walk(path.join(root, RELEASE_DIR)).map((abs) => [
      path.relative(root, abs),
      readFileSync(abs),
    ])

    const runVite = () => {
      // Vite wrote partial output into staging before the Sentry upload failed.
      mkdirSync(path.join(root, STAGING_DIR, 'assets'), { recursive: true })
      writeFileSync(path.join(root, STAGING_DIR, 'index.html'), 'partial-build')
      writeFileSync(path.join(root, STAGING_DIR, 'assets', 'entry-new.js.map'), '{}')
      return 1
    }

    const result = executeWebBuild({ runVite, webRoot: root, env: { SENTRY_AUTH_TOKEN: 't' } })

    expect(result.ok).toBe(false)
    expect(result.code).toBe(1)
    expect(result.published).toBe(false)

    // Previous release is byte-identical at the same paths.
    const afterFiles = walk(path.join(root, RELEASE_DIR)).map((abs) => [
      path.relative(root, abs),
      readFileSync(abs),
    ])
    expect(afterFiles).toEqual(beforeFiles)
    expect(readFileSync(path.join(root, RELEASE_DIR, 'index.html'), 'utf8')).toBe(previousIndex)
    expect(readFileSync(path.join(root, RELEASE_DIR, 'assets', 'entry-old.js'))).toEqual(
      Buffer.from(previousEntry)
    )
    // Staging (and any partial maps) is gone; no backup directory remains.
    expect(existsSync(path.join(root, STAGING_DIR))).toBe(false)
    expect(existsSync(path.join(root, 'dist.backup'))).toBe(false)
  })

  it('on failure with no previous release leaves no release directory behind', () => {
    const runVite = () => {
      mkdirSync(path.join(root, STAGING_DIR), { recursive: true })
      writeFileSync(path.join(root, STAGING_DIR, 'index.html'), 'partial')
      return 2
    }

    const result = executeWebBuild({ runVite, webRoot: root, env: {} })

    expect(result.ok).toBe(false)
    expect(result.code).toBe(2)
    expect(existsSync(path.join(root, RELEASE_DIR))).toBe(false)
    expect(existsSync(path.join(root, STAGING_DIR))).toBe(false)
    expect(existsSync(path.join(root, 'dist.backup'))).toBe(false)
  })

  it('recovers and publishes after the receiver accepts again', () => {
    seedPreviousRelease('old-good')
    let attempts = 0
    const runVite = () => {
      attempts += 1
      if (attempts === 1) return 1
      mkdirSync(path.join(root, STAGING_DIR), { recursive: true })
      writeFileSync(path.join(root, STAGING_DIR, 'index.html'), 'recovered')
      return 0
    }

    const rejected = executeWebBuild({ runVite, webRoot: root, env: {} })
    expect(rejected.ok).toBe(false)
    expect(readFileSync(path.join(root, RELEASE_DIR, 'index.html'), 'utf8')).toBe('old-good')

    const recovered = executeWebBuild({ runVite, webRoot: root, env: {} })
    expect(recovered.ok).toBe(true)
    expect(readFileSync(path.join(root, RELEASE_DIR, 'index.html'), 'utf8')).toBe('recovered')
  })
})

describe('module location', () => {
  it('resolves the Trakr web root from the script location', () => {
    expect(WEB_ROOT.endsWith(path.join('apps', 'web'))).toBe(true)
  })
})
