import {useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode} from "react";
import {Activity, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, LogOut, RefreshCw, Settings2} from "lucide-react";
import {Button} from "@/components/ui/button";
import {Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle} from "@/components/ui/dialog";
import {ThemeToggle, useTheme} from "./theme";

const panelStorageKey = "et-runs-panel-v1";

function loadPanelState() {
  const defaults = {collapsed: false, expanded: false, storageError: false};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(panelStorageKey) ?? "null");
    if (!saved || typeof saved !== "object" || !("version" in saved) || saved.version !== 1) return defaults;
    return {...defaults, collapsed: "collapsed" in saved && saved.collapsed === true,
      expanded: "expanded" in saved && saved.expanded === true};
  } catch {
    return {...defaults, storageError: true};
  }
}

export function RunsPanel({children, rail, live, loading, onLiveChange, onRefresh, onLogout}: {
  children: ReactNode;
  rail: ReactNode;
  live: boolean;
  loading: boolean;
  onLiveChange: (value: boolean) => void;
  onRefresh: () => void;
  onLogout: () => void;
}) {
  const {theme} = useTheme();
  const panel = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(288);
  const [resizing, setResizing] = useState(false);
  const [saved] = useState(loadPanelState);
  const [collapsed, setCollapsed] = useState(saved.collapsed);
  const [expanded, setExpanded] = useState(saved.expanded);
  const [storageError, setStorageError] = useState(saved.storageError);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const drag = useRef<{id: number; x: number; width: number; previous: number} | null>(null);
  const style: CSSProperties & {"--runs-width": string} = {"--runs-width": `${width}px`};

  useEffect(() => {
    try {
      localStorage.setItem(panelStorageKey, JSON.stringify({version: 1, collapsed, expanded}));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [collapsed, expanded]);

  function resize(next: number) {
    setWidth(Math.max(248, Math.min(next, 480, window.innerWidth * 0.4)));
  }

  function start(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus();
    const bounds = panel.current!.getBoundingClientRect();
    drag.current = {id: event.pointerId, x: event.clientX, width: bounds.width, previous: width};
    event.currentTarget.setPointerCapture(event.pointerId);
    setResizing(true);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    resize(current.width + event.clientX - current.x);
  }

  function finish() {
    drag.current = null;
    setResizing(false);
  }

  function cancel() {
    if (drag.current) setWidth(drag.current.previous);
    finish();
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "Escape" && drag.current) {
      event.preventDefault();
      const id = drag.current.id;
      cancel();
      event.currentTarget.releasePointerCapture(id);
      return;
    }
    if (drag.current) return;
    if (event.key === "Home") {
      event.preventDefault();
      setWidth(288);
    } else if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
      event.preventDefault();
      const bounds = panel.current!.getBoundingClientRect();
      const delta = event.shiftKey ? 48 : 16;
      resize(bounds.width + (event.key === "ArrowRight" ? delta : -delta));
    }
  }

  return <>
    <aside ref={panel} aria-label="Runs panel" style={style} data-controls-open={expanded} data-collapsed={collapsed}
      data-resizing={resizing || undefined} className="runs-panel canvas-panel rounded-2xl">
      <header className="flex min-w-0 items-center gap-2">
        <span className="runs-panel-brand flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Activity className="size-4" />
        </span>
        <span className="runs-panel-name min-w-0 flex-1 truncate text-sm font-semibold tracking-tight">Experiment tracker</span>
        <Button variant="ghost" size="icon" className="runs-panel-toggle hidden lg:inline-flex"
          aria-label={collapsed ? "Expand Runs panel" : "Collapse Runs panel"}
          title={collapsed ? "Expand Runs panel" : "Collapse Runs panel"}
          aria-expanded={!collapsed} aria-controls="runs-panel-content" onClick={() => setCollapsed(value => !value)}>
          {collapsed ? <ChevronRight /> : <ChevronLeft />}
        </Button>
        <Button variant="ghost" size="icon" className="runs-panel-mobile-toggle lg:hidden" aria-label="Run and metric controls"
          aria-expanded={expanded} aria-controls="runs" onClick={() => setExpanded(value => !value)}>
          {expanded ? <ChevronUp /> : <ChevronDown />}
        </Button>
      </header>
      <div id="runs-panel-content" className="runs-panel-content">{children}</div>
      <div className="runs-panel-rail">{rail}</div>
      {storageError && <p role="status" className="text-xs text-destructive">Unable to save panel state in this browser. Changes may be lost on reload.</p>}
      <footer className="flex items-center gap-2 border-t border-border/70 pt-2">
        <Button variant={live ? "secondary" : "ghost"} size="sm" aria-label="Live" aria-pressed={live}
          className={`mr-auto ${live ? "text-primary" : "text-muted-foreground"}`}
          onClick={() => onLiveChange(!live)}>Live</Button>
        <Button variant="ghost" size="icon" aria-label="Refresh" title="Refresh" onClick={onRefresh}>
          <RefreshCw className={loading ? "animate-spin" : ""} />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Workspace settings" title="Settings" onClick={() => setSettingsOpen(true)}>
          <Settings2 />
        </Button>
      </footer>
      <button type="button" aria-label="Resize Runs panel" title="Drag to resize width. Use Left/Right, or Home to reset."
        aria-description="Drag the right edge to resize width, or use Left and Right. Home resets the width. Escape cancels a drag."
        className="runs-panel-resize" onPointerDown={start} onPointerMove={move}
        onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={finish} onKeyDown={keyDown} />
    </aside>
    <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Workspace settings</DialogTitle>
          <DialogDescription>Appearance and session controls for this viewer.</DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between gap-4 border-b pb-3">
          <div><p className="text-sm font-medium">Theme</p><p className="text-xs text-muted-foreground">{theme === "dark" ? "Dark" : "Light"} appearance</p></div>
          <ThemeToggle />
        </div>
        <div className="flex items-center justify-between gap-4 py-1">
          <span className="text-sm font-medium">Session</span>
          <Button variant="outline" aria-label="Sign out" onClick={onLogout}><LogOut />Sign out</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
