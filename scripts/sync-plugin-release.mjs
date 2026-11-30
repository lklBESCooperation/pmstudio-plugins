import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CATALOG_PATH = join(REPO_ROOT, 'orca-catalog.json')
const LEGACY_MARKETPLACE_PATH = join(REPO_ROOT, 'orca-marketplace.json')

const EXPECTED_CATALOG_VERSION = 2
const EXPECTED_OWNER = 'lklbescooperation'
const MAX_PLUGIN_FILES = 2_000
const MAX_PLUGIN_TOTAL_BYTES = 50 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function parseArgs(argv) {
  const options = {
    check: false,
    pluginDir: null,
    changelog: null,
    updatedAt: null
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') {
      options.check = true
    } else if (arg === '--plugin-dir') {
      options.pluginDir = argv[++i] ?? null
    } else if (arg.startsWith('--plugin-dir=')) {
      options.pluginDir = arg.slice('--plugin-dir='.length)
    } else if (arg === '--changelog') {
      options.changelog = argv[++i] ?? null
    } else if (arg.startsWith('--changelog=')) {
      options.changelog = arg.slice('--changelog='.length)
    } else if (arg === '--updated-at') {
      options.updatedAt = argv[++i] ?? null
    } else if (arg.startsWith('--updated-at=')) {
      options.updatedAt = arg.slice('--updated-at='.length)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

function readJson(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new Error(`Invalid ${label} at ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function readPngDimensions(bytes, label) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${label} must be a valid PNG file`)
  }
  const chunkType = bytes.subarray(12, 16).toString('ascii')
  if (chunkType !== 'IHDR') {
    throw new Error(`${label} missing PNG IHDR chunk`)
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20)
  }
}

function legacyPluginCatalog(catalog) {
  return {
    name: catalog.name,
    owner: catalog.owner,
    plugins: catalog.plugins
      .filter((entry) => !entry.source?.path)
      .map((entry) => ({
        id: entry.id,
        source: { kind: entry.source.kind, url: entry.source.url, ref: entry.source.ref },
        ...(entry.description ? { description: entry.description } : {}),
        categories: entry.categories ?? []
      }))
  }
}

function hashLength(hash, length) {
  const framedLength = Buffer.allocUnsafe(8)
  framedLength.writeBigUInt64BE(BigInt(length))
  hash.update(framedLength)
}

function hashGitTreeAtHead(pluginDir) {
  const files = []
  let entriesVisited = 0
  let totalBytes = 0
  const visit = (directory) => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )
    for (const entry of entries) {
      if (directory === pluginDir && entry.name === '.git') {
        continue
      }
      const entryPath = join(directory, entry.name)
      const stat = lstatSync(entryPath)
      entriesVisited += 1
      if (entriesVisited > MAX_PLUGIN_FILES) {
        throw new Error(`Plugin exceeds ${MAX_PLUGIN_FILES}-entry limit`)
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`Plugin contains symlink: ${relative(pluginDir, entryPath)}`)
      }
      if (stat.isDirectory()) {
        visit(entryPath)
      } else if (stat.isFile()) {
        totalBytes += stat.size
        if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
          throw new Error(`Plugin exceeds ${MAX_PLUGIN_TOTAL_BYTES}-byte limit`)
        }
        files.push({ path: entryPath, size: stat.size })
      }
    }
  }
  visit(pluginDir)
  const hash = createHash('sha256').update('orca-plugin-tree-v1\0')
  for (const file of files) {
    const relPath = relative(pluginDir, file.path).replaceAll('\\', '/')
    hashLength(hash, Buffer.byteLength(relPath, 'utf8'))
    hash.update(relPath, 'utf8')
    hashLength(hash, file.size)
    hash.update(readFileSync(file.path))
  }
  return hash.digest('hex')
}

