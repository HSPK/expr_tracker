import {useEffect, useState, type ComponentProps} from "react";
import {Tooltip} from "radix-ui";
import {ChevronDown, ChevronRight, Copy, Eye, EyeOff, FolderPlus, Info, MoreHorizontal, Palette, Pencil, Plus, Search, Settings2, X} from "lucide-react";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Checkbox} from "@/components/ui/checkbox";
import {Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle} from "@/components/ui/dialog";
import {ActionDropdown, ContextActions, type MenuAction} from "./action-menu";
import {RunsPanel} from "./runs-panel";
import {dissolveGroup, setGroupVisibility, type Workspace, type WorkspaceGroup} from "./workspace";
import {GroupSettings} from "./group-settings";
import {sourceKey, type RunMetadata} from "./curve-data";
import type {WorkspaceRun} from "./metric-chart";
import {runColor, useTheme} from "./theme";
import {RunSettings} from "./run-settings";

type Edit = {kind: "alias" | "group"; id?: string; title: string; value: string};
type SelectionChange = (workspace: Workspace) => Workspace;
const groupStorageKey = "et-run-groups-v1";

function loadGroupState() {
  const defaults = {expanded: [] as string[], storageError: false};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(groupStorageKey) ?? "null");
    if (!saved || typeof saved !== "object" || !("version" in saved) || saved.version !== 1 ||
        !("expanded" in saved) || !Array.isArray(saved.expanded) || !saved.expanded.every(id => typeof id === "string")) return defaults;
    return {...defaults, expanded: saved.expanded};
  } catch {
    return {...defaults, storageError: true};
  }
}

type Props = Omit<ComponentProps<typeof RunsPanel>, "children" | "rail"> & {
  workspace: Workspace | null;
  runs: WorkspaceRun[];
  details: Record<string, RunMetadata>;
  saving: boolean;
  canAdd: boolean;
  search: string;
  onSearch: (value: string) => void;
  update: (change: (previous: Workspace) => Workspace) => Promise<boolean>;
  onAdd: (groupId?: string) => void;
  onInspect: (id: string) => void;
  onSelectionChange: () => void;
};

