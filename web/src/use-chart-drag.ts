import {useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent} from "react";

export interface ChartMoveHandlers {
  onMoveStart: (metric: string, event: PointerEvent<HTMLButtonElement>) => void;
  onMoveKey: (metric: string, event: KeyboardEvent<HTMLButtonElement>) => void;
}

interface Drag {
  metric: string;
  pointer: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  target: string | null;
  after: boolean;
  edge: number;
}

export function useChartDrag(metrics: string[], columns: number, page: number, pages: number, rows: number,
  changePage: (page: number) => void, reorder: (metric: string, target: string, after: boolean) => void) {
  const ref = useRef<HTMLElement>(null);
  const current = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  function update(next: Drag) {current.current = next; setDrag(next);}

  const cancel = useCallback(() => {
    const pointer = current.current?.pointer;
    current.current = null;
    setDrag(null);
    if (pointer !== undefined && ref.current?.hasPointerCapture(pointer)) ref.current.releasePointerCapture(pointer);
  }, []);

  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {if (event.key === "Escape") cancel();};
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [cancel]);

  useEffect(() => {
    if (!drag?.active || !drag.edge || page + drag.edge < 0 || page + drag.edge >= pages) return;
    const timer = setTimeout(() => {
      changePage(page + drag.edge);
      if (current.current) update({...current.current, target: null});
    }, 650);
    return () => clearTimeout(timer);
  }, [drag?.active, drag?.edge, page, pages, changePage]);

  function targetAt(x: number, y: number) {
    const slot = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-metric-slot]");
    const metric = slot?.dataset.metricSlot;
    if (!slot || slot.closest("section") !== ref.current || !metric || !metrics.includes(metric)) return null;
    const box = slot.getBoundingClientRect();
    return {metric, after: columns === 1 ? y > box.y + box.height / 2 : x > box.x + box.width / 2};
  }

  function start(metric: string, event: PointerEvent<HTMLButtonElement>) {
    if (current.current || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.currentTarget.focus();
    ref.current?.setPointerCapture(event.pointerId);
    update({metric, pointer: event.pointerId, startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY, active: false, target: null, after: false, edge: 0});
  }

  function move(event: PointerEvent<HTMLElement>) {
    const previous = current.current;
    if (!previous || previous.pointer !== event.pointerId) return;
    const active = previous.active || Math.hypot(event.clientX - previous.startX, event.clientY - previous.startY) >= 5;
    const box = ref.current!.getBoundingClientRect();
    const inside = event.clientY >= box.top && event.clientY <= box.bottom &&
      event.clientX >= box.left - 24 && event.clientX <= box.right + 24;
    const edge = active && inside ? event.clientX < box.left + 48 ? -1 : event.clientX > box.right - 48 ? 1 : 0 : 0;
    const target = active ? targetAt(event.clientX, event.clientY) : null;
    update({...previous, x: event.clientX, y: event.clientY, active, edge,
      target: target?.metric ?? null, after: target?.after ?? false});
  }

  function finish(event: PointerEvent<HTMLElement>) {
    const previous = current.current;
    if (!previous || previous.pointer !== event.pointerId) return;
    const target = previous.active ? targetAt(event.clientX, event.clientY) : null;
    cancel();
    if (target) reorder(previous.metric, target.metric, target.after);
  }

  function keyDown(metric: string, event: KeyboardEvent<HTMLButtonElement>) {
    const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1
      : event.key === "ArrowUp" ? -columns : event.key === "ArrowDown" ? columns : 0;
    if (!direction) return;
    event.preventDefault();
    const index = metrics.indexOf(metric);
    const next = Math.max(0, Math.min(metrics.length - 1, index + direction));
    if (index < 0 || next === index) return;
    reorder(metric, metrics[next], direction > 0);
    changePage(Math.floor(next / (columns * rows)));
  }

  return {ref, drag, start, move, finish, cancel, keyDown};
}
