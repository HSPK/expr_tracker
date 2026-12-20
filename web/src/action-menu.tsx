import {Fragment, useEffect, useRef, useState, type ReactElement, type ReactNode} from "react";
import {ContextMenu, DropdownMenu} from "radix-ui";
import {ChevronRight} from "lucide-react";

export interface MenuAction {
  id?: string;
  label: string;
  icon?: ReactNode;
  onSelect?: () => void;
  disabled?: boolean;
  danger?: boolean;
  separatorBefore?: boolean;
  children?: MenuAction[];
}

const contentClass = "z-[60] min-w-44 max-w-[calc(100vw-1rem)] max-h-[var(--radix-dropdown-menu-content-available-height,70vh)] overflow-y-auto rounded-xl bg-popover p-1 text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/10";
const itemClass = "flex cursor-default items-center gap-2 rounded-lg px-2.5 py-2 text-xs outline-none select-none data-highlighted:bg-muted data-disabled:pointer-events-none data-disabled:opacity-40 [&_svg]:size-3.5 [&_svg]:shrink-0";

function Items({actions, context}: {actions: MenuAction[]; context: boolean}) {
  const Menu = context ? ContextMenu : DropdownMenu;
  return actions.map(action => <Fragment key={action.id ?? action.label}>
    {action.separatorBefore && <Menu.Separator className="my-1 h-px bg-border" />}
    {action.children ? <Menu.Sub>
    <Menu.SubTrigger disabled={action.disabled} className={itemClass}>
      {action.icon}<span className="min-w-0 flex-1 truncate">{action.label}</span><ChevronRight />
    </Menu.SubTrigger>
    <Menu.Portal><Menu.SubContent className={contentClass} sideOffset={4} collisionPadding={8}>
      <Items actions={action.children} context={context} />
    </Menu.SubContent></Menu.Portal>
  </Menu.Sub> : <Menu.Item disabled={action.disabled} onSelect={action.onSelect}
    className={`${itemClass} ${action.danger ? "text-destructive" : ""}`}>
    {action.icon}<span className="min-w-0 truncate">{action.label}</span>
  </Menu.Item>}
  </Fragment>);
}

export function ContextActions({actions, children}: {actions: MenuAction[]; children: ReactElement}) {
  return <ContextMenu.Root>
    <ContextMenu.Trigger asChild onContextMenu={event => event.stopPropagation()}
      onContextMenuCapture={event => {
        const target = event.target;
        if ((target instanceof Element && target.closest("input, textarea, select, [contenteditable=true], pre")) ||
            window.getSelection()?.toString()) event.stopPropagation();
      }}>
      {children}
    </ContextMenu.Trigger>
    <ContextMenu.Portal><ContextMenu.Content className={contentClass} collisionPadding={8}>
      <Items actions={actions} context />
    </ContextMenu.Content></ContextMenu.Portal>
  </ContextMenu.Root>;
}

export function ActionDropdown({actions, children, hover = false}: {
  actions: MenuAction[]; children: ReactElement; hover?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hovered = useRef(false);
  const enter = () => {clearTimeout(timer.current);};
  const leave = () => {
    if (hover && hovered.current) timer.current = setTimeout(() => setOpen(false), 250);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  return <DropdownMenu.Root modal={false} open={open} onOpenChange={value => {
    hovered.current = false; enter(); setOpen(value);
  }}>
    <DropdownMenu.Trigger asChild onPointerDown={event => {
      if (hover && open && hovered.current && event.button === 0) {
        event.preventDefault(); hovered.current = false; enter();
      }
    }} onPointerEnter={event => {
      enter();
      if (hover && event.pointerType === "mouse" && !event.currentTarget.matches(":disabled")) {
        hovered.current = true; setOpen(true);
      }
    }} onPointerLeave={leave}>
      {children}
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal><DropdownMenu.Content className={contentClass} sideOffset={4} align="start" collisionPadding={8}
      onPointerEnter={enter} onPointerLeave={leave}
      onCloseAutoFocus={event => {if (hovered.current) event.preventDefault();}}>
      <Items actions={actions} context={false} />
    </DropdownMenu.Content></DropdownMenu.Portal>
  </DropdownMenu.Root>;
}
