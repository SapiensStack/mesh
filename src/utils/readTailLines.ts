import { closeSync, fstatSync, openSync, readSync } from 'fs'

const CHUNK_SIZE = 64 * 1024

export interface TailResult {
  lines: string[]
  totalLines: number
}

export function readTailLines(filePath: string, skip: number, limit: number): TailResult {
  const fd = openSync(filePath, 'r')
  const fileSize = fstatSync(fd).size

  if (fileSize === 0) {
    closeSync(fd)
    return { lines: [], totalLines: 0 }
  }

  const collected: string[] = []
  let remainder = ''
  let pos = fileSize
  let skipped = 0
  let done = false
  const buf = Buffer.allocUnsafe(CHUNK_SIZE)

  while (pos > 0 && !done) {
    const readSize = Math.min(CHUNK_SIZE, pos)
    pos -= readSize
    const bytesRead = readSync(fd, buf, 0, readSize, pos)
    const text = buf.slice(0, bytesRead).toString('utf-8') + remainder
    const parts = text.split('\n')
    remainder = parts[0]

    for (let i = parts.length - 1; i >= 1; i--) {
      const line = parts[i].trim()
      if (!line) continue
      if (skipped < skip) {
        skipped++
        continue
      }
      collected.push(line)
      if (collected.length >= limit) {
        done = true
        break
      }
    }
  }

  if (!done && remainder.trim()) {
    if (skipped < skip) {
      skipped++
    } else if (collected.length < limit) {
      collected.push(remainder.trim())
    }
  }

  closeSync(fd)
  return { lines: collected, totalLines: countLines(filePath, fileSize) }
}

export function readFilteredTailLines(
  filePath: string,
  predicate: (line: string) => boolean,
  skip: number,
  limit: number,
): TailResult {
  const fd = openSync(filePath, 'r')
  const fileSize = fstatSync(fd).size

  if (fileSize === 0) {
    closeSync(fd)
    return { lines: [], totalLines: 0 }
  }

  const collected: string[] = []
  let remainder = ''
  let pos = fileSize
  let skipped = 0
  let totalFiltered = 0
  let collectionDone = false
  const buf = Buffer.allocUnsafe(CHUNK_SIZE)

  while (pos > 0) {
    const readSize = Math.min(CHUNK_SIZE, pos)
    pos -= readSize
    const bytesRead = readSync(fd, buf, 0, readSize, pos)
    const text = buf.slice(0, bytesRead).toString('utf-8') + remainder
    const parts = text.split('\n')
    remainder = parts[0]

    for (let i = parts.length - 1; i >= 1; i--) {
      const line = parts[i].trim()
      if (!line || !predicate(line)) continue
      totalFiltered++
      if (collectionDone) continue
      if (skipped < skip) {
        skipped++
        continue
      }
      collected.push(line)
      if (collected.length >= limit) collectionDone = true
    }
  }

  if (remainder.trim() && predicate(remainder.trim())) {
    totalFiltered++
    if (!collectionDone && skipped >= skip && collected.length < limit) {
      collected.push(remainder.trim())
    }
  }

  closeSync(fd)
  return { lines: collected, totalLines: totalFiltered }
}

function countLines(filePath: string, fileSize: number): number {
  const fd = openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(CHUNK_SIZE)
  let count = 0
  let pos = 0
  let lineHasContent = false

  while (pos < fileSize) {
    const readSize = Math.min(CHUNK_SIZE, fileSize - pos)
    const bytesRead = readSync(fd, buf, 0, readSize, pos)
    pos += bytesRead

    for (let i = 0; i < bytesRead; i++) {
      const ch = buf[i]
      if (ch === 0x0a) {
        if (lineHasContent) count++
        lineHasContent = false
      } else if (ch !== 0x0d && ch !== 0x20 && ch !== 0x09) {
        lineHasContent = true
      }
    }
  }

  if (lineHasContent) count++
  closeSync(fd)
  return count
}
