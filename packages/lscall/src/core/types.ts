export type NodeKind =
  | "client"
  | "route"
  | "handler"
  | "service"
  | "queue"
  | "datastore"
  | "external_api"
  // Phase 2
  | "table" // db table / ORM model / collection / index
  | "cloud_resource" // bucket, secret, generic cloud client target
  | "telemetry" // Sentry / Datadog / OTel sink
  | "graphql_op" // graphql:Query.user
  | "rpc"; // grpc:pkg.Service/Method
export type EdgeKind =
  | "http_call"
  | "rpc_call"
  | "publishes"
  | "consumes"
  | "queries"
  | "reads_from"
  // Phase 2
  | "writes_to"
  | "uses" // generic SDK usage (telemetry, secrets, identity)
  | "defines"; // contract file defines an operation owned by a service (graphql/grpc/asyncapi)

/**
 * Semantic layer used for noise control. Every node and edge carries one after stitching.
 * Defaults are derived from the canonical id prefix by `layerOfId` (core/canonical.ts).
 */
export type Layer = "domain" | "data" | "messaging" | "saas" | "cloud" | "telemetry";
export const LAYERS: readonly Layer[] = ["domain", "data", "messaging", "saas", "cloud", "telemetry"];
/** Viewer default: telemetry collapsed (hidden, toggleable via pills). */
export const DEFAULT_HIDDEN_LAYERS: readonly Layer[] = ["telemetry"];
/** Ordering: dynamic < inferred < exact */
export type Confidence = "exact" | "inferred" | "dynamic";

export interface SourceLocation {
  repo: string;
  file: string; // posix-style path relative to scan root
  line: number; // 1-based
  column: number; // 1-based
}

export type DiffStatus = "added" | "removed" | "modified" | "unchanged";

/** Phase 3: provenance + conflict report of a federated (merged) graph. */
export interface FederationConflict {
  /** Node or edge id the conflict is about. */
  id: string;
  scope: "node" | "edge";
  /** Field that disagrees, e.g. "auth", "method", "kind", "confidence", "schema". */
  field: string;
  /** Sorted unique `repo=value` strings. */
  values: string[];
  message: string;
}

export interface FederationMeta {
  /** Sorted unique repo labels contributing to the merge. */
  repos: string[];
  /** One entry per input artifact, sorted by path. */
  sourceArtifacts: { path: string; repo: string; contentDigest: string; commitSha?: string }[];
  conflicts: FederationConflict[];
  warnings: string[];
}

/** Phase 3: summary of a base-vs-head diff graph. */
export interface DiffMeta {
  baseDigest: string;
  headDigest: string;
  radius: number;
  summary: {
    nodes: Record<DiffStatus, number>;
    edges: Record<DiffStatus, number>;
    /** Sorted ids of saas:/cloud:/external: nodes added in head. */
    newExternalDependencies: string[];
    /** Sorted ids of added or modified edges whose head confidence is dynamic. */
    newDynamicEdges: string[];
  };
}

export interface SnapshotMeta {
  schemaVersion: number;
  generatedAt: string;
  commitSha?: string;
  contentDigest: string;
  toolVersion: string;
  coverage: { filesScanned: number; unresolvedCount: number };
  /** Phase 3: sorted language ids that contributed facts; set only when a non-TS language is present. */
  languages?: string[];
  /** Phase 3: present on federated graphs (`lscall merge`). */
  federation?: FederationMeta;
  /** Phase 3: present on diff graphs (`lscall diff`). */
  diff?: DiffMeta;
}

export interface CallNode {
  id: string;
  kind: NodeKind;
  label: string;
  service: string;
  groupKey?: string;
  confidence: Confidence;
  locations: SourceLocation[];
  /** Semantic layer; always set by the stitcher (extractors may omit it). */
  layer?: Layer;
  /** Phase 3 (federation): sorted unique repos contributing this element. */
  repos?: string[];
  /** Phase 3 (diff): status of this element in head relative to base. */
  diffStatus?: DiffStatus;
  /** Phase 3 (diff): within `radius` hops of a changed element. */
  blastRadius?: boolean;
  meta?: {
    method?: string;
    auth?: string;
    /** @deprecated legacy Phase 1 field; Phase 3 uses top-level `diffStatus`. */
    diffStatus?: "added" | "removed" | "changed" | "unchanged";
    /** Rule that produced the node (`<pack>/<ruleId>`), for rule-pack matches. */
    rule?: string;
    /** Server route handler as the framework names it (e.g. Rails `UsersController#index`); optional. */
    handler?: string;
    /** Public host of an ingress / gateway route (Kubernetes Ingress, HTTPRoute, OpenShift Route). */
    host?: string;
  };
}

export interface CallEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  confidence: Confidence;
  count?: number;
  locations: SourceLocation[];
  ambiguityReason?: string;
  /** Semantic layer; always set by the stitcher (extractors may omit it). */
  layer?: Layer;
  /** Config/IaC evidence used to resolve the target, as sorted unique `relFile:line` strings. */
  resolvedFrom?: string[];
  /** Rule that produced the edge (`<pack>/<ruleId>`), for rule-pack matches. */
  rule?: string;
  /** Phase 3 (federation): sorted unique repos contributing this element. */
  repos?: string[];
  /** Phase 3 (diff): status of this element in head relative to base. */
  diffStatus?: DiffStatus;
  /** Phase 3 (diff): within `radius` hops of a changed element. */
  blastRadius?: boolean;
}

