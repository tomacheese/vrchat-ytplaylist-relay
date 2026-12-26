/** Offsets of the tables of an OpenType font, or of the first font of a collection. */
function tableOffsets(font: Buffer): Map<string, number> {
  const start =
    font.toString('latin1', 0, 4) === 'ttcf' ? font.readUInt32BE(12) : 0
  const tables = new Map<string, number>()
  for (let i = 0; i < font.readUInt16BE(start + 4); i++) {
    const record = start + 12 + i * 16
    tables.set(
      font.toString('latin1', record, record + 4),
      font.readUInt32BE(record + 8)
    )
  }
  return tables
}

/** Offset of the full-Unicode (format 12) character map. */
function characterMap(font: Buffer, cmap: number): number {
  for (let i = 0; i < font.readUInt16BE(cmap + 2); i++) {
    const subtable = cmap + font.readUInt32BE(cmap + 4 + i * 8 + 4)
    if (font.readUInt16BE(subtable) === 12) return subtable
  }
  throw new Error('font has no format 12 character map')
}

/**
 * The advance width of each character at `pixelSize`, as drawtext draws it from this font file:
 * characters the font lacks take the width of its missing-glyph box.
 * Each width is rounded up, so a sum is never less than the drawn width.
 * @throws If the file is not an OpenType font with a format 12 character map
 */
export function characterWidths(
  font: Buffer,
  pixelSize: number
): (character: string) => number {
  const tables = tableOffsets(font)
  const table = (tag: string): number => {
    const offset = tables.get(tag)
    if (offset === undefined) throw new Error(`font has no ${tag} table`)
    return offset
  }
  const unitsPerEm = font.readUInt16BE(table('head') + 18)
  const metricCount = font.readUInt16BE(table('hhea') + 34)
  const hmtx = table('hmtx')
  const map = characterMap(font, table('cmap'))
  const groups = font.readUInt32BE(map + 12)

  const glyph = (codePoint: number): number => {
    for (let i = 0; i < groups; i++) {
      const group = map + 16 + i * 12
      const first = font.readUInt32BE(group)
      if (codePoint >= first && codePoint <= font.readUInt32BE(group + 4)) {
        return font.readUInt32BE(group + 8) + codePoint - first
      }
    }
    return 0
  }

  return (character) => {
    const index = Math.min(
      glyph(character.codePointAt(0) ?? 0),
      metricCount - 1
    )
    return Math.ceil(
      (font.readUInt16BE(hmtx + index * 4) * pixelSize) / unitsPerEm
    )
  }
}
