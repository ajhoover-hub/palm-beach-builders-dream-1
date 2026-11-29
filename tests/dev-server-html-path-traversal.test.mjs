import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer, preview } from 'vite'

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)
const outsideMarker = `outside-html-${randomBytes(8).toString('hex')}`
const denyMarker = `deny-html-${randomBytes(8).toString('hex')}`
const textMarker = `outside-text-${randomBytes(8).toString('hex')}`

const outsideDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'vite-html-fallback-'),
)
const outsideHtml = path.join(outsideDir, 'outside.html')
const outsideText = path.join(outsideDir, 'outside.txt')
const outsideIndex = path.join(outsideDir, 'nested', 'index.html')
const denyHtml = path.join(projectRoot, '.env.html')

function page(marker) {
  return `<!doctype html><html><body>${marker}</body></html>\n`
}

fs.writeFileSync(outsideHtml, page(outsideMarker))
fs.writeFileSync(outsideText, `${textMarker}\n`)
fs.mkdirSync(path.dirname(outsideIndex), { recursive: true })
fs.writeFileSync(outsideIndex, page(outsideMarker))
fs.writeFileSync(denyHtml, page(denyMarker))

function relativeUrl(fromDir, absFile) {
  const relative = path.relative(fromDir, absFile)
  assert.ok(
    relative.startsWith('..'),
    `expected ${absFile} to sit outside ${fromDir}`,
  )
  return `/${relative.split(path.sep).join('/')}`
}

function encodeTraversalDots(urlPath) {
  return urlPath
    .split('/')
    .map((segment) => (segment === '..' ? '%2e%2e' : segment))
    .join('/')
}

function encodeTraversalDotsMixed(urlPath) {
  let dotSegments = 0
  return urlPath
    .split('/')
    .map((segment) => {
      if (segment !== '..') return segment
      dotSegments += 1
      return dotSegments % 2 === 1 ? '%2e.' : '.%2e'
    })
    .join('/')
}

function request({ host, port, urlPath, method = 'GET' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method,
        path: urlPath,
        headers: { accept: 'text/html' },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function assertHtmlNotDisclosed(res, marker) {
  assert.equal(
    res.body.includes(marker),
    false,
    `HTML fallback returned file contents (status ${res.status})`,
  )
  assert.ok(
    res.status === 403 || res.status === 404,
    `expected the HTML fallback to refuse the file, got ${res.status}`,
  )
}

function externalIpv4() {
  return Object.values(os.networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)
    ?.address
}

function directoryUrl(fromDir, absDir) {
  const url = relativeUrl(fromDir, absDir)
  return url.endsWith('/') ? url : `${url}/`
}

const devOutsideUrl = relativeUrl(projectRoot, outsideHtml)
const devIndexDirUrl = directoryUrl(projectRoot, path.dirname(outsideIndex))
const devTextUrl = relativeUrl(projectRoot, outsideText)
const bounceSegments = [
  ...path.relative(projectRoot, outsideDir).split(path.sep),
  '..',
  ...path
    .relative(path.parse(projectRoot).root, path.join(projectRoot, 'index.html'))
    .split(path.sep),
]
const bounceInsideUrl = `/${bounceSegments.join('/')}`

let devServer
let devPort
let previewServer
let previewPort
let previewOutsideUrl
let previewIndexDirUrl

describe('dev server HTML fallback filesystem rules', { concurrency: 1, timeout: 60_000 }, () => {
  before(async () => {
    devServer = await createServer({
      root: projectRoot,
      configFile: path.join(projectRoot, 'vite.config.ts'),
      server: { port: 0 },
      logLevel: 'silent',
    })
    await devServer.listen()
    const address = devServer.httpServer?.address()
    assert.ok(address && typeof address === 'object')
    devPort = address.port
    assert.equal(devServer.config.server.host, '::')
    assert.equal(address.address, '::')
    assert.equal(devServer.config.appType, 'spa')
    assert.equal(devServer.config.server.fs.strict, true)
    assert.ok(
      devServer.config.server.fs.allow.every(
        (dir) => dir === projectRoot || dir.includes(`${path.sep}vite${path.sep}`),
      ),
    )
  })

  after(async () => {
    await devServer?.close()
    fs.rmSync(denyHtml, { force: true })
  })

  test('does not serve an HTML file above the project root', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: devOutsideUrl,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve that file when dot segments are percent-encoded', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: encodeTraversalDots(devOutsideUrl),
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve that file when encoded dots are split across bytes', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: encodeTraversalDotsMixed(devOutsideUrl),
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve that file when a query string follows the path', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: `${devOutsideUrl}?cache=1`,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not append .html and serve a file above the project root', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: devOutsideUrl.replace(/\.html$/, ''),
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not append index.html and serve a directory above the project root', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: devIndexDirUrl,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve the outside HTML file for HEAD', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      method: 'HEAD',
      urlPath: devOutsideUrl,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve an in-project HTML file matched by server.fs.deny', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: '/.env.html',
    })
    assertHtmlNotDisclosed(res, denyMarker)
  })

  test('does not serve a deny-listed HTML file when its name is percent-encoded', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: '/%2eenv.html',
    })
    assertHtmlNotDisclosed(res, denyMarker)
  })

  test('does not serve the outside HTML file to a non-loopback client', async () => {
    const external = externalIpv4()
    const host = external ?? '127.0.0.1'
    const res = await request({
      host,
      port: devPort,
      urlPath: devOutsideUrl,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('still serves the project index.html', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: '/index.html',
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.includes('id="root"'), true)
    assert.equal(res.body.includes(outsideMarker), false)
    assert.equal(res.body.includes(denyMarker), false)
  })

  test('still serves index.html when a traversal path normalizes back inside the project', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: bounceInsideUrl,
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.includes('id="root"'), true)
    assert.equal(res.body.includes(outsideMarker), false)
  })

  test('does not serve a non-HTML file above the project root', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: devTextUrl,
    })
    assert.equal(res.body.includes(textMarker), false)
  })

  test('does not serve an outside HTML file through the /@fs/ prefix', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: devPort,
      urlPath: `/@fs${outsideHtml}`,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })
})

