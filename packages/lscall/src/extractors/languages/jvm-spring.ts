import type { Resolved } from "../ts-shared.js";
import { jvmIndex } from "./jvm-index.js";
import { annotationsOf, classAnnotations, arity, classLiteral, elements, emptyResolved, findAnnotation, findClass, httpCall, joinResolved, lastSeg, methodName, pushRoute, reportGap, urlOf, type Ann, type ClassInfo, type Jvm, type JvmUnit } from "./jvm-ast.js";
import { configValue } from "./jvm-config.js";
import { ANY_METHOD, httpMethods, withMethod, type HttpMethodValue } from "./jvm-methods.js";
import { pathPrefix } from "./jvm-path-prefix.js";
import { named, type SyntaxNode } from "./sitter.js";

/**
 * Spring MVC / WebFlux annotated controllers and Feign clients.
 *
 * Mappings are looked up as RequestMappingHandlerMapping does (MergedAnnotations with SearchStrategy.TYPE_HIERARCHY):
 * the class-level @RequestMapping and the mapping of a method come from the class itself, else from its interfaces,
 * else from its superclass. So a mapping declared in a base class or interface is a route of every controller below
 * it, under that controller's prefix, and an abstract class or interface has no routes of its own. Subclasses count
 * when they (or a supertype) are annotated `*Controller`: a test double or a Feign fallback is no handler.
 *
 * Annotations composed in the scan count as what they carry (`@interface ApiController` with @RestController and
 * @RequestMapping), with attributes passed on by @AliasFor. A `*Controller` annotation from outside the scan may carry a
 * path => inferred. PathMatchConfigurer prefixes: jvm-path-prefix.ts.
 *
 * In front of them: `server.servlet.context-path` + `spring.mvc.servlet.path`, or `spring.webflux.base-path`
 * (https://docs.spring.io/spring-boot/appendix/application-properties/index.html). When both are configured the
 * servlet ones win, as Spring Boot starts MVC when both stacks are present. Feign calls do not get them.
 */

const MAPPINGS: Record<string, string | null> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  DeleteMapping: "DELETE",
  PatchMapping: "PATCH",
  RequestMapping: null,
};

/** Path prefix of the whole application, from its configuration. */
export function springPrefix(j: Jvm, stack?: "servlet" | "reactive"): Resolved[] {
  const values = (keys: string[]) =>
    // relaxed binding: `context-path` may be spelled `contextPath`
    keys.map((k) => configValue(j.file, k) ?? configValue(j.file, k.replace(/-(\w)/g, (_m, c: string) => c.toUpperCase()))).filter((r): r is Resolved => !!r && r.text !== "" && r.text !== "/");
  const servlet = stack === "reactive" ? [] : values(["server.servlet.context-path", "spring.mvc.servlet.path"]);
  return servlet.length || stack === "servlet" ? servlet : values(["spring.webflux.base-path"]);
}

/** An expression with the file it is written in. */
interface Value {
  unit: JvmUnit;
  node: SyntaxNode;
}
interface Mapping {
  methods: HttpMethodValue[];
  paths: (Value | null)[];
}
/** An annotation, directly present or carried by a composed one that sets attributes of it with @AliasFor. */
interface Found {
  unit: JvmUnit;
  ann: Ann;
  aliased: Map<string, Value>;
}
interface MappedMethod {
  mappings: Mapping[];
  /** The method in the class being extracted; undefined when only inherited. */
  at?: SyntaxNode;
  inherited: boolean;
}
interface View {
  type?: Mapping;
  methods: Map<string, MappedMethod>;
  controller: boolean;
  /** Names of the annotations, with those they carry and the inherited ones. */
  annotations: Set<string>;
  /** A stereotype that is not in the scan and may carry a mapping. */
  unknown?: string;
}