function NameDialog({edit, onClose, onSave}: {edit: Edit; onClose: () => void; onSave: (name: string) => Promise<boolean>}) {
  const [value, setValue] = useState(edit.value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <Dialog open onOpenChange={open => {if (!open && !busy) onClose();}}>
    <DialogContent aria-describedby={undefined}>
      <DialogHeader><DialogTitle>{edit.title}</DialogTitle></DialogHeader>
      <form className="grid gap-4" onSubmit={async event => {
        event.preventDefault(); setBusy(true); setError("");
        const saved = await onSave(value.trim());
        setBusy(false);
        if (saved) onClose();
        else setError("Unable to save.");
      }}>
        <label className="grid gap-2 text-xs">{edit.kind === "alias" ? "Alias" : "Group name"}
          <Input value={value} maxLength={200} disabled={busy} placeholder={edit.kind === "alias" ? "Original name" : undefined}
            onChange={event => setValue(event.target.value)} />
        </label>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy || (edit.kind === "group" && !value.trim())}>{busy ? "Saving..." : "Save"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export function RunManager({workspace, runs, details, saving, canAdd, search, onSearch, update, onAdd, onInspect, onSelectionChange, ...panel}: Props) {
  const {theme} = useTheme();
  const [saved] = useState(loadGroupState);
  const [expanded, setExpanded] = useState(saved.expanded);
  const [storageError, setStorageError] = useState(saved.storageError);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const [runSettingsId, setRunSettingsId] = useState<string | null>(null);
  const [clipboardError, setClipboardError] = useState("");
  const groups = workspace?.groups ?? [];
  const settingsGroup = groups.find(group => group.id === settingsId);
  const settingsRun = runs.find(run => run.id === runSettingsId);
  const [pending, setPending] = useState<{id: Workspace["id"]; changes: SelectionChange[]} | null>(null);
  const changes = pending && pending.id === workspace?.id ? pending.changes : null;
  const selected = workspace ? (changes?.reduce((previous, apply) => apply(previous), workspace) ?? workspace).selected : [];
  const disabled = !workspace || saving;
  function select(apply: SelectionChange) {
    if (!workspace) return;
    setPending(previous => ({id: workspace.id, changes: previous && previous.id === workspace.id
      ? [...previous.changes, apply] : [apply]}));
  }
  // Paint sidebar clicks independently of chart rendering and serialize them behind any active save.
  useEffect(() => {
    if (!pending) return;
    if (!changes) {setPending(null); return;}
    if (saving) return;
    setPending(null);
    void update(previous => changes.reduce((next, apply) => apply(next), previous));
    onSelectionChange();
  }, [pending, changes, saving, update, onSelectionChange]);
  useEffect(() => {
    try {
      localStorage.setItem(groupStorageKey, JSON.stringify({version: 1, expanded}));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [expanded]);
  const matches = (run: WorkspaceRun) => `${run.project}/${run.name}/${workspace?.runs.find(r => r.id === run.id)?.name}`.toLowerCase().includes(search.toLowerCase());
  const groupMatches = (id: string) => groups.some(group => group.id === id && group.name.toLowerCase().includes(search.toLowerCase()));
  const styledGroup = (run: WorkspaceRun) => groups.find(group => group.id === run.groupId && group.style);
  const editColor = (run: WorkspaceRun) => {
    const group = styledGroup(run);
    if (group) setSettingsId(group.id);
    else setRunSettingsId(run.id);
  };
  const newGroup = () => setEdit({kind: "group", title: "Add experiment group", value: ""});
  const change = (fn: (previous: Workspace) => Workspace) => {void update(fn); onSelectionChange();};
  const remove = (run: WorkspaceRun) => change(previous => ({...previous, runs: previous.runs.filter(r => r.id !== run.id),
    selected: previous.selected.filter(id => id !== run.id)}));
  const toggle = (id: string, checked: boolean) => select(previous => ({...previous, selected: checked
    ? [...new Set([...previous.selected, id])] : previous.selected.filter(value => value !== id)}));
  const visibility = (id: string, visible: boolean) => select(previous => setGroupVisibility(previous, id, visible));
  async function copyPath(run: WorkspaceRun) {
    try {await navigator.clipboard.writeText(run.root); setClipboardError("");}
    catch {setClipboardError("Unable to copy the path.");}
  }
  const addActions = (groupId?: string): MenuAction[] => [
    {label: "Add experiment", icon: <Plus />, disabled: !canAdd || saving, onSelect: () => onAdd(groupId)},
    {label: "Add experiment group", icon: <FolderPlus />, disabled, onSelect: newGroup},
  ];
  const runActions = (run: WorkspaceRun): MenuAction[] => [
    {label: "Experiment settings", icon: <Settings2 />, disabled, onSelect: () => setRunSettingsId(run.id)},
    {label: selected.includes(run.id) ? "Hide experiment" : "Show experiment", icon: selected.includes(run.id) ? <EyeOff /> : <Eye />,
      onSelect: () => toggle(run.id, !selected.includes(run.id))},
    {label: "Info", icon: <Info />, onSelect: () => onInspect(run.id)},
    {label: "Change color", icon: <Palette />, disabled, onSelect: () => editColor(run)},
    {label: "Rename alias", icon: <Pencil />, disabled, onSelect: () => setEdit({kind: "alias", id: run.id,
      title: "Rename experiment alias", value: run.alias ?? ""})},
    {label: "Move to group", icon: <FolderPlus />, disabled, children: [
      {label: "Remove from group", disabled: !run.groupId, onSelect: () => change(previous => ({...previous,
        runs: previous.runs.map(r => r.id === run.id ? {...r, groupId: undefined} : r)}))},
      ...groups.map(group => ({id: group.id, label: group.name, disabled: group.id === run.groupId, onSelect: () => change(previous => ({...previous,
        runs: previous.runs.map(r => r.id === run.id ? {...r, groupId: group.id} : r)}))})),
    ]},
    {label: "Copy path", icon: <Copy />, onSelect: () => {void copyPath(run);}},
    {label: "Remove from workspace", icon: <X />, danger: true, disabled, onSelect: () => remove(run)},
  ];
  const groupActions = (id: string, name: string): MenuAction[] => [
    {label: "Show group", icon: <Eye />, onSelect: () => visibility(id, true)},
    {label: "Hide group", icon: <EyeOff />, onSelect: () => visibility(id, false)},
    {label: "Add experiment to group", icon: <Plus />, disabled: !canAdd || saving, onSelect: () => onAdd(id)},
    {label: "Group settings", icon: <Settings2 />, disabled, onSelect: () => setSettingsId(id)},
    {label: "Rename group", icon: <Pencil />, disabled, onSelect: () => setEdit({kind: "group", id, value: name, title: "Rename experiment group"})},
    {label: "Dissolve group (keep experiments)", icon: <X />, disabled, danger: true,
      onSelect: () => change(previous => dissolveGroup(previous, id))},
  ];
  const addButton = <ActionDropdown actions={addActions()} hover>
    <Button size="icon" variant="ghost" aria-label="Add run directory" disabled={disabled}>
      <Plus />
    </Button>
  </ActionDropdown>;
  const checkbox = (run: WorkspaceRun, id?: string) => <Checkbox id={id} aria-label={run.name}
    checked={selected.includes(run.id)} onCheckedChange={value => toggle(run.id, value === true)}
    style={{borderColor: runColor(run.color, theme), backgroundColor: selected.includes(run.id) ? runColor(run.color, theme) : undefined}} />;

  function groupCheckbox(group: WorkspaceGroup) {
    const members = runs.filter(run => run.groupId === group.id);
    const count = members.filter(run => selected.includes(run.id)).length;
    const color = group.style ? runColor(group.style.color, theme) : undefined;
    return <Checkbox aria-label={`Show group ${group.name}`} disabled={!members.length}
      checked={count === 0 ? false : count === members.length ? true : "indeterminate"}
      style={{borderColor: color, backgroundColor: count > 0 ? color : undefined}}
      onCheckedChange={value => visibility(group.id, value === true)} />;
  }

  function row(run: WorkspaceRun) {
    const detail = details[sourceKey(run)];
    return <ContextActions key={run.id} actions={runActions(run)}>
      <div data-selected={selected.includes(run.id)} data-search-match={!!(matches(run) || (run.groupId && groupMatches(run.groupId)))}
        className="run relative flex min-w-0 items-center gap-2 rounded-xl border px-2 py-1.5">
        {checkbox(run, `run-${run.id}`)}
        <label htmlFor={`run-${run.id}`} className="run-name min-w-0 flex-1 cursor-pointer truncate text-xs leading-5 font-medium"
          title={`${run.name}\n${run.root}\n${run.source}\n${detail ? `${detail.rows} steps\n` : ""}Last write: ${new Date((detail?.run.modified ?? run.modified) * 1000).toLocaleString()}`}>{run.name}</label>
        <div className="run-actions">
          <Button variant="ghost" size="icon-xs" aria-label={`Settings for experiment ${run.name}`} disabled={disabled}
            onClick={() => setRunSettingsId(run.id)}><Settings2 /></Button>
          <ActionDropdown actions={runActions(run)}>
            <Button variant="ghost" size="icon-xs" aria-label={`Actions for ${run.name}`}><MoreHorizontal /></Button>
          </ActionDropdown>
        </div>
      </div>
    </ContextActions>;
  }

  return <>
    <RunsPanel {...panel} rail={<>
      {addButton}
      <Tooltip.Provider delayDuration={200}>
        <div role="group" aria-label="Run selection" className="run-selection">
          {groups.map(group => <Tooltip.Root key={group.id}>
            <ContextActions actions={groupActions(group.id, group.name)}><Tooltip.Trigger asChild>
              <label data-selected={runs.some(run => run.groupId === group.id && selected.includes(run.id))} className="run-rail-item">
                {groupCheckbox(group)}<span className="run-rail-name">{group.name}</span>
              </label>
            </Tooltip.Trigger></ContextActions>
            <Tooltip.Portal><Tooltip.Content data-slot="run-tooltip" side="right" sideOffset={20}
              className="pointer-events-none z-50 max-w-xs rounded-lg border border-border bg-card px-2 py-1.5 text-xs break-words text-card-foreground shadow-sm">{group.name}</Tooltip.Content></Tooltip.Portal>
          </Tooltip.Root>)}
          {runs.filter(run => !run.groupId).map(run => <Tooltip.Root key={run.id}>
            <ContextActions actions={runActions(run)}><Tooltip.Trigger asChild>
              <label data-selected={selected.includes(run.id)} className="run-rail-item">{checkbox(run)}<span className="run-rail-name">{run.name}</span></label>
            </Tooltip.Trigger></ContextActions>
            <Tooltip.Portal><Tooltip.Content data-slot="run-tooltip" side="right" sideOffset={20}
              className="pointer-events-none z-50 max-w-xs rounded-lg border border-border bg-card px-2 py-1.5 text-xs break-words text-card-foreground shadow-sm">{run.name}</Tooltip.Content></Tooltip.Portal>
          </Tooltip.Root>)}
        </div>
      </Tooltip.Provider>
    </>}>
      <div className="runs-panel-search flex items-center gap-2">
        <div className="run-search-input relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
          <Input className="border-transparent bg-muted/40 pl-8 shadow-none dark:bg-muted/30" aria-label="Search runs"
            placeholder="Search" value={search} onChange={event => onSearch(event.target.value)} />
        </div>{addButton}
      </div>
      <ContextActions actions={[...addActions(),
        {label: "Show all experiments", icon: <Eye />, disabled: !workspace, onSelect: () => select(previous => ({...previous, selected: previous.runs.map(run => run.id)}))},
        {label: "Hide all experiments", icon: <EyeOff />, disabled: !workspace, onSelect: () => select(previous => ({...previous, selected: []}))},
      ]}>
        <div id="runs" className="run-list min-h-0 flex-1 content-start gap-1.5 overflow-y-auto">
          {groups.map(group => {
            const members = runs.filter(run => run.groupId === group.id);
            const count = members.filter(run => selected.includes(run.id)).length;
            const closed = !expanded.includes(group.id) && !search;
            return <section key={group.id} aria-label={`Experiment group ${group.name}`} className="run-group grid min-w-0 gap-1.5"
              data-run-group={group.id} data-search-match={!search || groupMatches(group.id) || members.some(matches)}>
              <ContextActions actions={groupActions(group.id, group.name)}>
                <div className="group-row relative flex min-w-0 items-center gap-2 rounded-xl border px-2 py-1.5" data-selected={count > 0}>
                  {groupCheckbox(group)}
                  <button type="button" className="run-name flex min-w-0 flex-1 items-center gap-1 text-left text-xs leading-5 font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring" aria-expanded={!closed}
                    title={`${group.name} · ${count}/${members.length} shown`}
                    aria-label={`${closed ? "Expand" : "Collapse"} group ${group.name}`}
                    onClick={() => setExpanded(previous => previous.includes(group.id) ? previous.filter(id => id !== group.id) : [...previous, group.id])}>
                    {closed ? <ChevronRight className="size-3 shrink-0" /> : <ChevronDown className="size-3 shrink-0" />}<span className="truncate">{group.name}</span>
                  </button>
                  <div className="run-actions">
                    <Button variant="ghost" size="icon-xs" aria-label={`Settings for group ${group.name}`} disabled={disabled} onClick={() => setSettingsId(group.id)}><Settings2 /></Button>
                    <ActionDropdown actions={groupActions(group.id, group.name)}>
                      <Button variant="ghost" size="icon-xs" aria-label={`Actions for group ${group.name}`}><MoreHorizontal /></Button>
                    </ActionDropdown>
                  </div>
                </div>
              </ContextActions>
              {!closed && <div className="grid gap-1.5 border-l border-border/60 pl-2">
                {members.map(row)}
                {!members.length && <Button variant="ghost" size="sm" disabled={!canAdd || saving} onClick={() => onAdd(group.id)}><Plus />Add experiment</Button>}
              </div>}
            </section>;
          })}
          {runs.filter(run => !run.groupId).map(row)}
          {!runs.length && !groups.length && <p className="px-2 py-4 text-xs text-muted-foreground">No experiments</p>}
          {search && !runs.some(matches) && !groups.some(group => groupMatches(group.id)) &&
            <p className="run-search-empty px-2 py-4 text-xs text-muted-foreground">No matching runs</p>}
        </div>
      </ContextActions>
      {clipboardError && <p role="alert" className="text-xs text-destructive">{clipboardError}</p>}
      {storageError && <p role="status" className="text-xs text-destructive">Unable to save group state.</p>}
    </RunsPanel>
    {settingsRun && <RunSettings key={settingsRun.id} run={{...settingsRun,
      files: details[sourceKey(settingsRun)]?.run.files ?? settingsRun.files}} groupColor={!!styledGroup(settingsRun)}
      onClose={() => setRunSettingsId(null)}
      onGroupSettings={() => {const group = styledGroup(settingsRun); if (group) {setRunSettingsId(null); setSettingsId(group.id);}}}
      onSave={async settings => {
        const saved = await update(previous => ({...previous,
          runs: previous.runs.map(run => run.id === settingsRun.id ? {...run, ...settings,
            color: styledGroup(settingsRun) ? run.color : settings.color,
            files: details[sourceKey(settingsRun)]?.run.files ?? run.files} : run)}));
        return saved;
      }} />}
    {settingsGroup && <GroupSettings key={settingsGroup.id} group={settingsGroup}
      defaultColor={workspace?.runs.find(run => run.groupId === settingsGroup.id)?.color ?? "#8b9eff"}
      onClose={() => setSettingsId(null)}
      onSave={settings => update(previous => ({...previous,
        groups: previous.groups.map(group => group.id === settingsGroup.id ? {...group, ...settings} : group)}))} />}
    {edit && <NameDialog edit={edit} onClose={() => setEdit(null)} onSave={name => {
      if (edit.id && !(edit.kind === "alias" ? workspace?.runs : workspace?.groups)?.some(item => item.id === edit.id)) {
        return Promise.resolve(false);
      }
      return update(previous => {
      if (edit.kind === "alias") return {...previous, runs: previous.runs.map(run => run.id === edit.id ? {...run, alias: name || undefined} : run)};
      if (edit.id) return {...previous, groups: previous.groups.map(group => group.id === edit.id ? {...group, name} : group)};
      const id = `group-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      return {...previous, groups: [...previous.groups, {id, name}]};
      });
    }} />}
  </>;
}
