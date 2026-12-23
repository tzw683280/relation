/**
 * 最小 ZIP 写入器（store 模式，不压缩）。
 *
 * 导出聊天记录时需要把媒体文件与文本一起打包，但项目不引入压缩库；
 * 这里只实现 ZIP 规范中足够的子集：无压缩条目 + UTF-8 文件名 + 中央目录。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function dosDateTime(date: Date): { time: number; date: number } {
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

function safeName(name: string): string {
  return name
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/')
}

// Bit 3 allows writing the CRC and size after each entry. Only the central
// directory stays in memory. Fail before a ZIP32 offset can wrap.
export function streamZip(write: (chunk: Uint8Array) => Promise<void>) {
  const centrals: Uint8Array[] = []
  const stamp = dosDateTime(new Date())
  let offset = 0
  return {
    async entry(
      file: string,
      produce: (append: (v: string | Uint8Array) => Promise<void>) => Promise<void>,
    ) {
      const encoder = new TextEncoder()
      const nameBytes = encoder.encode(safeName(file))
      if (!nameBytes.length || nameBytes.length > 65535 || centrals.length >= 65534)
        throw new Error('文件数量或名称超出 ZIP 限制')
      const header = new Uint8Array(30 + nameBytes.length)
      const view = new DataView(header.buffer)
      view.setUint32(0, 0x04034b50, true)
      view.setUint16(4, 20, true)
      view.setUint16(6, 0x0808, true)
      view.setUint16(10, stamp.time, true)
      view.setUint16(12, stamp.date, true)
      view.setUint16(26, nameBytes.length, true)
      header.set(nameBytes, 30)
      await write(header)
      let size = 0,
        crc = 0xffffffff
      await produce(async (text) => {
        const bytes = typeof text === 'string' ? encoder.encode(text) : text
        size += bytes.byteLength
        if (offset + header.length + size + 16 >= 0xffffffff)
          throw new Error('ZIP 超出 4 GiB，请分批导出')
        for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255]! ^ (crc >>> 8)
        await write(bytes)
      })
      crc = (crc ^ 0xffffffff) >>> 0
      const descriptor = new DataView(new ArrayBuffer(16))
      descriptor.setUint32(0, 0x08074b50, true)
      descriptor.setUint32(4, crc, true)
      descriptor.setUint32(8, size, true)
      descriptor.setUint32(12, size, true)
      await write(new Uint8Array(descriptor.buffer))
      const central = new Uint8Array(46 + nameBytes.length)
      const centralView = new DataView(central.buffer)
      centralView.setUint32(0, 0x02014b50, true)
      centralView.setUint16(4, 20, true)
      centralView.setUint16(6, 20, true)
      centralView.setUint16(8, 0x0808, true)
      centralView.setUint16(10, 0, true)
      centralView.setUint16(12, stamp.time, true)
      centralView.setUint16(14, stamp.date, true)
      centralView.setUint32(16, crc, true)
      centralView.setUint32(20, size, true)
      centralView.setUint32(24, size, true)
      centralView.setUint16(28, nameBytes.length, true)
      centralView.setUint16(30, 0, true)
      centralView.setUint16(32, 0, true)
      centralView.setUint16(34, 0, true)
      centralView.setUint16(36, 0, true)
      centralView.setUint32(38, 0, true)
      centralView.setUint32(42, offset, true)
      central.set(nameBytes, 46)

      centrals.push(central)
      offset += header.length + size + 16
    },
    async finish() {
      const centralSize = centrals.reduce((n, v) => n + v.byteLength, 0)
      if (offset + centralSize + 22 >= 0xffffffff) throw new Error('ZIP 超出 4 GiB，请分批导出')
      for (const record of centrals) await write(record)
      const end = new DataView(new ArrayBuffer(22))
      end.setUint32(0, 0x06054b50, true)
      end.setUint16(8, centrals.length, true)
      end.setUint16(10, centrals.length, true)
      end.setUint32(12, centralSize, true)
      end.setUint32(16, offset, true)
      await write(new Uint8Array(end.buffer))
    },
  }
}
