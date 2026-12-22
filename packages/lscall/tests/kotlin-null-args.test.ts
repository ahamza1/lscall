import { describe, expect, it } from "vitest";
import { createParser, SitterFile, type SyntaxNode } from "../src/extractors/languages/index.js";
import { makeCtx } from "./helpers.js";
import { hasKotlin } from "./optional-grammars.js";

describe.skipIf(!hasKotlin)("Kotlin null arguments", () => {
  it("keeps the position and name of a null argument", async () => {
    const source = `fun m() { f(null, "a"); f(x = null, y = "b"); f(a == b, "c") }\n`;
    const { dir, ctx } = makeCtx({ "a.kt": source });
    const parser = await createParser("kotlin");
    const tree = parser.parse(source)!;
    const file = new SitterFile(ctx, `${dir}/a.kt`, "a.kt", source, "kotlin", tree);
    const calls: SyntaxNode[] = [];
    const walk = (n: SyntaxNode) => {
      if (n.type === "call_expression") calls.push(n);
      for (const c of n.namedChildren) if (c) walk(c);
    };
    walk(tree.rootNode);
    const infos = calls.map((n) => file.call(n)!);
    expect(infos.map((i) => i.args.map((a) => a.text))).toEqual([["null", '"a"'], [], ["a == b", '"c"']]);
    expect(infos[1].kwargs.map(([k, v]) => [k, v.text])).toEqual([["x", "null"], ["y", '"b"']]);
    expect(file.view(infos[0].args[0]).isStringLike()).toBe(false);
  });
});
