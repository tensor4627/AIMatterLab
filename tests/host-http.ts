import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { DshHttpIncomingRequest, DshHttpServerResponse, DshPluginContext } from '../src/host/dsh-types.ts'

export type HttpRoute = Parameters<NonNullable<DshPluginContext['webServer']>['register']>[0]

export async function invokeHttp(
  routes: HttpRoute[],
  method: string,
  url: string,
  body?: unknown,
) {
  const prefixRoute = routes.find((r) => url.startsWith(r.path))
  assert.ok(prefixRoute, `No route mounted for ${url}`)
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0)
  const req = Readable.from(payload.length > 0 ? [payload] : []) as unknown as DshHttpIncomingRequest & AsyncIterable<Buffer>
  Object.assign(req, { method, url, headers: { 'content-type': 'application/json' } })

  let statusCode = 200
  let outText = ''
  const headers: Record<string, string> = {}
  const res: DshHttpServerResponse = {
    get statusCode() { return statusCode },
    set statusCode(v: number) { statusCode = v },
    setHeader(k, v) { headers[k.toLowerCase()] = v },
    write(chunk) { outText += String(chunk); return true },
    end(chunk) { if (chunk) outText += String(chunk) },
  }
  await prefixRoute.handler(req, res)
  return { statusCode, headers, get body() { return outText }, json: () => JSON.parse(outText) as Record<string, any> }
}