describe('preview server HTML fallback filesystem rules', { concurrency: 1, timeout: 60_000 }, () => {
  before(async () => {
    previewServer = await preview({
      root: projectRoot,
      configFile: path.join(projectRoot, 'vite.config.ts'),
      preview: { port: 0 },
      logLevel: 'silent',
    })
    const address = previewServer.httpServer.address()
    assert.ok(address && typeof address === 'object')
    previewPort = address.port
    assert.equal(previewServer.config.preview.host, '::')
    assert.equal(address.address, '::')
    const distDir = path.resolve(projectRoot, previewServer.config.build.outDir)
    previewOutsideUrl = relativeUrl(distDir, outsideHtml)
    previewIndexDirUrl = directoryUrl(distDir, path.dirname(outsideIndex))
  })

  after(async () => {
    await previewServer?.close()
    fs.rmSync(outsideDir, { recursive: true, force: true })
  })

  test('does not serve an HTML file above the output directory', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: previewPort,
      urlPath: previewOutsideUrl,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve that file when dot segments are percent-encoded', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: previewPort,
      urlPath: encodeTraversalDots(previewOutsideUrl),
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve that file when encoded dots are split across bytes', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: previewPort,
      urlPath: encodeTraversalDotsMixed(previewOutsideUrl),
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve that file when a query string follows the path', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: previewPort,
      urlPath: `${previewOutsideUrl}?cache=1`,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not append .html and serve a file above the output directory', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: previewPort,
      urlPath: previewOutsideUrl.replace(/\.html$/, ''),
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not append index.html and serve a directory above the output directory', async () => {
    const res = await request({
      host: '127.0.0.1',
      port: previewPort,
      urlPath: previewIndexDirUrl,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })

  test('does not serve the outside HTML file to a non-loopback client', async () => {
    const external = externalIpv4()
    const res = await request({
      host: external ?? '127.0.0.1',
      port: previewPort,
      urlPath: previewOutsideUrl,
    })
    assertHtmlNotDisclosed(res, outsideMarker)
  })
})
