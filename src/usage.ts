export interface AgyRawUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface NormalizeAgyUsageOptions {
  llmRounds: number;
  latestStepContextTokens?: number;
  contextWindow?: number;
  isError?: boolean;
}

export interface NormalizedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
}

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Normalize agy's cumulative usage counters into a single Pi assistant-message usage.
 * agy reports cumulative prompt tokens across all LLM rounds of a tool loop; using that
 * directly as Pi's context watermark inflates it into a false context overflow.
 */
export function normalizeAgyUsage(raw: AgyRawUsage, opts: NormalizeAgyUsageOptions): NormalizedUsage {
  const rawInput = nonNegative(raw.inputTokens);
  const rawCacheRead = nonNegative(raw.cachedReadTokens);
  const rawCacheWrite = nonNegative(raw.cachedWriteTokens);
  const output = nonNegative(raw.outputTokens);
  const reasoning = nonNegative(raw.thoughtTokens);

  let input: number;
  let cacheRead: number;
  let cacheWrite: number;

  const latest = opts.latestStepContextTokens;
  if (typeof latest === "number" && Number.isFinite(latest) && latest > 0) {
    const promptTotal = rawInput + rawCacheRead;
    if (promptTotal > 0) {
      input = Math.round((latest * rawInput) / promptTotal);
      cacheRead = Math.max(0, Math.round(latest) - input);
    } else {
      input = Math.round(latest);
      cacheRead = 0;
    }
    cacheWrite = 0;
  } else {
    const rounds = opts.llmRounds > 1 ? Math.max(1, Math.floor(opts.llmRounds)) : 1;
    input = rounds > 1 ? Math.round(rawInput / rounds) : rawInput;
    cacheRead = rounds > 1 ? Math.round(rawCacheRead / rounds) : rawCacheRead;
    cacheWrite = rounds > 1 ? Math.round(rawCacheWrite / rounds) : rawCacheWrite;
  }

  const contextWindow = opts.contextWindow;
  if (
    !opts.isError &&
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    opts.llmRounds > 1
  ) {
    const cap = Math.floor(contextWindow * 0.92);
    const promptContext = input + cacheRead;
    if (promptContext > cap) {
      const scaledInput = cap > 0 ? Math.floor((input * cap) / promptContext) : 0;
      input = scaledInput;
      cacheRead = Math.max(0, cap - scaledInput);
    }
  }

  const totalTokens = input + output + cacheRead + cacheWrite;
  return { input, output, cacheRead, cacheWrite, reasoning, totalTokens };
}

const RETRY_EXHAUSTED_NOTE = (count: number) =>
  `（插件已自动重试 ${count} 次仍失败，已停止自动重试，请稍后手动重试或切换模型）`;

