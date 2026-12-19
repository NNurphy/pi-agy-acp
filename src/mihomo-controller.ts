/**
 * Minimal Mihomo external-controller client for hot switching an external proxy group.
 *
 * Every request connects straight to the controller URL with Node's http/https modules —
 * never through HTTP(S)_PROXY / ALL_PROXY. The controller is usually loopback, and switching
 * away from a dead node must keep working even when the ambient proxy is broken.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

export const MIHOMO_HEALTH_URL = "https://www.gstatic.com/generate_204";
export const MIHOMO_DELAY_TIMEOUT_MS = 5000;

export interface MihomoControllerOptions {
  secret?: string;
  /** Request timeout, not the node-delay timeout. */
  timeoutMs?: number;
}

export interface MihomoGroupState {
  name: string;
  now?: string;
  all: string[];
}

export interface MihomoDelayResult {
  ok: boolean;
  delayMs?: number;
  error?: string;
}

interface RawResponse {
  statusCode: number;
  text: string;
}

function parseJsonError(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === "string") return parsed.message;
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    // plain text body
  }
  return trimmed.slice(0, 300);
}

function controllerRequest(
  controller: string,
  path: string,
  options: MihomoControllerOptions & { method?: string; body?: unknown } = {},
): Promise<RawResponse> {
  let base: URL;
  try {
    base = new URL(controller);
  } catch {
    return Promise.reject(new Error(`Mihomo controller 地址不合法：${controller}`));
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    return Promise.reject(new Error(`Mihomo controller 只支持 http/https：${controller}`));
  }

  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? 8000;
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (payload !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(payload));
  }
  if (options.secret) headers.Authorization = `Bearer ${options.secret}`;

  const prefix = base.pathname.replace(/\/$/u, "");
  const requestPath = `${prefix}${path.startsWith("/") ? path : `/${path}`}`;
  const transport = base.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    const req = transport(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port || (base.protocol === "https:" ? 443 : 80),
        method,
        path: requestPath,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => {
          const statusCode = res.statusCode ?? 0;
          if (statusCode >= 200 && statusCode < 300) {
            resolve({ statusCode, text });
            return;
          }
          const detail = parseJsonError(text);
          reject(new Error(`Mihomo controller ${statusCode}${detail ? `: ${detail}` : ""}`));
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`请求 Mihomo controller 超时（${timeoutMs}ms）`));
    });
    req.on("error", (error) => {
      reject(new Error(`无法连接 Mihomo controller ${base.host}: ${(error as Error).message}`));
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function requestJson<T>(controller: string, path: string, options: MihomoControllerOptions & { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await controllerRequest(controller, path, options);
  if (!response.text.trim()) return undefined as T;
  try {
    return JSON.parse(response.text) as T;
  } catch {
    throw new Error("Mihomo controller 返回了无法解析的内容");
  }
}

/** GET /proxies/{group}: current node (`now`) and the group's own candidate list (`all`). */
export async function readMihomoGroup(
  controller: string,
  group: string,
  options: MihomoControllerOptions = {},
): Promise<MihomoGroupState> {
  const data = await requestJson<Record<string, unknown>>(
    controller,
    `/proxies/${encodeURIComponent(group)}`,
    options,
  );
  if (!data || typeof data !== "object") throw new Error(`策略组「${group}」返回内容为空`);
  const rawAll = (data as { all?: unknown }).all;
  const all = Array.isArray(rawAll)
    ? [...new Set(rawAll.filter((item): item is string => typeof item === "string" && item.trim().length > 0))]
    : [];
  if (!all.length) throw new Error(`策略组「${group}」没有可选节点`);
  return {
    name: typeof data.name === "string" ? data.name : group,
    now: typeof data.now === "string" ? data.now : undefined,
    all,
  };
}

/** GET /proxies/{node}/delay?timeout=5000&url=… — optional latency probe through the controller. */
export async function checkMihomoNodeDelay(
  controller: string,
  node: string,
  options: MihomoControllerOptions = {},
): Promise<MihomoDelayResult> {
  const query = new URLSearchParams({
    timeout: String(MIHOMO_DELAY_TIMEOUT_MS),
    url: MIHOMO_HEALTH_URL,
  });
  try {
    const data = await requestJson<{ delay?: unknown }>(
      controller,
      `/proxies/${encodeURIComponent(node)}/delay?${query.toString()}`,
      { ...options, timeoutMs: options.timeoutMs ?? 8000 },
    );
    const delay = typeof data?.delay === "number" && data.delay > 0 ? data.delay : undefined;
    return delay === undefined ? { ok: false, error: "没有返回有效延迟" } : { ok: true, delayMs: delay };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** PUT /proxies/{group} with {"name": node} — hot switch without restarting the engine. */
export async function switchMihomoGroupNode(
  controller: string,
  group: string,
  node: string,
  options: MihomoControllerOptions = {},
): Promise<void> {
  const name = node.trim();
  if (!name) throw new Error("节点不能为空");
  await controllerRequest(controller, `/proxies/${encodeURIComponent(group)}`, {
    ...options,
    method: "PUT",
    body: { name },
  });
}
