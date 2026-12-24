interface PagesContext<Env = Record<string, unknown>> {
  request: Request
  env: Env
  params: Record<string, string | string[]>
  waitUntil(promise: Promise<unknown>): void
  next(input?: Request | string, init?: RequestInit): Promise<Response>
  data: Record<string, unknown>
}

type PagesFunction<Env = Record<string, unknown>> = (
  context: PagesContext<Env>,
) => Response | Promise<Response>
