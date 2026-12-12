import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { addAbortSignal, type Readable } from 'node:stream'

// The file and outer protocol each apply Base64. Keep each acknowledged file
// block within one physical PTY line so uploads cannot burst several lines
// into the PTY input buffer before the worker reads them.
const UPLOAD_CHUNK = 1536
type UploadOp = 'fput' | 'fdata' | 'fend'
type UploadAck = { op: UploadOp; offset: number; resolve: () => void; reject: (err: Error) => void }
type Download = { frame: (msg: unknown[]) => void; fail: (err: Error) => void }
type Send = (msg: unknown[]) => void
export type RelayProgress = (bytes: number, totalBytes?: number, verifying?: boolean) => void
const asError = (err: unknown): Error => err instanceof Error ? err : new Error(String(err))

export function relayFiles(ensureRelay: () => Promise<void>, nextId: () => number, send: Send, sendBestEffort: Send) {
  const acks = new Map<number, UploadAck>()
  const uploads = new Set<AbortController>()
  const downloads = new Map<number, Download>()

  return {
    dispatch(msg: unknown[]): boolean {
      const [type, id, val, extra] = msg
      if (type === 'fok' || type === 'ferr') {
        const ack = acks.get(Number(id))
        if (ack) {
          if (val !== ack.op) ack.reject(new Error(`Unexpected upload ACK: expected ${ack.op}, got ${String(val)}`))
          else if (type === 'ferr') ack.reject(new Error(`Remote file upload ${ack.op} failed: ${String(extra)}`))
          else if (extra !== ack.offset) ack.reject(new Error(`Remote file upload ${ack.op} ACK offset mismatch`))
          else ack.resolve()
        }
        return true
      }
      const download = downloads.get(Number(id))
      download?.frame(msg)
      return Boolean(download)
    },
    failAll(err: Error): void {
      for (const upload of uploads) upload.abort(err)
      for (const download of downloads.values()) download.fail(err)
    },
    async putStream(source: Readable, remotePath: string, timeoutMs = 600_000, beforeCommit?: Promise<number | void>,
      onProgress?: RelayProgress,
      target?: { readonly sourceName: string; readonly check?: () => void }) {
      const id = nextId()
      const abort = new AbortController()
      const { signal } = abort
      const deadline = setTimeout(() => abort.abort(new Error(`Remote file upload timed out after ${timeoutMs}ms`)), timeoutMs)
      // A producer may fail while the first ACK is still pending.
      const onSourceError = (err: Error): void => abort.abort(err)
      const detachSourceError = (): void => { source.off('error', onSourceError) }
      source.on('error', onSourceError)
      source.once('close', detachSourceError)
      addAbortSignal(signal, source)
      uploads.add(abort)
      void beforeCommit?.catch((err) => abort.abort(err))
      const wait = <T>(promise: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
        const onAbort = (): void => reject(signal.reason)
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
        void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
      })
      const sendOp = (op: UploadOp, offset: number, ...args: unknown[]) => new Promise<void>((resolve, reject) => {
        signal.throwIfAborted()
        const timer = setTimeout(() => settle(new Error(`Remote file upload op ${op} timed out`)), 30_000)
        const onAbort = (): void => settle(asError(signal.reason))
        const settle = (err?: Error): void => {
          clearTimeout(timer)
          acks.delete(id)
          signal.removeEventListener('abort', onAbort)
          if (err) reject(err)
          else resolve()
        }
        acks.set(id, { op, offset, resolve: () => settle(), reject: settle })
        signal.addEventListener('abort', onAbort, { once: true })
        try { send([op, id, ...args]) } catch (err) { settle(asError(err)) }
      })
      let started = false
      try {
        await wait(ensureRelay())
        signal.throwIfAborted()
        started = true
        await sendOp('fput', 0, remotePath, ...(target ? [target.sourceName] : []))
        let bytes = 0
        onProgress?.(bytes)
        const hash = createHash('sha256')
        for await (const chunk of source) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          for (let offset = 0; offset < buf.length; offset += UPLOAD_CHUNK) {
            signal.throwIfAborted()
            const piece = buf.subarray(offset, offset + UPLOAD_CHUNK)
            await sendOp('fdata', bytes + piece.length, bytes, piece.toString('base64'))
            hash.update(piece)
            bytes += piece.length
            onProgress?.(bytes)
          }
        }
        // The wire hash alone cannot detect data lost before the first fdata.
        // Even a tar.gz of an empty directory has a nonzero length.
        const produced = beforeCommit && await wait(beforeCommit)
        if (produced !== undefined && (!produced || produced !== bytes)) {
          throw new Error(`本地 tar 归档长度异常，生成 ${produced} 字节，远端确认 ${bytes} 字节。已中止上传。`)
        }
        target?.check?.()
        signal.throwIfAborted()
        onProgress?.(bytes, undefined, true)
        await sendOp('fend', bytes, bytes, hash.digest('hex'))
        return { bytes }
      } catch (err) {
        if (started) sendBestEffort(['fabort', id])
        if (!source.destroyed) source.destroy()
        throw signal.aborted ? signal.reason : err
      } finally {
        clearTimeout(deadline)
        uploads.delete(abort)
        if (!source.destroyed || source.closed) {
          source.off('close', detachSourceError)
          detachSourceError()
        }
      }
    },
    async getFile(remotePath: string, localPath: string, timeoutMs = 600_000, beforeCommit?: () => void, onProgress?: RelayProgress) {
      await ensureRelay()
      const parent = dirname(localPath)
      await mkdir(parent, { recursive: true })
      const tmp = join(parent, `.aimlab-download-${randomUUID()}`)
      const file = await open(tmp, 'wx', 0o600)
      const id = nextId()
      let commit = false
      let writing = Promise.resolve()
      try {
        const result = await new Promise<{ bytes: number }>((resolve, reject) => {
          let phase: 'opening' | 'receiving' | 'writing' | 'closed' = 'opening'
          let totalBytes: number | undefined
          let bytes = 0
          let received = 0
          let chunks: Buffer[] = []
          const digest = createHash('sha256')
          const finish = (error?: Error): void => {
            if (phase === 'closed') return
            phase = 'closed'
            clearTimeout(timer)
            downloads.delete(id)
            if (error) {
              sendBestEffort(['fcancel', id])
              reject(error)
            } else resolve({ bytes })
          }
          const requestNext = (): void => {
            phase = 'receiving'
            try { send(['fnext', id, bytes]) } catch (err) { finish(asError(err)) }
          }
          const timer = setTimeout(() => finish(new Error(`Remote file download timed out after ${timeoutMs}ms`)), timeoutMs)
          downloads.set(id, {
            fail: finish,
            frame: ([type, , value, hash]) => {
              if (type === 'error') { finish(new Error(String(value))); return }
              if (type === 'fready' && phase === 'opening') {
                if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) totalBytes = value
                onProgress?.(bytes, totalBytes)
                requestNext()
              } else if (type === 'data' && phase === 'receiving' && typeof value === 'string') {
                const piece = Buffer.from(value, 'base64')
                received += piece.length
                if (received > 16384) { finish(new Error('Remote file download window overflow')); return }
                chunks.push(piece)
              } else if (type === 'fmore' && phase === 'receiving' && received > 0 && value === bytes + received) {
                phase = 'writing'
                const block = Buffer.concat(chunks, received)
                received = 0; chunks = []
                writing = file.write(block).then(({ bytesWritten }) => {
                  if (phase === 'closed') return
                  if (bytesWritten !== block.length) throw new Error('Short local download write')
                  bytes += bytesWritten
                  digest.update(block)
                  onProgress?.(bytes, totalBytes)
                  requestNext()
                }).catch((err) => finish(asError(err)))
              } else if (type === 'fdone' && phase === 'receiving' && received === 0 && value === bytes && hash === digest.digest('hex')) {
                onProgress?.(bytes, totalBytes, true)
                finish()
              } else finish(new Error('Remote file download integrity or order mismatch'))
            },
          })
          try { send(['fget', id, remotePath]) } catch (err) { finish(asError(err)) }
        })
        await file.close()
        beforeCommit?.()
        await rename(tmp, localPath)
        commit = true
        return result
      } finally {
        if (!commit) {
          await writing
          await file.close().catch(() => {})
          await unlink(tmp).catch(() => {})
        }
      }
    },
  }
}
