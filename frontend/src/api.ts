const env = (import.meta as unknown as { env: Record<string, string | undefined> }).env;

export const API_URLS = {
  core: env.VITE_CORE_API_URL || '/api/core',
  alloc: env.VITE_ALLOCATION_SVC_URL || '/api/alloc',
  examOps: env.VITE_EXAM_OPS_SVC_URL || '/api/exam-ops',
  read: env.VITE_RESULT_READ_SVC_URL || '/api/read',
  notify: env.VITE_NOTIFY_SVC_URL || '/api/notify',
  sim: env.VITE_SIMULATORS_URL || '/api/sim',
};

export interface DemoUser {
  id: string;
  email: string;
  name: string;
  role: string;
  department_id?: string | null;
}

export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T;
  correlationId: string | null;
}

export async function apiCall<T = unknown>(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    token?: string | null;
    body?: unknown;
    correlationId?: string;
  } = {}
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {};
  if (options.token) headers['authorization'] = `Bearer ${options.token}`;
  if (options.correlationId) headers['x-correlation-id'] = options.correlationId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const correlationId = res.headers.get('x-correlation-id');
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = { raw: text } as unknown as T;
  }

  return {
    ok: res.ok,
    status: res.status,
    data,
    correlationId,
  };
}