function sanitizeRetryableText(source: string): string {
  let text = source;
  const replace = (pattern: RegExp, replacement: string) => {
    text = text.replace(pattern, replacement);
  };

  // HTTP status codes must not remain standalone: "503" -> "HTTP503", where the
  // case-insensitive Pi lookbehind (?<![a-z0-9]) sees the preceding "P".
  replace(/\bHTTP\s+(?=(?:429|500|502|503|504|520|524|525)(?![0-9]))/giu, "HTTP");
  replace(/(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])/giu, "HTTP$&");

  replace(/exceeded request buffer limit while retrying upstream/giu, "上游重试缓冲超限");
  replace(/unable to forward upstream/giu, "上游转发失败");
  replace(/upstream[_\s-]*sse[_\s-]*stream[_\s-]*failed/giu, "上游流式响应失败");
  replace(/upstream[_\s-]*stream[_\s-]*read[_\s-]*error/giu, "上游流读取失败");
  replace(/upstream[._\s-]*request[._\s-]*failed/giu, "上游请求失败");
  replace(/upstream[._\s-]*connect(?:ion)?/giu, "上游连接");
  replace(/upstream[._\s-]*sse[._\s-]*stream[._\s-]*failed/giu, "上游流式响应失败");
  replace(/provider[._\s-]*finish_reason:\s*error/giu, "提供方结束原因为错误");
  replace(/provider[._\s-]*stopped with:\s*malformed_response/giu, "提供方返回格式异常");
  replace(/provider[._\s-]*stopped with:\s*error/giu, "提供方异常停止");
  replace(/provider[._\s-]*returned[._\s-]*(?:an[._\s-]*)?error/giu, "上游提供方返回错误");
  replace(/"type"\s*:\s*"api_error"/giu, '"type":"api-failure"');
  replace(/\bapi_error\b/giu, "api-failure");
  replace(/stream disconnected before completion/giu, "流在完成前断开");
  replace(/stream ended before message_stop/giu, "流提前结束");
  replace(/stream ended before a terminal response event/giu, "流提前结束");
  replace(/stream was interrupted/giu, "流式响应中断");
  replace(/http\/?2 stream failed/giu, "HTTP2 流失败");
  replace(/http2 request did not get a response/giu, "HTTP2 请求无响应");
  replace(/cut short after the reply had begun/giu, "回复中途被截断");
  replace(/ended the response before it was complete/giu, "响应提前结束");
  replace(/reported a failure while generating the response/giu, "生成响应时报错");
  replace(/pending stream has been canceled/giu, "待处理流已取消");
  replace(/stopped before completing the response/giu, "响应未完成即停止");
  replace(/returned an empty response/giu, "返回空响应");
  replace(/websocket[._\s-]*connection[._\s-]*limit[._\s-]*reached/giu, "WebSocket 连接达到上限");
  replace(/websocket[._\s-]*(?:closed|error)/giu, "WebSocket 连接异常");
  replace(/connection to the provider was reset/giu, "上游连接被重置");
  replace(/connection reset by peer/giu, "连接被对端重置");
  replace(/socket connection was closed/giu, "套接字连接已关闭");
  replace(/socket hang up/giu, "套接字连接中断");
  replace(/request to \S+ failed,\s*reason:/giu, "请求失败，原因：");
  replace(/reset before headers/giu, "响应头前连接中断");
  replace(/other side closed/giu, "对端已关闭连接");
  replace(/fetch failed/giu, "网络请求失败");
  replace(/\bgetaddrinfo\b/giu, "地址解析");
  replace(/\bEAI_AGAIN\b/giu, "DNS 暂时失败");
  replace(/\bENOTFOUND\b/giu, "域名解析失败");
  replace(/\bECONNRESET\b/giu, "连接被重置");
  replace(/\bECONNABORTED\b/giu, "连接被中止");
  replace(/\bECONNREFUSED\b/giu, "连接被拒绝");
  replace(/\bETIMEDOUT\b/giu, "连接超时");
  replace(/\bEPIPE\b/giu, "管道断开");
  replace(/throttling error:/giu, "限流错误：");
  replace(/rate[\s._-]*increased[\s._-]*too[\s._-]*quickly/giu, "请求频率增长过快");
  replace(/rate[\s._-]*limit/giu, "限流");
  replace(/too many requests/giu, "请求过于频繁");
  replace(/servers? are currently busy/giu, "服务当前繁忙");
  replace(/currently experiencing high demand/giu, "当前需求过高");
  replace(/model is at capacity/giu, "模型容量已满");
  replace(/admission ceiling/giu, "排队上限");
  replace(/overloaded/giu, "服务过载");
  replace(/\bserver_busy\b/giu, "服务繁忙");
  replace(/server[\s._-]*error/giu, "服务端错误");
  replace(/internal[\s._-]*error/giu, "内部错误");
  replace(/network[\s._-]*error/giu, "网络错误");
  replace(/connection[\s._-]*(?:is[\s._-]*)?(?:temporarily[\s._-]*)?(?:closed|reset|refused|lost|error)/giu, "连接异常");
  replace(/\bconnection[\s._-]*error\b/giu, "连接异常");
  replace(/unavailable/giu, "不可用");
  replace(/temporarily/giu, "暂时");
  replace(/please retry your request/giu, "请求未完成");
  replace(/try your request again/giu, "请求未完成");
  replace(/you can retry your request/giu, "请求未完成");
  replace(/repeat the request later/giu, "请稍后重新发起");
  replace(/retry delay/giu, "重试等待");
  replace(/ResourceExhausted/giu, "资源耗尽");
  replace(/subscription_sharing_usage_unavailable/giu, "订阅共享额度暂不可用");
  replace(/subscription_sharing_user_unavailable/giu, "订阅用户暂不可用");
  replace(/ended without/giu, "响应提前结束，缺少必要片段");
  replace(/timed?\s*out/giu, "超时");
  replace(/timeout/giu, "超时");
  replace(/\bterminated\b/giu, "连接已终止");

  return text;
}

/**
 * Sanitize a final error string so Pi's isRetryableAssistantError returns false and Pi
 * does not start a second 3x outer retry loop after plugin retries are exhausted.
 */
export function preventOuterPiRetry(message: string, retriesExhausted?: number): string {
  let safe = sanitizeRetryableText(message ?? "");
  if (retriesExhausted && retriesExhausted > 0) {
    safe = `${safe}${RETRY_EXHAUSTED_NOTE(retriesExhausted)}`;
  }
  return safe;
}