function verifyImageRef(imageRef, label) {
  if (!imageRef || typeof imageRef !== 'object') {
    throw new Error(`${label} must be an object`)
  }
  if (typeof imageRef.path !== 'string' || !imageRef.path.startsWith('assets/')) {
    throw new Error(`${label}.path must stay under assets/: ${String(imageRef.path)}`)
  }
  if (typeof imageRef.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(imageRef.sha256)) {
    throw new Error(`${label}.sha256 must be a 64-char lowercase SHA-256`)
  }
  const absPath = resolve(REPO_ROOT, imageRef.path)
  const rel = relative(REPO_ROOT, absPath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !existsSync(absPath)) {
    throw new Error(`${label} file missing at ${imageRef.path}`)
  }
  const bytes = readFileSync(absPath)
  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (actualSha !== imageRef.sha256) {
    throw new Error(`${label} sha256 mismatch: expected ${imageRef.sha256}, got ${actualSha}`)
  }
  const dims = readPngDimensions(bytes, label)
  if (dims.width !== imageRef.width || dims.height !== imageRef.height) {
    throw new Error(
      `${label} dimensions mismatch: expected ${imageRef.width}x${imageRef.height}, got ${dims.width}x${dims.height}`
    )
  }
}

function validateCatalogAndLegacy() {
  const catalog = readJson(CATALOG_PATH, 'orca-catalog.json')
  const legacy = readJson(LEGACY_MARKETPLACE_PATH, 'orca-marketplace.json')

  if (catalog.catalogVersion !== EXPECTED_CATALOG_VERSION) {
    throw new Error(`catalogVersion must be ${EXPECTED_CATALOG_VERSION}`)
  }
  if (catalog.owner !== EXPECTED_OWNER) {
    throw new Error(`owner must be "${EXPECTED_OWNER}"`)
  }
  if (typeof catalog.name !== 'string' || !catalog.name.trim()) {
    throw new Error('catalog.name must be a non-empty string')
  }
  if (!Array.isArray(catalog.plugins) || catalog.plugins.length === 0) {
    throw new Error('catalog.plugins must be a non-empty array')
  }

  const seenIds = new Set()
  for (const plugin of catalog.plugins) {
    if (typeof plugin.id !== 'string' || !/^[a-z0-9-]+\.[a-z0-9-]+$/.test(plugin.id)) {
      throw new Error(`Invalid plugin id: ${String(plugin.id)}`)
    }
    if (seenIds.has(plugin.id)) {
      throw new Error(`Duplicate plugin id: ${plugin.id}`)
    }
    seenIds.add(plugin.id)

    if (plugin.source?.kind !== 'git' || !/^https:\/\//.test(plugin.source.url ?? '')) {
      throw new Error(`Invalid git source for ${plugin.id}`)
    }
    if (!Array.isArray(plugin.releases) || plugin.releases.length === 0) {
      throw new Error(`${plugin.id} must have at least one release`)
    }
    for (const release of plugin.releases) {
      if (typeof release.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+].+)?$/.test(release.version)) {
        throw new Error(`Invalid release version for ${plugin.id}: ${String(release.version)}`)
      }
      if (typeof release.commit !== 'string' || !/^[0-9a-f]{40}$/.test(release.commit)) {
        throw new Error(`Invalid 40-char commit SHA-1 for ${plugin.id}@${release.version}`)
      }
      if (typeof release.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(release.contentHash)) {
        throw new Error(`Invalid 64-char contentHash for ${plugin.id}@${release.version}`)
      }
      if (typeof release.minimumOrca !== 'string' || !/^\d+\.\d+\.\d+$/.test(release.minimumOrca)) {
        throw new Error(`Invalid minimumOrca for ${plugin.id}@${release.version}`)
      }
      if (release.images?.icon) {
        verifyImageRef(release.images.icon, `${plugin.id}@${release.version} icon`)
      }
      if (release.images?.cover) {
        verifyImageRef(release.images.cover, `${plugin.id}@${release.version} cover`)
      }
      if (release.images?.screenshots !== undefined) {
        if (!Array.isArray(release.images.screenshots) || release.images.screenshots.length > 6) {
          throw new Error(`${plugin.id}@${release.version} screenshots must be an array of at most 6 items`)
        }
        for (const [index, shot] of release.images.screenshots.entries()) {
          verifyImageRef(shot, `${plugin.id}@${release.version} screenshots[${index}]`)
        }
      }
    }
  }

  const expectedLegacy = `${JSON.stringify(legacyPluginCatalog(catalog), null, 2)}\n`
  const actualLegacy = `${JSON.stringify(legacy, null, 2)}\n`
  if (actualLegacy !== expectedLegacy) {
    throw new Error('orca-marketplace.json is out of sync with orca-catalog.json')
  }

  console.log(
    `[sync-plugin-release] OK — validated ${catalog.plugins.length} plugin(s) in orca-catalog.json & orca-marketplace.json`
  )
}

