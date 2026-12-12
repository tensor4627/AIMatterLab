export interface DshCommandResult {
  readonly kind: 'success' | 'error'
  readonly text?: string
}

export interface DshAgentSessionHeader {
  readonly id: string
  readonly cwd?: string
  readonly origin?: string
  readonly parentSession?: string
}

export interface DshAgentSession {
  readonly id: string
  readonly header: DshAgentSessionHeader
}

export interface DshAgentLike {
  readonly id: string
  readonly session?: DshAgentSession
}

export interface DshCommandInvocation {
  readonly commandId: string
  readonly agent: unknown
  readonly rawInput: string
  readonly signal: AbortSignal
}

export interface DshCommandDefinition {
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint?: string }
  readonly handler: (invocation: DshCommandInvocation) => DshCommandResult | Promise<DshCommandResult>
}

export interface DshCommandsService {
  register(definition: DshCommandDefinition): () => void
}

interface DshSkillMetadata {
  readonly name: string
  readonly description: string
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean }
  readonly provider: string
  readonly source: string
  readonly resourceBase?: { readonly kind: 'directory'; readonly path: string }
}

export interface DshSkillCandidate extends DshSkillMetadata {
  readonly rank: number
  readonly locator?: URL | string
}

export interface DshSkillDefinition extends DshSkillMetadata {
  readonly content: string
}

// DSH passes the viewing agent as the scope. A preset or global view has no session.
export interface DshSessionScope {
  readonly session?: Pick<DshAgentSession, 'id'>
}

export type IsSessionEnabled = (scope?: DshSessionScope) => boolean

export interface DshSkillProvider {
  readonly name: string
  list(options?: { readonly scope?: DshSessionScope }): Promise<readonly DshSkillCandidate[]>
  get(candidate: DshSkillCandidate, options?: { readonly scope?: DshSessionScope }): Promise<DshSkillDefinition | undefined>
}

export interface DshSkillRegistry {
  registerProvider(factory: (control: { invalidate(): void }) => DshSkillProvider): () => void
}

export interface DshToolExecution {
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: DshAgentLike
  readonly signal: AbortSignal
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: unknown) => Array<{ readonly type: 'text'; readonly text: string }>
  }
  readonly execute: (args: unknown, exec: DshToolExecution) => Promise<unknown>
  readonly isConcurrencySafe?: (args: unknown) => boolean
}

export interface DshToolsService {
  register(definition: DshToolDefinition, options: { when(context: { agent?: DshSessionScope }): boolean }): () => void
  include?(source: {
    get(name: string, scope?: DshSessionScope): DshToolDefinition | undefined
    getAll(scope?: DshSessionScope): readonly DshToolDefinition[]
  }): () => void
}

export interface DshWorkingDirectoryService {
  get(session: DshAgentSession): string
}

export interface DshSystemPromptAssembleContext extends DshSessionScope {
  readonly agent?: DshAgentLike
  readonly scope?: DshSessionScope
}

export interface DshSystemPromptService {
  section?(definition: {
    readonly name: string
    readonly order: number
    readonly text: string | ((context: DshSystemPromptAssembleContext) => string)
    readonly interpolate?: boolean
  }): () => void
  context?(definition: {
    readonly name: string
    readonly order: number
    readonly text: (context: DshSystemPromptAssembleContext) => string
    readonly interpolate?: boolean
    readonly required?: boolean
  }): () => void
}

export interface DshHttpIncomingRequest {
  readonly method?: string
  readonly url?: string
  readonly headers: Record<string, string | string[] | undefined>
  on?(event: string, listener: (...args: unknown[]) => void): void
}

export interface DshHttpServerResponse {
  statusCode: number
  readonly writableNeedDrain?: boolean
  readonly destroyed?: boolean
  setHeader(name: string, value: string): void
  write?(chunk: string | Uint8Array): boolean
  flushHeaders?(): void
  end(chunk?: string | Uint8Array): void
}

export interface DshWebServerService {
  register(route: {
    readonly kind: 'exact' | 'prefix'
    readonly path: string
    readonly handler: (req: DshHttpIncomingRequest & AsyncIterable<Buffer>, res: DshHttpServerResponse) => void | Promise<void>
  }): () => void
}

export interface DshConnectionService {
  requestRejection?(request: DshHttpIncomingRequest): 401 | 403 | undefined
  admit?(request: DshHttpIncomingRequest):
    | { readonly rejection: 401 | 403 | 503 }
    | { readonly peer: { readonly principal: { readonly kind: string } } }
}

export interface DshPluginContext {
  readonly commands: DshCommandsService
  readonly skills?: DshSkillRegistry
  readonly tools?: DshToolsService
  readonly workingDirectory?: DshWorkingDirectoryService
  readonly systemPrompt?: DshSystemPromptService
  readonly webServer?: DshWebServerService
  readonly connection?: DshConnectionService
  readonly inject?: (deps: readonly string[], callback: (ctx: DshPluginContext) => void | (() => void)) => void
  readonly get?: <T = unknown>(serviceName: string) => T | undefined
  readonly effect?: (callback: () => void | (() => void), label?: string) => void | (() => void)
  readonly on?: (event: string, listener: (...args: unknown[]) => void) => () => void
}

export function resolveHostService<K extends keyof DshPluginContext & string>(
  ctx: DshPluginContext,
  key: K,
): DshPluginContext[K] | undefined {
  if (typeof ctx.get === 'function') {
    return ctx.get<DshPluginContext[K]>(key)
  }
  return ctx[key]
}
