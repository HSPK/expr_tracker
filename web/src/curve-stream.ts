export type StreamFrame =
  | {type: "start"; metrics: string[]; total: number; warnings: string[]}
  | {type: "points"; x: number[]; ys: (number | null)[][]}
  | {type: "end"; nonfinite: number[]; warnings: string[]}
  | {type: "error"; error: string};

export class CurveLoadError extends Error {
  constructor(message: string, public retryable = false) {
    super(message);
  }
}

export function isRetryable(error: unknown) {
  return error instanceof CurveLoadError ? error.retryable :
    error instanceof TypeError || (error instanceof Error && ["NetworkError", "AbortError"].includes(error.name));
}

export function curveErrorMessage(error: unknown) {
  return isRetryable(error) ? "Connection interrupted while loading curves. Retry to reconnect." :
    error instanceof Error ? error.message : String(error);
}

function pause(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {clearTimeout(timer); reject(new DOMException("Aborted", "AbortError"));};
    const timer = setTimeout(() => {signal.removeEventListener("abort", abort); resolve();}, delay);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, {once: true});
  });
}

export async function retryCurveRead<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      return await read();
    } catch (error) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (!isRetryable(error) || attempt >= 2) throw error;
      await pause(150 * (attempt + 1), signal);
    }
  }
}

export async function readCurveStream(response: Response, consume: (frame: StreamFrame) => void) {
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new CurveLoadError(body?.error || `HTTP ${response.status}`, [408, 429, 500, 502, 503, 504].includes(response.status));
  }
  if (!response.body) throw new CurveLoadError("Streaming response is unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let ended = false;
  function line(text: string) {
    if (!text.trim()) return;
    if (text.length > 2 * 1024 * 1024) throw new CurveLoadError("Stream frame exceeds 2 MiB");
    try {
      const frame: StreamFrame = JSON.parse(text);
      if (ended) throw new Error("Unexpected data after stream end");
      if (frame.type === "error") throw new Error(frame.error);
      consume(frame);
      ended = frame.type === "end";
    } catch (error) {
      throw new CurveLoadError(error instanceof Error ? error.message : "Invalid stream frame");
    }
  }
  try {
    while (true) {
      const {value, done} = await reader.read();
      buffer += decoder.decode(value, {stream: !done});
      let boundary;
      while ((boundary = buffer.indexOf("\n")) !== -1) {
        line(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 1);
      }
      if (buffer.length > 2 * 1024 * 1024) throw new CurveLoadError("Stream frame exceeds 2 MiB");
      if (ended) {
        if (buffer.trim()) throw new CurveLoadError("Unexpected data after stream end");
        return;
      }
      if (done) break;
    }
    if (buffer.trim()) {
      try {JSON.parse(buffer);} catch {throw new CurveLoadError("Curve stream ended before completion", true);}
      line(buffer);
    }
    if (!ended) throw new CurveLoadError("Curve stream ended before completion", true);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
