// Exercise the same preview server used in production, including SPA fallback.
import assert from 'node:assert/strict'
import { preview } from 'vite'

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
try {
  const { port } = server.httpServer.address()
  for (const path of ['/', '/login', '/documents', '/hys']) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('x-frame-options'), 'DENY', path)
    assert.equal(response.headers.get('content-security-policy'), "frame-ancestors 'none'", path)
    assert.match(response.headers.get('content-type'), /text\/html/, path)
    await response.text()
  }
  console.log('Clickjacking protection verified on all four HTML routes.')
} finally {
  await new Promise((resolve, reject) =>
    server.httpServer.close(error => error ? reject(error) : resolve()))
}
