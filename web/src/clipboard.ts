export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const focused = document.activeElement;
  const input = document.createElement("textarea");
  input.value = text;
  input.readOnly = true;
  input.style.position = "fixed";
  input.style.left = "-9999px";
  const container = focused instanceof Element ? focused.closest('[role="menu"], [role="dialog"]') : null;
  (container ?? document.body).append(input);
  try {
    input.focus({preventScroll: true});
    input.select();
    if (!document.execCommand("copy")) throw new Error("Clipboard access was denied.");
  } finally {
    input.remove();
    if (focused instanceof HTMLElement) focused.focus({preventScroll: true});
  }
}
