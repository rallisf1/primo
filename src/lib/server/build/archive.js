import { Readable } from 'node:stream'
import JSZip from 'jszip'

export async function readPublishFiles(archive, maxBytes, signal) {
  const zip = await JSZip.loadAsync(archive)
  const files = []
  let bytes = 0
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    signal.throwIfAborted()
    const chunks = []
    // JSZip supplies a legacy Node stream. Wrap it before iterating and enforce the decompressed byte limit.
    for await (const chunk of new Readable().wrap(entry.nodeStream())) {
      signal.throwIfAborted()
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > maxBytes) throw new Error('Artifact exceeds the configured output limit')
      chunks.push(buffer)
    }
    files.push({ path: entry.name, content: Buffer.concat(chunks).toString('utf8') })
  }
  return files
}
