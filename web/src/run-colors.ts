export function runColor(color: string, theme: "light" | "dark") {
  if (theme === "dark") return color;
  const light: Record<string, string> = {
    "#8b9eff": "#4f46e5", "#4dd9b0": "#047857", "#f5b76b": "#c2410c",
    "#d994ef": "#9333ea", "#fa8799": "#be123c", "#81c9ef": "#0369a1",
    "#e5c76b": "#a16207", "#b4d987": "#4d7c0f",
  };
  return light[color] ?? color;
}

export const runColors = ["#8b9eff", "#4dd9b0", "#f5b76b", "#d994ef", "#fa8799", "#81c9ef", "#e5c76b", "#b4d987",
  "#a878d0", "#cc8045", "#479f99", "#c45b8b", "#75934d", "#6a88c4", "#bc6150", "#8d879f"];

export function unusedRunColor(colors: string[]) {
  const occupied = new Set(colors.flatMap(color => {
    const normalized = color.toLowerCase();
    return [normalized, runColor(normalized, "light")];
  }));
  const available = (color: string) => !occupied.has(color) && !occupied.has(runColor(color, "light"));
  const preset = runColors.find(available);
  if (preset) return preset;
  // An odd multiplier visits every 24-bit RGB color without cycling through the presets.
  for (let index = 1; index <= 0xffffff; index++) {
    const rgb = (index * 0x9e3779) & 0xffffff;
    const channels = [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
    if (Math.max(...channels) < 110 || Math.min(...channels) > 180) continue;
    const color = `#${rgb.toString(16).padStart(6, "0")}`;
    if (available(color)) return color;
  }
  throw new Error("No unused experiment colors available.");
}