const attribute = (f: Found, name: string): Value | undefined => {
  const node = f.ann.named.get(name) ?? (name === "value" ? f.ann.positional[0] : undefined);
  return f.aliased.get(name) ?? (node && { unit: f.unit, node });
};

/** The annotations a composed annotation of the scan carries. */
function carried(f: Found): Found[] {
  const decl = findAnnotation(f.unit, f.ann);
  if (!decl) return [];
  const { file } = decl.unit;
  // attributes: `String[] value() default {}` / Kotlin `val value: Array<String> = []`
  const attrs = file.nodesOfType(["annotation_type_element_declaration", "class_parameter"], decl.node).map((n) => {
    const kids = named(n);
    const type = kids.findIndex((k) => k.type === "user_type" || k.type === "nullable_type");
    return {
      name: n.childForFieldName("name")?.text ?? kids.find((k) => k.type === "simple_identifier")?.text ?? "",
      alias: annotationsOf(file, n).find((a) => a.name === "AliasFor"),
      dflt: n.type === "class_parameter" ? (type < 0 ? undefined : kids[type + 1]) : (n.childForFieldName("value") ?? undefined),
    };
  });
  return classAnnotations(file, decl.node).map((ann) => {
    const aliased = new Map<string, Value>();
    for (const { name, alias, dflt } of attrs) {
      if (!alias || lastSeg(classLiteral(alias.named.get("annotation")) ?? "") !== ann.name) continue;
      const target = alias.named.get("attribute") ?? alias.named.get("value") ?? alias.positional[0];
      const value = attribute(f, name) ?? (dflt && { unit: decl.unit, node: dflt });
      if (value) aliased.set(target ? file.resolve(target).text : name, value);
    }
    return { unit: decl.unit, ann, aliased };
  });
}

/** The annotations of an element level by level: its own, those they carry, and so on. */
function levels(unit: JvmUnit, anns: Ann[]): Found[][] {
  const out: Found[][] = [];
  let level: Found[] = anns.map((ann) => ({ unit, ann, aliased: new Map() }));
  for (const seen = new Set<string>(); level.length && out.length < 6; ) {
    out.push(level);
    level = level.filter((f) => !seen.has(f.ann.full) && !!seen.add(f.ann.full)).flatMap(carried);
  }
  return out;
}

const list = (v: Value | undefined): SyntaxNode[] => (!v || /^\[\s*\]$/.test(v.node.text) ? [] : elements(v.unit.file, v.node));

function mappingOf(f: Found): Mapping {
  const aliased = f.aliased.get("path") ?? f.aliased.get("value");
  const pv = aliased ?? attribute(f, "value") ?? attribute(f, "path");
  const paths = list(pv).map((node) => ({ unit: pv!.unit, node }));
  const fixed = MAPPINGS[f.ann.name];
  const mv = attribute(f, "method");
  return { methods: fixed ? [{ method: fixed }] : list(mv).length ? httpMethods(mv!.unit, mv!.node) : ANY_METHOD, paths: paths.length ? paths : [null] };
}

const isMapping = (f: Found) => Object.hasOwn(MAPPINGS, f.ann.name);
const isController = (name: string) => /Controller$/.test(name);
/** What Spring's own stereotypes carry. */
const STEREOTYPES: Record<string, string[]> = { RestController: ["Controller", "ResponseBody", "Component"], Controller: ["Component"] };

