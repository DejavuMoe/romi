// What the Hub says in English, as the interface's own wording. The key is the
// status and the Hub's exact text; the value is a source text for T().
const WORDING: Record<string, string> = {
  "401 invalid account or password": "账号或密码不正确",
  // The Hub locks sign-in out for fifteen minutes (auth.rs).
  "429 too many attempts, try again later": "尝试次数过多，请 15 分钟后再试",
  "401 sign-in required": "登录已失效，请重新登录",
  "403 registration is closed": "注册窗口已关闭",
  "404 no such node": "节点不存在",
}

/** The message for a refusal: a source text, read through T() where it is shown. */
function wording(status: number, raw: string, plain: boolean): string {
  const text = raw.trim()
  const known = WORDING[`${status} ${text}`]
  if (known) return known
  // An extractor refuses a missing session with no body at all.
  if (status === 401 && !text) return WORDING["401 sign-in required"]
  // The Hub answers in plain text, and what it says about a refused or failed
  // request is for the reader. Anything else came from a proxy in front of it.
  return text && plain ? text : `服务暂时不可用（${status}）`
}

export class ApiError extends Error {
  status: number
  /** The response body as it arrived, for the console; `message` is what to show. */
  raw: string
  constructor(status: number, raw: string, message = wording(status, raw, true)) {
    super(message)
    this.status = status
    this.raw = raw
  }
}

/** The error for a request that never got an answer. */
export const unreachable = (e: unknown) => new ApiError(0, String((e as Error)?.message ?? e), "无法连接到服务")

/** The error for an answer that is not a success, worded as above. */
export async function refusal(res: Response): Promise<ApiError> {
  const raw = await res.text()
  const plain = (res.headers.get("content-type") ?? "text/plain").startsWith("text/plain")
  return new ApiError(res.status, raw, wording(res.status, raw, plain))
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      headers: init?.body ? { "content-type": "application/json", ...init?.headers } : init?.headers,
    })
  } catch (e) {
    // A request the caller aborted is not a failure to report.
    if (init?.signal?.aborted || (e as Error)?.name === "AbortError") throw e
    throw unreachable(e)
  }
  if (!res.ok) throw await refusal(res)
  return res.status === 204 ? (undefined as T) : res.json()
}
