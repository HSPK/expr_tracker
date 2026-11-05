import type uPlot from "uplot";
import type {ChartSettings} from "./chart-settings";
import {runColor} from "./theme";

function fitText(context: CanvasRenderingContext2D, text: string, width: number) {
  if (context.measureText(text).width <= width) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (context.measureText(text.slice(0, middle) + "…").width <= width) low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low) + "…";
}

export async function exportChartPng(chart: uPlot, metric: string, runs: {name: string; color: string; dash: number[]}[], theme: "light" | "dark", settings: ChartSettings) {
  const card = chart.root.closest<HTMLElement>("[data-metric]")!;
  const style = getComputedStyle(card);
  const ratio = chart.ctx.canvas.width / chart.width;
  const view = [settings.aggregation ? settings.aggregation.mode.toUpperCase() : "",
    settings.smoothing ? `EMA ${settings.smoothing}` : "", settings.scale === "log" ? "Log Y" : ""].filter(Boolean).join(" · ");
  const header = 34 + runs.length * 17 + (view ? 16 : 0);
  const canvas = document.createElement("canvas");
  canvas.width = chart.ctx.canvas.width;
  canvas.height = Math.ceil((header + chart.height + 8) * ratio);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("PNG export is unavailable");
  context.scale(ratio, ratio);
  context.fillStyle = style.backgroundColor;
  context.fillRect(0, 0, chart.width, canvas.height / ratio);
  context.fillStyle = style.color;
  context.font = `600 12px ${style.fontFamily}`;
  context.fillText(fitText(context, metric, chart.width - 24), 12, 20);
  context.font = `11px ${style.fontFamily}`;
  runs.forEach((run, index) => {
    const y = 38 + index * 17;
    context.strokeStyle = runColor(run.color, theme);
    context.lineWidth = 2;
    context.setLineDash(run.dash);
    context.beginPath();
    context.moveTo(12, y - 4);
    context.lineTo(22, y - 4);
    context.stroke();
    context.setLineDash([]);
    context.fillStyle = style.color;
    context.fillText(fitText(context, run.name, chart.width - 42), 28, y);
  });
  if (view) context.fillText(view, 12, header - 6);
  context.drawImage(chart.ctx.canvas, 0, header, chart.width, chart.height);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => {
    if (value) resolve(value); else reject(new Error("Could not encode PNG"));
  }, "image/png"));
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${metric.replace(/[^\w.-]+/g, "_") || "chart"}.png`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