function viewOf(unit: JvmUnit, cls: ClassInfo, depth = 0): View {
  const all = levels(unit, cls.anns);
  const own = all.map((l) => l.find((f) => f.ann.name === "RequestMapping")).find((f) => !!f);
  const annotations = new Set(all.flat().flatMap((f) => [f.ann.name, ...(STEREOTYPES[f.ann.name] ?? [])]));
  const out: View = { type: own && mappingOf(own), methods: new Map(), controller: [...annotations].some(isController), annotations };
  const outside = all.flat().find((f) => isController(f.ann.name) && !findAnnotation(f.unit, f.ann) && /^(?!org\.springframework\b)/.test(f.unit.typeInfo(f.ann.full)?.module ?? "org.springframework"));
  if (outside && !own) out.unknown = outside.ann.name;
  const plain = new Map<string, SyntaxNode>();
  for (const m of cls.methods) {
    const key = `${methodName(unit.file, m)}/${arity(m)}`;
    const mappings = (levels(unit, annotationsOf(unit.file, m)).map((l) => l.filter(isMapping)).find((l) => l.length) ?? []).map(mappingOf);
    if (mappings.length) out.methods.set(out.methods.has(key) ? `${key}@${m.startIndex}` : key, { mappings, at: m, inherited: false });
    else plain.set(key, m);
  }
  const index = jvmIndex(unit.file.ctx).spring;
  const supers = depth > 5 ? [] : cls.supers.filter((s) => index.has(lastSeg(s.replace(/[<(][\s\S]*$/, "").trim()))).map((s) => findClass(unit, s));
  for (const up of [...supers.filter((s) => s?.cls.isInterface), ...supers.filter((s) => s && !s.cls.isInterface)]) {
    if (!up || up.cls === cls) continue;
    const v = viewOf(up.unit, up.cls, depth + 1);
    out.type ??= v.type;
    out.controller ||= v.controller;
    v.annotations.forEach((a) => out.annotations.add(a));
    for (const [key, m] of v.methods) if (!out.methods.has(key)) out.methods.set(key, { mappings: m.mappings, at: plain.get(key), inherited: true });
  }
  return out;
}

const resolved = (p: Value | null): Resolved[] => (p ? [p.unit.file.resolve(p.node)] : []);

export function spring(j: Jvm): void {
  let app: Resolved[] | undefined;
  for (const cls of j.unit.classes()) {
    const feign = cls.anns.find((a) => a.name === "FeignClient");
    const view = viewOf(j.unit, cls);
    if (!view.methods.size) continue;
    const extended = jvmIndex(j.ctx).bases.has(cls.name);
    if (!feign && (cls.isInterface || cls.isAbstract)) {
      const own = [...view.methods.values()].find((m) => !m.inherited);
      if (own && !extended) reportGap(j, `request mappings of ${cls.isInterface ? "interface" : "abstract class"} ${cls.name}: no class in the scan implements it`, own.at!, "spring");
      continue;
    }
    const front: Resolved[] = [];
    if (!feign) {
      const { prefix, note } = pathPrefix(j, { unit: j.unit, cls, annotations: view.annotations });
      if (prefix) front.push(prefix);
      const notes = [note, view.unknown && !view.type ? `@${view.unknown} is not in the scan and may carry a path` : undefined].filter((x): x is string => !!x);
      if (notes.length) front.push({ ...emptyResolved(), notes });
    }
    for (const m of view.methods.values()) {
      // without a controller annotation: a custom stereotype may hide it, unless this is a base class of others
      if (!feign && !view.controller && (m.inherited || extended)) continue;
      const at = m.at ?? cls.node;
      for (const mp of m.mappings) {
        for (const pre of view.type?.paths ?? [null]) {
          for (const p of mp.paths) {
            const expr = [pre?.node.text, p?.node.text].filter(Boolean).join(" + ") || '""';
            const parts = [...resolved(pre), ...resolved(p)];
            for (const verb of mp.methods) {
              if (feign) {
                const path = feign.named.get("path");
                const url = feign.named.get("url");
                httpCall(j, verb.method, withMethod(urlOf(url && j.file.resolve(url), emptyResolved(), joinResolved([...(path ? [j.file.resolve(path)] : []), ...parts])), verb), expr, at, "feign");
              } else pushRoute(j, verb.method, withMethod(joinResolved([...(app ??= springPrefix(j)), ...front, ...parts]), verb), expr, at, view.controller ? "spring" : "spring-mapping");
            }
          }
        }
      }
    }
  }
}
