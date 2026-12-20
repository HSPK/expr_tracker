import type uPlot from "uplot";

export function selectionCursor(onStart: () => void) {
  let dragging = false;
  let chart: uPlot | undefined;
  let document: Document | undefined;
  let lastEvent: MouseEvent | undefined;
  let nativeUp: uPlot.Cursor.MouseListener | undefined;
  let frame: number | undefined;
  let pending: MouseEvent | undefined;

  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (!chart || !pending) return;
    const event = pending;
    pending = undefined;
    const bounds = chart.rect;
    chart.setCursor({left: event.clientX - bounds.left, top: event.clientY - bounds.top});
  }
  function move(event: MouseEvent) {
    if (!(event.buttons & 1)) {cancel(); return;}
    pending = lastEvent = event;
    frame ??= requestAnimationFrame(flush);
  }
  function finish() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    pending = undefined;
    dragging = false;
    if (chart) delete chart.root.dataset.selecting;
    document?.removeEventListener("mousemove", move);
    document?.removeEventListener("keydown", keydown);
    document?.defaultView?.removeEventListener("blur", cancel);
    chart = undefined;
    document = undefined;
    nativeUp = undefined;
    lastEvent = undefined;
  }
  function cancel() {
    if (!dragging) return;
    chart?.setSelect({left: 0, top: 0, width: 0, height: 0}, false);
    if (lastEvent) nativeUp?.(lastEvent);
    finish();
  }
  function keydown(event: KeyboardEvent) {
    if (event.key === "Escape") {event.preventDefault(); cancel();}
  }

  const bind: uPlot.Cursor.Bind = {
    mousedown: (self, target, handle) => event => {
      if (event.button !== 0 || event.target !== target) return null;
      chart = self;
      document = target.ownerDocument;
      dragging = true;
      lastEvent = event;
      chart.root.dataset.selecting = "true";
      onStart();
      document.addEventListener("mousemove", move);
      document.addEventListener("keydown", keydown);
      document.defaultView?.addEventListener("blur", cancel);
      handle(event);
      return null;
    },
    mouseup: (_self, _target, handle) => {
      nativeUp = handle;
      return event => {
        if (event.button !== 0) return null;
        if (dragging) {pending = event; flush();}
        handle(event);
        finish();
        return null;
      };
    },
    mousemove: (_self, target, handle) => event => {
      if (!dragging && event.target === target) handle(event);
      return null;
    },
    mouseleave: (_self, target, handle) => event => {
      if (!dragging && event.target === target) handle(event);
      return null;
    },
  };
  const moveCursor: uPlot.Cursor.MousePosRefiner = (self, left, top) => dragging
    ? [Math.max(0, Math.min(self.over.clientWidth, left)), Math.max(0, Math.min(self.over.clientHeight, top))]
    : [left, top];

  return {bind, move: moveCursor, get dragging() {return dragging;}, destroy: cancel};
}
