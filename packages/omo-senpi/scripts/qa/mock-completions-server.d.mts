export declare function startMockCompletionsServer<Body = unknown>(options: {
  readonly steps: readonly unknown[]
  readonly onRequest?: (body: Body) => unknown
  readonly requestLogPath?: string
  readonly classifyRequest?: (body: Body) => unknown
}): { readonly ready: Promise<string>; close(): unknown }