function buildContributesSummary(contributes) {
  const summary = []
  for (const [kind, value] of Object.entries(contributes ?? {})) {
    if (!Array.isArray(value)) {
      continue
    }
    for (const item of value) {
      const name = item?.title || item?.label || item?.name || item?.id
      if (typeof name === 'string' && name) {
        summary.push({ kind, name })
      }
    }
  }
  return summary
}

function syncPluginRelease(pluginDirRaw, options) {
  const pluginDir = resolve(process.cwd(), pluginDirRaw)
  const manifest = readJson(join(pluginDir, 'orca-plugin.json'), 'orca-plugin.json')
  const pluginKey = `${EXPECTED_OWNER}.${manifest.id}`
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: pluginDir, encoding: 'utf8' }).trim()
  if (dirty) {
    throw new Error(`Source plugin directory ${pluginDir} has uncommitted changes`)
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: pluginDir, encoding: 'utf8' }).trim()
  const contentHash = hashGitTreeAtHead(pluginDir)

  const assetDirRel = `assets/${pluginKey}`
  const assetDirAbs = join(REPO_ROOT, assetDirRel)
  mkdirSync(assetDirAbs, { recursive: true })

  const images = {}
  if (manifest.icon) {
    const dest = join(assetDirAbs, 'icon.png')
    cpSync(join(pluginDir, manifest.icon), dest)
    const bytes = readFileSync(dest)
    const dims = readPngDimensions(bytes, 'icon')
    images.icon = {
      path: `${assetDirRel}/icon.png`,
      alt: manifest.name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...dims
    }
  }
  if (manifest.cover?.path) {
    const dest = join(assetDirAbs, 'cover.png')
    cpSync(join(pluginDir, manifest.cover.path), dest)
    const bytes = readFileSync(dest)
    const dims = readPngDimensions(bytes, 'cover')
    images.cover = {
      path: `${assetDirRel}/cover.png`,
      alt: manifest.cover.alt,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...dims
    }
  }
  if (Array.isArray(manifest.screenshots) && manifest.screenshots.length > 0) {
    images.screenshots = manifest.screenshots.map((shot, idx) => {
      const filename = `screenshot-${idx}.png`
      const dest = join(assetDirAbs, filename)
      cpSync(join(pluginDir, shot.path), dest)
      const bytes = readFileSync(dest)
      const dims = readPngDimensions(bytes, `screenshots[${idx}]`)
      return {
        path: `${assetDirRel}/${filename}`,
        alt: shot.alt,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        ...dims
      }
    })
  }

  const releaseEntry = {
    version: manifest.version,
    commit,
    contentHash,
    execution: manifest.execution,
    minimumOrca: String(manifest.engines?.orca ?? '').replace(/^>=\s*/, ''),
    name: manifest.name,
    ...(manifest.license ? { license: manifest.license } : {}),
    ...(manifest.repository ? { repository: manifest.repository } : {}),
    ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
    updatedAt: options.updatedAt || new Date().toISOString().slice(0, 10),
    ...(options.changelog ? { changelog: options.changelog } : {}),
    contributes: buildContributesSummary(manifest.contributes),
    capabilities: (manifest.capabilities ?? []).map((cap) => cap.kind),
    ...(Object.keys(images).length > 0 ? { images } : {})
  }

  const catalog = readJson(CATALOG_PATH, 'orca-catalog.json')
  const plugin = catalog.plugins.find((entry) => entry.id === pluginKey)
  if (!plugin) {
    throw new Error(`Plugin ${pluginKey} is not registered in orca-catalog.json`)
  }
  plugin.releases = [
    releaseEntry,
    ...plugin.releases.filter((item) => item.version !== releaseEntry.version)
  ]

  writeFileSync(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8')
  writeFileSync(LEGACY_MARKETPLACE_PATH, `${JSON.stringify(legacyPluginCatalog(catalog), null, 2)}\n`, 'utf8')
  validateCatalogAndLegacy()
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.check || !options.pluginDir) {
    validateCatalogAndLegacy()
    return
  }
  syncPluginRelease(options.pluginDir, options)
}

main()
