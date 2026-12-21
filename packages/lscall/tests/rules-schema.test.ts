import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRulePacks, readRc } from "../src/rules/loader.js";
import { callPatternError, parseCaptureExpr, validatePack } from "../src/rules/schema.js";

const goodRule = () => ({
  id: "aws-s3-put",
  layer: "cloud",
  nodeKind: "cloud_resource",
  edgeKind: "writes_to",
  confidence: "exact",
  match: { importPrefix: "@aws-sdk/client-s3", constructor: "S3Client", callPattern: "send", argNew: { index: 0, name: ["PutObjectCommand"] } },
  capture: { bucket: "arg0.Bucket" },
  target: { idTemplate: "cloud:s3:{bucket}", fallbackIdTemplate: "cloud:s3", label: "S3 {bucket}" },
});
const pack = (rules: unknown[]) => ({ pack: "cloud", version: "1.0.0", rules });

describe("validatePack", () => {
  it("accepts a valid pack", () => {
    const r = validatePack(pack([goodRule()]), "t.yaml");
    expect(r.errors).toEqual([]);
    expect(r.pack?.rules[0].id).toBe("aws-s3-put");
  });

  it("rejects bad enums", () => {
    const r = validatePack(pack([{ ...goodRule(), layer: "infra", nodeKind: "bucket", edgeKind: "writes", confidence: "high" }]), "t.yaml");
    expect(r.pack).toBeUndefined();
    expect(r.errors.map((e) => e.path).sort()).toEqual(["rules[0].confidence", "rules[0].edgeKind", "rules[0].layer", "rules[0].nodeKind"]);
  });

  it("rejects unknown keys at every level", () => {
    const rule = goodRule() as Record<string, any>;
    rule.extra = 1;
    rule.match.weird = true;
    rule.target.color = "red";
    const r = validatePack({ ...pack([rule]), source: "x" }, "t.yaml");
    expect(r.errors.map((e) => e.path).sort()).toEqual(["rules[0].extra", "rules[0].match.weird", "rules[0].target.color", "source"]);
  });

  it("rejects undefined placeholders but allows inline capture expressions", () => {
    const rule = goodRule();
    rule.target.idTemplate = "cloud:s3:{bucket}:{nope}";
    rule.target.label = "{module|lastSegment}";
    const r = validatePack(pack([rule]), "t.yaml");
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ path: "rules[0].target.idTemplate", message: "placeholder {nope} is not defined in capture" });
  });

  it("checks version, duplicate ids, callPattern placement, regex and capture grammar", () => {
    const a = goodRule();
    const b = { ...goodRule(), match: { on: "new", importPrefix: "x", callPattern: "send", argLiteral: { index: 0, pattern: "(" } }, capture: { bucket: "arg0.Bucket|camel" } };
    const r = validatePack({ pack: "cloud", version: "1.0", rules: [a, b] }, "t.yaml");
    const msgs = r.errors.map((e) => `${e.path}: ${e.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^version: invalid version/),
        expect.stringMatching(/^rules\[1\]\.id: duplicate rule id/),
        "rules[1].match.callPattern: callPattern is only allowed with on: call",
        expect.stringMatching(/^rules\[1\]\.match\.argLiteral\.pattern: invalid regex/),
        expect.stringMatching(/^rules\[1\]\.capture\.bucket: unknown transform "camel"/),
      ]),
    );
  });

  it("handles a `constructor` key safely (Object.prototype)", () => {
    const rule = goodRule() as Record<string, any>;
    delete rule.match.constructor;
    expect(validatePack(pack([rule]), "t").errors).toEqual([]);
    rule.match.constructor = 5;
    expect(validatePack(pack([rule]), "t").errors[0].path).toBe("rules[0].match.constructor");
  });

  it("parses capture expressions and call patterns", () => {
    expect(parseCaptureExpr("arg0.Bucket|lower")).toEqual({ source: { kind: "arg", index: 0 }, props: ["Bucket"], transforms: ["lower"] });
    expect(parseCaptureExpr("ctorArg1")).toMatchObject({ source: { kind: "ctorArg", index: 1 } });
    expect(typeof parseCaptureExpr("foo.bar")).toBe("string");
    expect(callPatternError("*.findMany|create")).toBeUndefined();
    expect(callPatternError("a..b")).toBeTypeOf("string");
  });
});

describe("loader", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "lscall-rules-"));

  it("loads yaml/json, sorts packs and rules, reports parse/schema errors with cwd-relative sources", () => {
    const d = dir();
    mkdirSync(join(d, "packs"));
    writeFileSync(join(d, "packs", "b.yaml"), `pack: zeta\nversion: "1.0.0"\nrules:\n  - ${JSON.stringify({ ...goodRule(), id: "z" })}\n  - ${JSON.stringify({ ...goodRule(), id: "a" })}\n`);
    writeFileSync(join(d, "packs", "a.json"), JSON.stringify({ ...pack([goodRule()]), pack: "alpha" }));
    writeFileSync(join(d, "packs", "bad.yml"), "pack: [unclosed\n");
    writeFileSync(join(d, "packs", "ignored.txt"), "nope");
    const r = loadRulePacks({ custom: ["packs"], includeBuiltin: false, cwd: d });
    expect(r.packs.map((p) => [p.pack, p.source, p.rules.map((x) => x.id)])).toEqual([
      ["alpha", "packs/a.json", ["aws-s3-put"]],
      ["zeta", "packs/b.yaml", ["a", "z"]],
    ]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].source).toBe("packs/bad.yml");
    expect(loadRulePacks({ custom: ["missing.yaml"], includeBuiltin: false, cwd: d }).errors[0].message).toMatch(/no such file/);
  });

  it("readRc: missing => {}, malformed => throws", () => {
    const d = dir();
    expect(readRc(d)).toEqual({});
    writeFileSync(join(d, ".lscallrc.json"), JSON.stringify({ rules: ["r"], excludeLayers: ["telemetry"] }));
    expect(readRc(d)).toEqual({ rules: ["r"], excludeLayers: ["telemetry"] });
    writeFileSync(join(d, ".lscallrc.json"), "{ nope");
    expect(() => readRc(d)).toThrow(/\.lscallrc\.json: invalid JSON/);
    writeFileSync(join(d, ".lscallrc.json"), JSON.stringify({ rules: "r" }));
    expect(() => readRc(d)).toThrow(/"rules" must be an array/);
  });
});
