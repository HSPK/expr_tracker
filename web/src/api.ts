export type ChartAxis = "step" | "time" | "relative";

export interface LogFile {
  name: string;
  kind: "metrics" | "spans";
  stream: string | null;
  rank: number;
}

export interface Run {
  root: string;
  id: string;
  name: string;
  project: string;
  bytes: number;
  modified: number;
  files: LogFile[];
}

export interface RunDetails {
  version?: string | null;
  run: Run;
  config: Record<string, unknown>;
  summary: Record<string, unknown>;
  metrics: string[];
  rows: number;
  warnings: string[];
}

export interface History {
  x: number[];
  series: {metric: string; values: (number | null)[]; nonfinite: number}[];
  total: number;
  warnings: string[];
}

export interface Records {
  records: Record<string, unknown>[];
  next: string | null;
  warnings: string[];
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

class InvalidApiResponseError extends Error {
  constructor(path: string, readonly status: number, html: boolean) {
    super(`${path}: ${html ? "HTML returned instead of JSON" : "Invalid JSON response"} (HTTP ${status}).`);
  }
}

export function apiUrl(path: string, params: Record<string, string | number | undefined> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return `${path}${query.size ? `?${query}` : ""}`;
}

export async function get<T>(path: string, params: Record<string, string | number | undefined> = {}, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(apiUrl(path, params), {signal, cache: "no-store", headers: {Accept: "application/json"}});
    try {
      return await readResponse<T>(response, path);
    } catch (error) {
      if (!(error instanceof InvalidApiResponseError) || attempt >= 1 || signal?.aborted ||
          ![200, 304, 502, 503, 504].includes(error.status)) throw error;
    }
  }
}

export async function put<T>(path: string, value: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: "PUT", headers: {"Content-Type": "application/json", Accept: "application/json"},
    body: JSON.stringify(value), signal, cache: "no-store",
  });
  return readResponse<T>(response, path);
}

async function readResponse<T>(response: Response, path: string): Promise<T> {
  if (response.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("et-auth-expired"));
  const text = await response.text();
  let body: T;
  try {
    body = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    if (response.status === 401) throw new ApiError(401, "Sign in with your access key");
    throw new InvalidApiResponseError(path, response.status, /^\s*</.test(text));
  }
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : "";
    throw new ApiError(response.status, message || `Request failed (${response.status})`);
  }
  return body;
}

export async function getRunMetadata(run: Run & {source: string}, signal?: AbortSignal): Promise<RunDetails | null> {
  const sources = run.files.some(file => file.name === run.source) ? [run.source, undefined] : [undefined];
  const params = {root: run.root, run: run.id, metadata_only: "true"};
  for (const file of sources) {
    try {
      const value = await get<RunDetails>("/api/run", {...params, file}, signal);
      return file === undefined && value.run.files.some(file => file.name === run.source)
        ? await get<RunDetails>("/api/run", {...params, file: run.source}, signal) : value;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    }
  }
  return null;
}

export function display(value: unknown): string {
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record["$et.nonfinite"] === "string") return record["$et.nonfinite"];
    if (typeof record["$et.integer"] === "string") return record["$et.integer"];
    if (typeof record["$et.number"] === "string") return record["$et.number"];
    return JSON.stringify(value, null, 2);
  }
  return value === null ? "null" : String(value);
}

export function nearestIndex(values: ArrayLike<number>, target: number): number | null {
  if (!values.length || !Number.isFinite(target)) return null;
  let low = 0;
  let high = values.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low > 0 && target - values[low - 1] <= values[low] - target ? low - 1 : low;
}

export function align(histories: History[], metric: string): {x: number[]; ys: (number | undefined)[][]} {
  const series = histories.map(history => {
    const values = history.series.find(series => series.metric === metric)?.values;
    const points = new Map<number, number>();
    history.x.forEach((axis, index) => {
      const value = values?.[index];
      if (typeof value === "number" && Number.isFinite(value)) points.set(axis, value);
    });
    return points;
  });
  const x = [...new Set(series.flatMap(points => [...points.keys()]))].sort((a, b) => a - b);
  // Undefined positions let uPlot connect each run's finite observations.
  const ys = series.map(points => x.map(axis => points.get(axis)));
  return {x, ys};
}
