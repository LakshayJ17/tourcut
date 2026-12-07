// Copy rules that keep narration sounding like a person, not a template.

export const BANNED = [
  "unlock", "unleash", "revolutionize", "revolutionary", "game-changer", "game changer", "seamless", "seamlessly",
  "elevate", "empower", "supercharge", "cutting-edge", "cutting edge", "next-level", "in today's fast-paced world",
  "look no further", "say goodbye to", "dive in", "dive into", "harness", "effortlessly", "leverage", "robust",
  "delve", "embark", "journey", "tapestry", "realm", "landscape", "paradigm", "synergy", "world-class",
  "transform the way", "take it to the next level", "whether you're", "imagine a world", "introducing",
];

const SWAPS = [
  [/\bseamlessly\b/gi, "smoothly"],
  [/\bseamless\b/gi, "smooth"],
  [/\bleverag(e|es|ing)\b/gi, (m, e) => ({ e: "use", es: "uses", ing: "using" })[e.toLowerCase()]],
  [/\butiliz(e|es|ing)\b/gi, (m, e) => ({ e: "use", es: "uses", ing: "using" })[e.toLowerCase()]],
  [/\bempower(s)?\b/gi, (m, s) => (s ? "helps" : "help")],
  [/\beffortlessly\b/gi, "easily"],
  [/\bcutting[- ]edge\b/gi, "modern"],
  [/\bsupercharge(s)?\b/gi, (m, s) => (s ? "speeds up" : "speed up")],
  [/\bunlock(s)?\b/gi, (m, s) => (s ? "opens up" : "open up")],
];

// No em/en dashes anywhere on screen: "9–5" → "9 to 5", "fast — and free" → "fast, and free".
export function noDashes(text) {
  return String(text || "")
    .replace(/(\d)\s*[–—]\s*(\d)/g, "$1 to $2")
    .replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(\w*)–(\w+)/g, "$1$2 to $3")
    .replace(/\s*[—–]+\s*/g, ", ")
    .replace(/\s+-{2,}\s+/g, ", ")
    .replace(/,\s*([,.!?;:])/g, "$1")
    .replace(/^,\s*|,\s*$/g, "")
    .trim();
}

export function humanize(text) {
  let t = noDashes(text)
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/[™®©]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .trim();
  for (const [re, rep] of SWAPS) t = t.replace(re, rep);
  // Exclamation marks read as fake enthusiasm in voiceover.
  t = t.replace(/!+/g, ".").replace(/\.{2,}/g, ".");
  if (t && !/[.?…]$/.test(t)) t += ".";
  return t;
}

export function styleGuide(targetSeconds, tone) {
  const words = Math.round(targetSeconds * 2.3);
  return `
VOICE AND COPY RULES (these matter more than anything else):
- Sound like a founder or a sharp product marketer showing the product to a friend — warm, specific, confident, never salesy.
- Total narration across all scenes: about ${words} words (${targetSeconds}s at a relaxed pace). Do not exceed it.
- One idea per scene. Short sentences. Use contractions (it's, you'll, don't). Vary sentence length.
- Be concrete: name real features, numbers and words that appear on the site. No vague benefits.
- Never use these words or phrases: ${BANNED.join(", ")}.
- No exclamation marks, no rhetorical "Tired of…?" openers, no "Meet X" cliché, no hashtags, no emoji.
- Write domains the way a person says them (e.g. "linear dot app").
- Tone: ${tone}.
- On-screen headlines are 2–6 words, sentence case, and must not repeat the narration word for word.`;
}