/**
 * Edge storage: `edgesById` holds the edges; outgoingById/incomingById map a node id to
 * sorted edge ids. All records are serialized with sorted keys.
 */
export interface CallGraph {
  meta: SnapshotMeta;
  nodesById: Record<string, CallNode>;
  edgesById: Record<string, CallEdge>;
  outgoingById: Record<string, string[]>;
  incomingById: Record<string, string[]>;
}

export interface ProjectedGraph {
  rootId: string;
  focusNodeId: string | null;
  visibleNodeIds: string[];
  visibleEdgeIds: string[]; // spanning-tree edges (solid)
  secondaryEdgeIds: string[]; // non-tree / cyclic edges (dashed)
  collapsedBuckets: CollapsedBucket[];
  highlightedNodeIds: string[];
  highlightedEdgeIds: string[];
  /** Visible nodes/edges rendered dimmed because their layer is in `dimmedLayers` (sorted). */
  dimmedNodeIds: string[];
  dimmedEdgeIds: string[];
}

export interface CollapsedBucket {
  id: string; // `${parentId}|${direction}`
  parentId: string;
  direction: "downstream" | "upstream";
  hiddenNodeIds: string[]; // sorted
  count: number;
}

export type DimMode = "semantic" | "isolate";
export type LayoutMode = "tree" | "compact";
/**
 * "mindmap": the project in the centre, categories as trunks and one card per service or target as branches (the
 * default landing view). "flow": service-level call map (projectOverview). Without `focus` it shows the whole estate;
 * with `focus` it is the ego graph around `focus.nodeId` (a card id; callers left, callees right). "graph": node-level
 * "Endpoints" detail view. ENTER_FOCUS from mindmap/flow lands in "flow"; from "graph" it stays in "graph".
 * Leaving the last focus level from "flow" returns to the view Focus was entered from (mindmap, or the whole-estate flow).
 */
export type ViewMode = "mindmap" | "flow" | "graph";

export interface MindMapFilters {
  kinds?: NodeKind[];
  confidence?: Confidence[];
  services?: string[];
  search?: string;
}

export interface MindMapView {
  rootId: string;
  selectedNodeId: string | null;
  expandedDownstream: string[];
  expandedUpstream: string[];
  unpackedBuckets: string[];
  branchBudget: number;
  focus: { nodeId: string; radius: 1 | 2 | 3; dim: DimMode } | null;
  pathFocus: { from: string; to: string; mode: "shortest" | "all" } | null;
  layout: LayoutMode;
  filters: MindMapFilters;
  viewMode: ViewMode;
  /** Layers removed from the projection (root/focus stay pinned). Sorted. Default DEFAULT_HIDDEN_LAYERS. */
  hiddenLayers: Layer[];
  /** Layers rendered dimmed but still traversable. Sorted, disjoint from hiddenLayers. */
  dimmedLayers: Layer[];
}

/** `hoveredNodeId` and history are transient: excluded from history snapshots and URL hash. */
export interface MindMapState extends MindMapView {
  hoveredNodeId: string | null;
  /** Focus entry stack used for breadcrumbs (node ids, oldest first). */
  breadcrumbs: string[];
  /** Home view Esc returns to after the last Focus level: where the reader entered Focus from. Not part of the shareable hash. */
  homeMode?: "mindmap" | "flow";
  history: { past: MindMapView[]; future: MindMapView[] };
}

export type MindMapEvent =
  | { type: "SET_ROOT"; nodeId: string }
  | { type: "SELECT_NODE"; nodeId: string | null }
  | { type: "HOVER_NODE"; nodeId: string | null }
  | { type: "TOGGLE_EXPAND"; nodeId: string; direction: "downstream" | "upstream" }
  | { type: "UNPACK_BUCKET"; bucketId: string }
  | { type: "SET_BRANCH_BUDGET"; budget: number }
  /** trail "reset" starts a fresh breadcrumb trail (view switches); otherwise the node is appended, or the trail is cut back to it if already on it. */
  | { type: "ENTER_FOCUS"; nodeId: string; radius?: 1 | 2 | 3; dim?: DimMode; trail?: "reset" }
  | { type: "SET_FOCUS_RADIUS"; radius: 1 | 2 | 3 }
  | { type: "EXIT_FOCUS" }
  /** Jump back to breadcrumb `index`, dropping every later step (the trail is truncated, never extended). */
  | { type: "GOTO_CRUMB"; index: number }
  | { type: "SET_PATH_FOCUS"; pathFocus: MindMapView["pathFocus"] }
  | { type: "SET_LAYOUT"; layout: LayoutMode }
  | { type: "SET_VIEW_MODE"; mode: ViewMode }
  | { type: "UPDATE_FILTERS"; filters: Partial<MindMapFilters> }
  | { type: "SET_LAYER_MODE"; layer: Layer; mode: "show" | "dim" | "hide" }
  | { type: "UNDO" }
  | { type: "REDO" };

/** 2 = Phase 2: `layer` on nodes/edges, new kinds, `resolvedFrom`/`rule` on edges. v1 graphs still load. */
export const SCHEMA_VERSION = 2;
export const CONFIDENCE_RANK: Record<Confidence, number> = { dynamic: 0, inferred: 1, exact: 2 };
