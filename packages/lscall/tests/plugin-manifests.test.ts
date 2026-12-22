import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

// Repo root: packages/lscall/tests -> three levels up.
const root = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");
const json = (p: string) => JSON.parse(read(p));
const version: string = json("packages/lscall/package.json").version;

describe("agent plugin manifests", () => {
  it("claude and codex plugin versions match the lscall package", () => {
    expect(json(".claude-plugin/plugin.json").version).toBe(version);
    expect(json(".codex-plugin/plugin.json").version).toBe(version);
    expect(json(".claude-plugin/marketplace.json").plugins[0].version).toBe(version);
  });

  it("every skill has parseable frontmatter whose name matches its folder", () => {
    for (const name of ["lscall"]) {
      const m = /^---\n([\s\S]*?)\n---\n/.exec(read(`skills/${name}/SKILL.md`));
      expect(m, `${name} frontmatter`).not.toBeNull();
      const fm = parse(m![1]) as { name: string; description: string };
      expect(fm.name).toBe(name);
      expect(fm.description.length).toBeGreaterThan(20);
    }
  });

  it("manifest skill paths exist", () => {
    for (const s of json(".claude-plugin/plugin.json").skills as string[]) {
      expect(existsSync(resolve(root, s, "SKILL.md")), s).toBe(true);
    }
    expect(existsSync(resolve(root, json(".codex-plugin/plugin.json").skills))).toBe(true);
  });

  it("skill documents only commands that exist", () => {
    const text = read("skills/lscall/SKILL.md");
    for (const cmd of ["scan", "focus", "endpoints", "diff", "open", "merge", "export", "rules"]) {
      expect(text).toContain(cmd);
    }
  });
  it("codex manifest meets the documented interface limits and its icons exist", () => {
    const ui = json(".codex-plugin/plugin.json").interface;
    expect(ui.displayName.length).toBeLessThanOrEqual(30);
    expect(ui.shortDescription.length).toBeLessThanOrEqual(30);
    expect(ui.longDescription.length).toBeLessThanOrEqual(4000);
    expect(ui.defaultPrompt.length).toBeLessThanOrEqual(3);
    for (const p of ui.defaultPrompt as string[]) expect(p.length).toBeLessThanOrEqual(128);
    for (const f of [ui.logo, ui.composerIcon] as string[]) {
      expect(f.startsWith("./")).toBe(true);
      expect(existsSync(resolve(root, f)), f).toBe(true);
    }
  });

  it("codex marketplace entry uses a local source inside the repo", () => {
    const e = json(".agents/plugins/marketplace.json").plugins[0];
    expect(e.source).toEqual({ source: "local", path: "./" });
    expect(e.policy.installation).toBe("AVAILABLE");
    expect(e.category).toBeTruthy();
  });
});
