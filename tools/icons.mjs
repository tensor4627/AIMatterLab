import sharp from 'sharp'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const asset = name => resolve(import.meta.dirname, '..', 'assets', name)
const png = size => sharp(asset('aimatterlab.svg')).resize(size).png().toBuffer()

for (const size of [180, 192, 512]) await writeFile(asset('icon-' + size + '.png'), await png(size))

// PNG-compressed ICO frames for the taskbar, Explorer and the installer.
const sizes = [16, 24, 32, 48, 64, 128, 256]
const header = Buffer.alloc(6 + sizes.length * 16)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)
const frames = await Promise.all(sizes.map(png))
let offset = header.length
for (const [index, size] of sizes.entries()) {
  const row = 6 + index * 16
  header[row] = header[row + 1] = size % 256
  header.writeUInt16LE(1, row + 4)
  header.writeUInt16LE(32, row + 6)
  header.writeUInt32LE(frames[index].length, row + 8)
  header.writeUInt32LE(offset, row + 12)
  offset += frames[index].length
}
await writeFile(asset('aimatterlab.ico'), Buffer.concat([header, ...frames]))
