// Shared validation for invite links, optional player names and quick reactions.
export const NAME_KEY = "billar-player-name";
export const EMOTES = Object.freeze([
  { id: "fire", emoji: "🔥", label: "Fuego" },
  { id: "skull", emoji: "💀", label: "Calavera" },
  { id: "laugh", emoji: "😂", label: "Risa" },
  { id: "clap", emoji: "👏", label: "Aplausos" },
  { id: "devil", emoji: "😈", label: "Demonio" },
]);
export const REACTION_MS = 2000;

function removeControls(raw) {
  return String(raw ?? "").normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff<>]/gu, "");
}

export function filterName(raw) {
  let name = removeControls(String(raw ?? "").trimStart()).trimStart().slice(0, 16);
  const last = name.charCodeAt(name.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) name = name.slice(0, -1);
  return name;
}

export function sanitizeName(raw) {
  const text = removeControls(String(raw ?? "").replace(/\s+/g, " ")).replace(/\s+/g, " ").trim();
  return filterName(text).trim();
}

export function inviteLink(code) {
  return "https://apr909.github.io/billar-online/?sala=" + encodeURIComponent(code);
}

export function parseInvite(search) {
  const params = new URLSearchParams(search || "");
  if (!params.has("sala")) return null;
  const code = String(params.get("sala") ?? "").trim().toUpperCase();
  return { code, valid: /^[A-HJ-NP-Z2-9]{5}$/.test(code) };
}
