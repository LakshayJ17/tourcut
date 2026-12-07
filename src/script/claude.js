// Optional paid writer: Claude Opus 5.5, which also looks at the real screenshots.
// Only used when ANTHROPIC_API_KEY is set and the user picks it.
import Anthropic from "@anthropic-ai/sdk";
import fs from "node:fs/promises";
import path from "node:path";

export function claudeStatus() {
  return { available: !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) };
}

export function claudeChat(capture, outDir) {
  const client = new Anthropic();
  return async ({ system, user, schema, images }) => {
    const content = [];
    if (images) {
      for (const p of capture.pages) {
        for (const s of p.id === "p0" ? p.shots : p.shots.slice(0, 2)) {
          const data = (await fs.readFile(path.join(outDir, s.file))).toString("base64");
          content.push({ type: "text", text: `Screenshot of ${p.url} at y=${s.y}:` });
          content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
        }
      }
    }
    content.push({ type: "text", text: user });
    const response = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "high", format: { type: "json_schema", schema } },
      system,
      messages: [{ role: "user", content }],
    });
    if (response.stop_reason === "refusal") throw new Error(`Claude declined (${response.stop_details?.category ?? "unknown"})`);
    if (response.stop_reason === "max_tokens") throw new Error("Claude response was cut off");
    return JSON.parse(response.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
  };
}
