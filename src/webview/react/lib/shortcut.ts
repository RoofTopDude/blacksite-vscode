/** Names of shortcut keys as this computer's keyboard has them. */

const MAC_KEYS: Record<string, string> = { Mod: "⌘", Shift: "⇧", Alt: "⌥", Enter: "↵" };
/** The order macOS writes modifiers in. */
const MAC_ORDER = ["Alt", "Shift", "Mod"];

/** `Mod+Shift+E` as ⇧⌘E on a Mac and Ctrl+Shift+E elsewhere. `Mod` is Cmd or Ctrl. */
export function shortcutLabel(keys: string, mac = /Mac/.test(navigator.platform)): string {
  const parts = keys.split("+");
  if (!mac) return parts.map((part) => (part === "Mod" ? "Ctrl" : part)).join("+");
  const modifiers = MAC_ORDER.filter((key) => parts.includes(key));
  return [...modifiers, ...parts.filter((part) => !MAC_ORDER.includes(part))].map((part) => MAC_KEYS[part] ?? part).join("");
}
