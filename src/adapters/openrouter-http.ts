// L2D v2.1 OpenRouter HTTP adapter. Direct HTTP, not delegated; Stage 2 requires an authorization/lease/allowlist-bound grant.
import type {
  AIBackendAdapter,
  AIExecution,
  AIEvent,
  AIRequest,
  AuthStatus,
  BackendConfig,
  BackendInfo,
  WorkspaceRef,
} from './contract.js'
import { readKeystorePreflight } from './keystore.js'
import { assertStage2Grant, type Stage2Grant } from './stage2-grant.js'

export class Stage2RequiredError extends Error {
  constructor(method: string) {
    super(`stage2_required:${method}`)
    this.name = 'Stage2RequiredError'
  }
}

export type OpenRouterAIRequest = AIRequest & {
  stage2Grant?: Stage2Grant
  stage2Expected?: Stage2Grant
}

export type OpenRouterAIExecution = AIExecution & {
  stage2Grant?: Stage2Grant
  stage2Expected?: Stage2Grant
}

export class OpenRouterHTTPAdapter implements AIBackendAdapter {
  readonly id = 'openrouter-http' as const
  private readonly executor: (request: OpenRouterAIRequest) => Promise<AIExecution>
  private readonly streamExecutor: (execution: OpenRouterAIExecution) => AsyncIterable<AIEvent>

  constructor(
    executor?: (request: OpenRouterAIRequest) => Promise<AIExecution>,
    streamExecutor?: (execution: OpenRouterAIExecution) => AsyncIterable<AIEvent>,
  ) {
    this.executor = executor ?? (async () => { throw new Stage2RequiredError('execute') })
    this.streamExecutor = streamExecutor ?? (async function* () { throw new Stage2RequiredError('stream') })
  }

  async discover(): Promise<BackendInfo> {
    return {
      id: 'openrouter-http',
      installed: true,
      binaryPath: null,
      source: 'none',
      version: 'openrouter/http',
      headlessCapabilities: ['json_stream'],
    }
  }

  async checkAuthentication(): Promise<AuthStatus> {
    const preflight = await readKeystorePreflight('openrouter')
    return {
      state: preflight.configured ? 'configured' : 'unconfigured',
      delegated: false,
      method: 'keystore',
      source: 'keystore',
      indicators: preflight.configured ? ['keystore:openrouter'] : [],
    }
  }

  async prepare(workspace: WorkspaceRef): Promise<BackendConfig> {
    if (!workspace.rootDir || !workspace.name) throw new Error('workspace_ref_invalid')
    return { id: 'openrouter-http', configPaths: [] }
  }

  async execute(request: OpenRouterAIRequest): Promise<OpenRouterAIExecution> {
    if (!request.stage2Grant) throw new Stage2RequiredError('execute')
    assertStage2Grant(request.stage2Grant, request.stage2Expected)
    const execution = await this.executor(request)
    return {
      ...execution,
      stage2Grant: request.stage2Grant,
      stage2Expected: request.stage2Expected,
    }
  }

  async *stream(execution: AIExecution): AsyncIterable<AIEvent> {
    const grantExecution = execution as OpenRouterAIExecution
    if (!grantExecution.stage2Grant) throw new Stage2RequiredError('stream')
    assertStage2Grant(grantExecution.stage2Grant, grantExecution.stage2Expected)
    yield* this.streamExecutor(grantExecution)
  }

  async terminate(execution: AIExecution): Promise<void> {
    const grantExecution = execution as OpenRouterAIExecution
    if (!grantExecution.stage2Grant) throw new Stage2RequiredError('terminate')
    assertStage2Grant(grantExecution.stage2Grant, grantExecution.stage2Expected)
  }
}
