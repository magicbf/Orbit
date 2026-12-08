import type { FastifyInstance } from 'fastify';

export interface HttpResponse {
  status: number;
  body: any;
  headers: Record<string, string>;
}

export interface RequestOptions {
  /** Socket address the request appears to come from. */
  ip?: string;
}

type Call = (url: string, body?: unknown, token?: string, opts?: RequestOptions) => Promise<HttpResponse>;

export interface HttpClient {
  get: Call;
  post: Call;
  put: Call;
  del: Call;
}

/** JSON requests over `app.inject`; a token becomes `Authorization: Bearer <token>`. */
export function http(app: FastifyInstance): HttpClient {
  const call =
    (method: 'GET' | 'POST' | 'PUT' | 'DELETE'): Call =>
    async (url, body, token, opts) => {
      const headers: Record<string, string> = {};
      if (token !== undefined) headers['authorization'] = `Bearer ${token}`;
      const res = await app.inject({
        method,
        url,
        headers,
        ...(body === undefined ? {} : { payload: body as object }),
        ...(opts?.ip === undefined ? {} : { remoteAddress: opts.ip }),
      });
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      let parsed: any = undefined;
      if (res.body.length > 0) {
        try {
          parsed = JSON.parse(res.body);
        } catch {
          parsed = res.body;
        }
      }
      return { status: res.statusCode, body: parsed, headers: out };
    };
  return { get: call('GET'), post: call('POST'), put: call('PUT'), del: call('DELETE') };
}
