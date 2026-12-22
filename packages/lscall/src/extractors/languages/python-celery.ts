import type { ExtractContext } from "../types.js";
import type { PyModule, PyProject, PyVal } from "./python-project.js";
import { decoratorsOf, nodesOf } from "./python-project.js";
import { valueOf, type NamedValue } from "./python-sdk.js";

/**
 * Celery tasks of a scan. Celery's default task name is `<module>.<function>`; the module part depends on how the
 * worker is started, so the id of such a task is the function name alone (`queue:celery:add`), and `send_task("a.add")`
 * is mapped to it. A task with `name=` keeps the full name on both sides.
 */

const CELERY_APP = /^celery\.(?:\w+\.)*(?:Celery|current_app)$/;
const cache = new WeakMap<ExtractContext, CeleryTasks>();

export class CeleryTasks {
  /** `name=` of each task that has one, by definition. */
  private readonly explicit = new Map<string, NamedValue>();
  /** Other tasks: definition -> `<path of the module>/<function>`. */
  private readonly unnamed = new Map<string, string>();

  static of(project: PyProject): CeleryTasks {
    let t = cache.get(project.ctx);
    if (!t) cache.set(project.ctx, (t = new CeleryTasks(project)));
    return t;
  }

  private constructor(project: PyProject) {
    if (!project.imports("celery")) return;
    for (const mod of project.modulesMatching(/@\s*(?:[\w.]+\.)?(?:task|shared_task)\b/)) {
      for (const dd of nodesOf(mod.root, "decorated_definition")) {
        const def = dd.childForFieldName("definition");
        const fn = def?.type === "function_definition" ? def.childForFieldName("name")?.text : undefined;
        const dec = def && fn ? decoratorsOf(def).find((d) => isTask(project, mod, d.type === "call" ? d.childForFieldName("function")! : d)) : undefined;
        if (!def || !dec) continue;
        const name = dec.type === "call" ? mod.call(dec)?.kwargs.find(([k]) => k === "name")?.[1] : undefined;
        const key = `${mod.abs}#${def.startIndex}`;
        if (name) this.explicit.set(key, valueOf(mod, name));
        else this.unnamed.set(key, `${mod.abs.replace(/\\/g, "/").replace(/(?:\/__init__)?\.py$/, "")}/${fn}`);
      }
    }
  }

  /** What an expression evaluated to is: a task with `name=` (its name), a task without one, or no task. */
  task(v: PyVal | undefined): NamedValue | "unnamed" | undefined {
    const key = v?.k === "def" ? `${v.mod.abs}#${v.node.startIndex}` : "";
    return this.explicit.get(key) ?? (this.unnamed.has(key) ? "unnamed" : undefined);
  }

  /** The task that `send_task(name)` runs. */
  sent(v: NamedValue): NamedValue {
    const name = v.topic;
    if (!name?.includes(".") || [...this.explicit.values()].some((e) => e.topic === name)) return v;
    const short = name.slice(name.lastIndexOf(".") + 1);
    const path = `/${name.replace(/\./g, "/")}`;
    if ([...this.unnamed.values()].some((p) => p.endsWith(path))) return { ...v, topic: short };
    const why = `task ${name} is not defined in the scan; its default name is assumed, so the function name is used`;
    return { ...v, topic: short, confidence: "inferred", reason: [v.reason, why].filter(Boolean).join("; ") };
  }
}

function isTask(project: PyProject, mod: PyModule, target: Parameters<PyProject["eval"]>[1]): boolean {
  const v = project.eval(mod, target);
  if (v?.k === "ext") return /^celery\.(?:\w+\.)*(?:shared_task|task|current_app\.task)$/.test(v.fq);
  if (target.type !== "attribute" || target.childForFieldName("attribute")?.text !== "task") return false;
  return project.evalAll(mod, target.childForFieldName("object")!).some((o) => project.typeNames(o).some((t) => CELERY_APP.test(t)));
}
