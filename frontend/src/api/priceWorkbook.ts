/**
 * Transport-only copy of an XLSX: discard embedded pictures before uploading.
 * The server reads the original worksheet XML in openpyxl read_only mode.
 * All price cells, shared strings, formats and merge metadata remain untouched.
 * ZIP64, multi-volume and malformed files are passed through to the normal importer.
 */
type Entry = { start: number; end: number; local: number; dataStart: number; compressed: number; keep: boolean; localEnd: number; newLocal: number }

export function stripWorkbookMedia(buffer: ArrayBuffer): ArrayBuffer | null {
  const size = buffer.byteLength
  if (size < 22) return null
  const data = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const u16 = (p: number) => view.getUint16(p, true)
  const u32 = (p: number) => view.getUint32(p, true)
  let eocd = -1
  for (let p = size - 22; p >= Math.max(0, size - 22 - 65535); p--) {
    if (u32(p) === 0x06054b50 && p + 22 + u16(p + 20) === size) {
      eocd = p
      break
    }
  }
  if (eocd < 0 || u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) return null
  const count = u16(eocd + 10)
  const cdSize = u32(eocd + 12)
  const cdStart = u32(eocd + 16)
  if (!count || count === 65535 || count !== u16(eocd + 8) || cdStart + cdSize !== eocd) return null

  const decoder = new TextDecoder()
  const entries: Entry[] = []
  let p = cdStart
  for (let i = 0; i < count; i++) {
    if (p + 46 > eocd || u32(p) !== 0x02014b50 || u16(p + 34) !== 0) return null
    const nameLen = u16(p + 28)
    const end = p + 46 + nameLen + u16(p + 30) + u16(p + 32)
    const compressed = u32(p + 20)
    const local = u32(p + 42)
    if (!nameLen || end > eocd || compressed === 0xffffffff || u32(p + 24) === 0xffffffff ||
        local + 30 > cdStart || u32(local) !== 0x04034b50) return null
    const dataStart = local + 30 + u16(local + 26) + u16(local + 28)
    if (dataStart + compressed > cdStart) return null
    const name = decoder.decode(data.subarray(p + 46, p + 46 + nameLen))
    entries.push({start: p, end, local, dataStart, compressed, keep: !name.toLowerCase().startsWith('xl/media/'), localEnd: 0, newLocal: 0})
    p = end
  }
  if (p !== eocd) return null
  const kept = entries.filter(e => e.keep)
  if (!kept.length || kept.length === entries.length) return null
  const sorted = [...entries].sort((a,b) => a.local - b.local)
  let localSize = 0
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]
    e.localEnd = sorted[i+1]?.local ?? cdStart
    if (e.localEnd <= e.local || e.dataStart + e.compressed > e.localEnd) return null
    if (e.keep) {
      e.newLocal = localSize
      localSize += e.localEnd - e.local
    }
  }
  const newCdSize = kept.reduce((n,e) => n + e.end - e.start, 0)
  const outSize = localSize + newCdSize + size - eocd
  if (outSize >= size) return null
  const output = new ArrayBuffer(outSize)
  const bytes = new Uint8Array(output)
  const out = new DataView(output)
  for (const e of sorted) if (e.keep) bytes.set(data.subarray(e.local, e.localEnd), e.newLocal)
  p = localSize
  for (const e of kept) {
    bytes.set(data.subarray(e.start,e.end),p)
    out.setUint32(p + 42,e.newLocal,true)
    p += e.end - e.start
  }
  bytes.set(data.subarray(eocd),p)
  out.setUint16(p+8,kept.length,true)
  out.setUint16(p+10,kept.length,true)
  out.setUint32(p+12,newCdSize,true)
  out.setUint32(p+16,localSize,true)
  return output
}

export async function compactPriceFile(file: File): Promise<File> {
  if (file.size < 512 * 1024 || file.size > 100 * 1024 * 1024) return file
  try {
    const compact = stripWorkbookMedia(await file.arrayBuffer())
    return compact ? new File([compact], file.name, {type: file.type, lastModified: file.lastModified}) : file
  } catch {
    // An unsupported ZIP never blocks ordinary upload.
    return file
  }
}
