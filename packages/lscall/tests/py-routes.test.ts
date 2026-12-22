import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// Python routes whose path is spread over several files: FastAPI include_router, Flask register_blueprint,
// aiohttp.web, Django include() and Django REST Framework routers.

async function scan(files: Record<string, string>): Promise<CallGraph> {
  const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, ...files });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["py"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const routes = (g: CallGraph) => Object.keys(g.nodesById).filter((id) => id.startsWith("http:")).map((id) => id.slice(5)).sort();
const node = (g: CallGraph, id: string) => g.nodesById[`http:${id}`];
const reason = (g: CallGraph, id: string) => g.edgesById[`http:${id}|http_call|service:svc`]?.ambiguityReason;

const ITEMS = src("from fastapi import APIRouter", 'router = APIRouter(prefix="/items")', '@router.get("/{id}")', "def show(id): ...");

describe("FastAPI include_router across files", () => {
  it("joins include prefix, router prefix and path; stays exact; located at the decorator", async () => {
    const g = await scan({
      "app/routes.py": ITEMS,
      "app/main.py": src("from fastapi import FastAPI", "from routes import router", "app = FastAPI()", 'app.include_router(router, prefix="/api")'),
    });
    expect(routes(g)).toEqual(["GET:/api/items/{id}"]);
    expect(node(g, "GET:/api/items/{id}")).toMatchObject({ confidence: "exact", service: "svc" });
    expect(node(g, "GET:/api/items/{id}").locations[0]).toMatchObject({ file: "app/routes.py", line: 3 });
  });

  it("submodules, package re-exports, aliases, star imports, nested includes and create_app()", async () => {
    const g = await scan({
      "shop/__init__.py": "",
      "shop/api/__init__.py": src("from fastapi import APIRouter", "from .items import router as items_router", "from . import users", "from .extra import *", 'api = APIRouter(prefix="/v1")', "api.include_router(items_router)", 'api.include_router(users.router, prefix="/people")', "api.include_router(extra_router)"),
      "shop/api/items.py": ITEMS,
      "shop/api/users.py": src("import fastapi", "router = fastapi.APIRouter()", '@router.post("")', "def add(): ..."),
      "shop/api/extra.py": src("from fastapi import APIRouter", "extra_router = APIRouter()", '@extra_router.delete("/x")', "def rm(): ..."),
      "shop/main.py": src("from fastapi import FastAPI", "from shop.api import api as api_router", "def create_app():", "    app = FastAPI()", '    app.include_router(api_router, prefix="/api")', "    return app"),
    });
    expect(routes(g)).toEqual(["DELETE:/api/v1/x", "GET:/api/v1/items/{id}", "POST:/api/v1/people"]);
  });

  it("router included twice, loops, import cycles and self-inclusion", async () => {
    const g = await scan({
      "app/items.py": src("from app import main") + ITEMS,
      "app/users.py": src("from fastapi import APIRouter", "router = APIRouter()", '@router.get("/users")', "def l(): ..."),
      "app/a.py": src("from fastapi import APIRouter", "from b import rb", "ra = APIRouter()", '@ra.get("/a")', "def a(): ...", 'ra.include_router(rb, prefix="/ra")'),
      "app/b.py": src("from fastapi import APIRouter", "from a import ra", "rb = APIRouter()", '@rb.get("/b")', "def b(): ...", 'rb.include_router(ra, prefix="/rb")'),
      "app/main.py": src(
        "from fastapi import FastAPI",
        "import items, users",
        "app = FastAPI()",
        'app.include_router(items.router, prefix="/v1")',
        'app.include_router(items.router, prefix="/v2")',
        'for m, p in [(users, "/u")]:',
        "    app.include_router(m.router, prefix=p)",
        "for r in (users.router,):",
        "    app.include_router(r)",
      ),
    });
    expect(routes(g).filter((r) => /items|users/.test(r))).toEqual(["GET:/u/users", "GET:/users", "GET:/v1/items/{id}", "GET:/v2/items/{id}"]);
  });

  it("factories, router classes, functions taking the app, sub-applications and imported apps", async () => {
    const g = await scan({
      "app/core.py": src("from fastapi import FastAPI", "app = FastAPI()", "v2 = FastAPI()", 'app.mount("/v2", v2)'),
      "app/factory.py": src("from fastapi import APIRouter", "def build(svc) -> APIRouter:", "    r = APIRouter()", '    @r.get("/built")', "    def b(): ...", "    return r"),
      "app/klass.py": src("from fastapi import APIRouter", "class Orders:", "    def __init__(self):", '        self.router = APIRouter(prefix="/orders")', '        self.router.add_api_route("/{id}", self.show, methods=["GET"])', "    def show(self, id): ..."),
      "app/other.py": src("from core import app, v2", '@app.get("/ping")', "def ping(): ...", '@v2.get("/pong")', "def pong(): ..."),
      "app/reg.py": src("from factory import build", "from klass import Orders", "def register(application):", '    application.include_router(build(1), prefix="/f")', '    application.include_router(Orders().router, prefix="/k")', '    @application.get("/inline")', "    def inline(): ..."),
      "app/main.py": src("from core import app", "from reg import register", "register(app)"),
    });
    expect(routes(g)).toEqual(["GET:/f/built", "GET:/inline", "GET:/k/orders/{id}", "GET:/ping", "GET:/v2/pong"]);
  });

  it("prefix from settings / env is inferred; unresolvable prefix and dynamic mounts are inferred with a reason", async () => {
    const g = await scan({
      "app/config.py": src("from pydantic_settings import BaseSettings", "class Settings(BaseSettings):", '    API_V1: str = "/api/v1"', "settings = Settings()"),
      "app/items.py": ITEMS,
      "app/users.py": src("from fastapi import APIRouter", 'router = APIRouter(prefix="/users")', '@router.get("/me")', "def me(): ..."),
      "app/lone.py": src("from fastapi import APIRouter", "router = APIRouter()", '@router.get("/lone")', "def me(): ..."),
      "app/main.py": src("import importlib", "from fastapi import FastAPI", "from config import settings", "import items, users", "app = FastAPI()", "app.include_router(items.router, prefix=settings.API_V1)", "def go(where, names):", "    app.include_router(users.router, prefix=where)", "    for n in names:", "        app.include_router(importlib.import_module(n).router)"),
    });
    expect(routes(g)).toEqual(["GET:/api/v1/items/{id}", "GET:/lone", "GET:/users/me"]);
    expect(node(g, "GET:/api/v1/items/{id}").confidence).toBe("inferred");
    expect(reason(g, "GET:/api/v1/items/{id}")).toMatch(/API_V1/);
    expect(node(g, "GET:/users/me").confidence).toBe("inferred");
    expect(reason(g, "GET:/users/me")).toMatch(/prefix not statically resolvable/);
  });

  it("importlib mounts leave the router's prefix in doubt", async () => {
    const g = await scan({
      "app/home.py": src("from flask import Blueprint", 'bp = Blueprint("home", __name__, url_prefix="/home")', '@bp.route("/x")', "def x(): ..."),
      "app/main.py": src("from flask import Flask", "from importlib import import_module", "app = Flask(__name__)", 'for n in ("home",):', "    m = import_module(n)", "    app.register_blueprint(m.bp)"),
    });
    expect(node(g, "GET:/home/x").confidence).toBe("inferred");
    expect(reason(g, "GET:/home/x")).toMatch(/mounted dynamically at app\/main\.py:6/);
  });

  it("a placeholder inside the prefix is not exact; test files do not add mounts; library routers are no doubt", async () => {
    const g = await scan({
      "app/items.py": ITEMS,
      "app/users.py": src("from fastapi import APIRouter", "router = APIRouter()", '@router.get("/users")', "def me(): ..."),
      "app/main.py": src("from fastapi import FastAPI", "from fastapi_users import FastAPIUsers", "from items import router", "fu = FastAPIUsers()", "app = FastAPI()", "def go(v):", '    app.include_router(router, prefix=f"/{v}")', '    app.include_router(fu.get_auth_router(1), prefix="/auth")'),
      "tests/test_items.py": src("from fastapi import FastAPI", "from app.items import router", "app = FastAPI()", "app.include_router(router)"),
    });
    expect(routes(g)).toEqual(["GET:/users", "GET:/{v}/items/{id}"]);
    expect(node(g, "GET:/{v}/items/{id}").confidence).toBe("inferred");
    expect(node(g, "GET:/users").confidence).toBe("inferred"); // never mounted, but not because of the library's router
    expect(g.edgesById["http:GET:/users|http_call|service:svc"].ambiguityReason).toBe("no mount of this router is visible, so a prefix may be missing");
  });

  it("look-alikes emit nothing", async () => {
    const g = await scan({
      "app/cache.py": src("class Router:", "    def get(self, k): ...", "router = Router()"),
      "app/main.py": src("from cache import router", "from other import app", '@router.get("/x")', "def a(): ...", '@app.get("/y")', "def b(): ...", 'app.include_router(router, prefix="/z")'),
    });
    expect(routes(g)).toEqual([]);
  });
});

describe("Flask blueprints across files", () => {
  it("registration url_prefix overrides the blueprint's own; package blueprints; nested; create_app", async () => {
    const g = await scan({
      "web/__init__.py": src("from flask import Flask", "def create_app():", "    app = Flask(__name__)", "    from .orders import bp as orders_bp", "    from .admin import admin", "    from web.plain import plain", '    app.register_blueprint(orders_bp, url_prefix="/shop")', "    app.register_blueprint(admin)", '    app.register_blueprint(plain, url_prefix="/p1")', '    app.register_blueprint(plain, url_prefix="/p2", name="again")', "    return app"),
      "web/orders/__init__.py": src("from flask import Blueprint", 'bp = Blueprint("orders", __name__, url_prefix="/ignored")', "from . import views"),
      "web/orders/views.py": src("from web.orders import bp", '@bp.route("/<int:id>", methods=["GET", "POST"])', "def show(id): ..."),
      "web/admin.py": src("from flask import Blueprint", 'admin = Blueprint("admin", __name__, url_prefix="/admin")', 'users = Blueprint("users", __name__, url_prefix="/users")', "admin.register_blueprint(users)", '@users.get("/all")', "def u(): ..."),
      "web/plain.py": src("import flask", 'plain = flask.Blueprint("plain", __name__)', 'plain.add_url_rule("/x", view_func=None)'),
    });
    expect(routes(g)).toEqual(["GET:/admin/users/all", "GET:/p1/x", "GET:/p2/x", "GET:/shop/{id}", "POST:/shop/{id}"]);
    expect(node(g, "GET:/shop/{id}").confidence).toBe("exact");
  });
});

describe("aiohttp.web", () => {
  it("route lists, router.add_*, RouteTableDef, sub-apps, setup_routes(app)", async () => {
    const g = await scan({
      "srv/routes.py": src("from views import index", "def setup_routes(app):", '    app.router.add_get("/", index)', '    app.router.add_route("*", "/any", index)'),
      "srv/table.py": src("from aiohttp import web", "routes = web.RouteTableDef()", '@routes.post("/orders")', "async def add(r): ...", '@routes.view("/v")', "class V(web.View): ..."),
      "srv/main.py": src("from aiohttp import web", "from routes import setup_routes", "from table import routes", "app = web.Application()", "admin = web.Application()", "setup_routes(app)", "app.add_routes(routes)", 'app.add_routes([web.get("/items/{id}", h), web.delete("/items/{id}", h)])', 'admin.add_routes([web.get("/stats", h)])', 'app.add_subapp("/admin", admin)'),
    });
    expect(routes(g)).toEqual(["ANY:/any", "ANY:/v", "DELETE:/items/{id}", "GET:/", "GET:/admin/stats", "GET:/items/{id}", "POST:/orders"]);
  });
});

describe("Django include()", () => {
  it("modules by string / object / tuple, nested, inline lists, list variables, regex, mounted twice", async () => {
    const g = await scan({
      "proj/urls.py": src(
        "from django.urls import include, path, re_path",
        "from billing import urls as billing_urls",
        "extra = [path('reports/', v)]",
        "urlpatterns = [",
        '    path("api/", include("orders.urls")),',
        '    path("v2/", include("orders.urls")),',
        '    re_path(r"^billing/", include((billing_urls, "billing"), namespace="b")),',
        '    path("credit/", include(extra)),',
        '    path("in/", include([path("line/", v)])),',
        '    path("auth/", include("rest_framework.urls")),',
        '    path("home/", v),',
        "]",
      ),
      "orders/urls.py": src("from django.urls import path, include", 'urlpatterns = [path("orders/<int:id>/", v), path("sub/", include("orders.sub.urls"))]'),
      "orders/sub/urls.py": src("from django.urls import path", "urlpatterns = []", 'urlpatterns += [path("deep", v)]'),
      "billing/urls.py": src("from django.conf.urls import url", "urlpatterns = [url(r'^inv/(?P<pk>\\d+)/$', v)]"),
    });
    expect(routes(g)).toEqual(["ANY:/api/orders/{id}", "ANY:/api/sub/deep", "ANY:/billing/inv/{pk}", "ANY:/credit/reports", "ANY:/home", "ANY:/in/line", "ANY:/v2/orders/{id}", "ANY:/v2/sub/deep"]);
    expect(node(g, "ANY:/api/orders/{id}").confidence).toBe("exact");
  });

  it("a dynamic include makes unmounted URLconfs inferred; path() of another library is nothing", async () => {
    const g = await scan({
      "proj/urls.py": src("from django.urls import include, path", 'urlpatterns = [path("p/", include(name)) for name in load()]'),
      "a/urls.py": src("from django.urls import path", 'urlpatterns = [path("a/", v)]'),
      "b/x.py": src("from pathlib import path", 'x = path("b/", v)'),
    });
    expect(routes(g)).toEqual(["ANY:/a"]);
    expect(node(g, "ANY:/a").confidence).toBe("inferred");
    expect(reason(g, "ANY:/a")).toMatch(/included dynamically at proj\/urls\.py:2/);
  });
});

describe("Django REST Framework routers", () => {
  it("full, read-only, mixin and explicit viewsets; lookup; @action; mounted through another file", async () => {
    const g = await scan({
      "proj/urls.py": src("from django.urls import include, path", 'urlpatterns = [path("api/", include("shop.urls"))]'),
      "shop/urls.py": src("from rest_framework.routers import DefaultRouter", "from django.urls import path, include", "from . import views", "from .views import TagViewSet", "router = DefaultRouter()", 'router.register(r"orders", views.OrderViewSet, basename="order")', 'router.register("tags", TagViewSet)', 'router.register("carts", views.CartViewSet)', 'router.register("logs", views.LogViewSet)', 'urlpatterns = [path("", include(router.urls))]'),
      "shop/base.py": src("from rest_framework import viewsets, mixins", "class CreateOnly(mixins.CreateModelMixin, viewsets.GenericViewSet):", "    pass"),
      "shop/views.py": src(
        "from rest_framework import viewsets",
        "from rest_framework.decorators import action",
        "from .base import CreateOnly",
        "class OrderViewSet(viewsets.ModelViewSet):",
        '    lookup_field = "number"',
        '    @action(detail=True, methods=["post"], url_path="mark-paid")',
        "    def mark_paid(self, request, number=None): ...",
        "    @mark_paid.mapping.delete",
        "    def unmark(self, request, number=None): ...",
        "    @action(detail=False)",
        "    def recent(self, request): ...",
        "class TagViewSet(viewsets.ReadOnlyModelViewSet):",
        '    lookup_field = "slug"',
        '    lookup_url_kwarg = "tag"',
        "class CartViewSet(CreateOnly):",
        "    def destroy(self, request, pk=None): ...",
        "class LogViewSet(viewsets.ModelViewSet):",
        '    http_method_names = ["get", "head"]',
      ),
    });
    expect(routes(g)).toEqual([
      "DELETE:/api/carts/{pk}",
      "DELETE:/api/orders/{number}",
      "DELETE:/api/orders/{number}/mark-paid",
      "GET:/api/logs",
      "GET:/api/logs/{pk}",
      "GET:/api/orders",
      "GET:/api/orders/recent",
      "GET:/api/orders/{number}",
      "GET:/api/tags",
      "GET:/api/tags/{tag}",
      "PATCH:/api/orders/{number}",
      "POST:/api/carts",
      "POST:/api/orders",
      "POST:/api/orders/{number}/mark-paid",
      "PUT:/api/orders/{number}",
    ]);
    expect(node(g, "GET:/api/orders").confidence).toBe("exact");
  });

  it("urlpatterns = router.urls, registry.extend, nested routers, unknown viewsets, unmounted routers", async () => {
    const g = await scan({
      "proj/urls.py": src("from django.urls import include, path", "from rest_framework import routers", "from rest_framework_nested.routers import NestedSimpleRouter", "from shop.urls import router as shop_router", "from ext import ThingViewSet", "router = routers.SimpleRouter()", "router.registry.extend(shop_router.registry)", 'router.register("things", ThingViewSet)', 'nested = NestedSimpleRouter(router, "things", lookup="thing")', 'nested.register("parts", ThingViewSet)', "urlpatterns = router.urls", "urlpatterns += nested.urls"),
      "shop/urls.py": src("from rest_framework.routers import DefaultRouter", "from rest_framework.viewsets import ReadOnlyModelViewSet", "class S(ReadOnlyModelViewSet): ...", "router = DefaultRouter()", 'router.register("shops", S)', "lost = DefaultRouter()", 'lost.register("lost", S)'),
    });
    const r = routes(g);
    expect(r).toContain("GET:/shops/{pk}");
    expect(r).not.toContain("POST:/shops");
    expect(r).toContain("DELETE:/things/{pk}");
    expect(r).toContain("GET:/things/{thing_pk}/parts/{pk}");
    expect(node(g, "GET:/shops").confidence).toBe("exact");
    expect(reason(g, "GET:/things")).toMatch(/viewset class not found/);
    expect(node(g, "GET:/lost").confidence).toBe("inferred");
    expect(reason(g, "GET:/lost")).toMatch(/mount prefix unknown/);
  });

  it("register() of anything else is not a route", async () => {
    const g = await scan({ "a.py": src("from django.contrib import admin", "import rest_framework", "from plugins import registry", 'registry.register("x", Y)', "admin.site.register(Order, OrderAdmin)") });
    expect(routes(g)).toEqual([]);
  });
});
