import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runScan } from "../src/cli/scan.js";
import type { CallGraph } from "../src/core/types.js";
import { makeCtx } from "./helpers.js";

// SQLModel tables and SQLAlchemy 2.0 / SQLModel reads and writes through model classes.

async function scan(files: Record<string, string>): Promise<CallGraph> {
  const { dir } = makeCtx({ "pyproject.toml": `[project]\nname = "svc"\n`, ...files });
  return (await runScan([dir], join(dir, ".lscall/graph.json"), dir, { langs: ["py"] })).graph;
}
const src = (...lines: string[]) => lines.join("\n") + "\n";
const RANK: Record<string, string> = { exact: "", inferred: " ~", dynamic: " ?" };
const out = (g: CallGraph) =>
  Object.values(g.edgesById)
    .map((e) => `${e.kind} ${e.target}${RANK[e.confidence]}`)
    .sort();
/** Distinct lines of an edge (a line can name a model twice). */
const linesOf = (g: CallGraph, id: string) => [...new Set((g.edgesById[id]?.locations ?? []).map((l) => `${l.file}:${l.line}`))].sort();

const SQLMODEL = src(
  "from sqlmodel import Field, SQLModel",
  "class CarBase(SQLModel):",
  "    plate: str",
  "class CarIn(CarBase):",
  "    pass",
  "class Car(CarBase, table=True):",
  "    id: int = Field(primary_key=True)",
  "class RentalDeal(SQLModel, table=True):",
  "    id: int = Field(primary_key=True)",
  "class Fine(SQLModel, table=True):",
  '    __tablename__ = "traffic_fines"',
  "    id: int = Field(primary_key=True)",
  "class Off(SQLModel, table=False):",
  "    id: int",
);
const SQLALCHEMY = src(
  "from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column",
  "class Base(DeclarativeBase): ...",
  "class Car(Base):",
  '    __tablename__ = "cars"',
  "    id: Mapped[int] = mapped_column(primary_key=True)",
  "class Fine(Base):",
  '    __tablename__ = "fines"',
  "    id: Mapped[int] = mapped_column(primary_key=True)",
);

describe("SQLModel", () => {
  it("table=True classes: lower-cased class name (inferred), __tablename__ (exact); other models are not tables", async () => {
    const g = await scan({ "app/models.py": SQLMODEL });
    expect(out(g)).toEqual(["queries db:sql:car ~", "queries db:sql:rentaldeal ~", "queries db:sql:traffic_fines"]);
    expect(g.edgesById["service:svc|queries|db:sql:car"].ambiguityReason).toMatch(/SQLModel default table name of class Car/);
    expect(g.nodesById["db:sql:car"]).toMatchObject({ kind: "table", layer: "data", label: "SQL car" });
  });

  it("select / get / func.count().select_from read; delete(Model) writes; aliases and namespace imports", async () => {
    const g = await scan({
      "app/models.py": SQLMODEL,
      "app/a.py": src("from sqlmodel import Session, func, select as pick", "from app.models import Car as Auto", "def f(s: Session):", "    q = pick(Auto).where(Auto.plate == 'x').limit(1)", "    return s.exec(q).first()"),
      "app/b.py": src("from sqlmodel import func, select", "from .models import RentalDeal", "def f(s):", "    return s.exec(", "        select(func.count())", "        .select_from(RentalDeal)", "        .where(RentalDeal.id > 1)", "    ).one()"),
      "app/c.py": src("import sqlmodel", "from app import models", "def f(s: sqlmodel.Session, i):", "    s.exec(sqlmodel.delete(models.Fine))", "    return s.get(models.Fine, i)"),
      "app/d.py": src("from sqlmodel import select", "from app.models import CarIn, RentalDeal, Car", "a = select(Car.id, RentalDeal).join(RentalDeal)"),
    });
    expect(linesOf(g, "service:svc|reads_from|db:sql:car")).toEqual(["app/a.py:4", "app/d.py:3"]);
    expect(linesOf(g, "service:svc|reads_from|db:sql:rentaldeal")).toEqual(["app/b.py:6", "app/d.py:3"]);
    expect(linesOf(g, "service:svc|reads_from|db:sql:traffic_fines")).toEqual(["app/c.py:5"]);
    expect(linesOf(g, "service:svc|writes_to|db:sql:traffic_fines")).toEqual(["app/c.py:4"]);
    expect(g.edgesById["service:svc|reads_from|db:sql:traffic_fines"].confidence).toBe("exact");
    expect(g.edgesById["service:svc|reads_from|db:sql:car"].confidence).toBe("inferred");
    expect(out(g).some((x) => x.includes("?"))).toBe(false);
  });

  it("add / delete of constructed, validated, fetched, annotated, injected and returned objects", async () => {
    const g = await scan({
      "app/models.py": SQLMODEL,
      "app/deps.py": src(
        "from typing import Annotated",
        "from collections.abc import Generator",
        "from fastapi import Depends",
        "from sqlmodel import Session",
        "from app.models import Car",
        "def get_session() -> Generator[Session]:",
        "    with Session(engine) as s:",
        "        yield s",
        "Db = Annotated[Session, Depends(get_session)]",
        "Mine = Annotated[Car, Depends(load)]",
      ),
      "app/api.py": src(
        "from sqlmodel import select",
        "from app.deps import Db, Mine",
        "from app.models import Car, CarIn, Fine, RentalDeal",
        "def made(db: Db):",
        "    db.add(Car(plate='x'))",
        "def valid(db: Db, body: CarIn):",
        "    car = Car.model_validate(body)",
        "    db.add(car)",
        "def drop(db: Db, i):",
        "    fine = db.get(Fine, i)",
        "    db.delete(fine)",
        "def mine(db: Db, car: Mine):",
        "    db.add(car)",
        "def find(db: Db) -> RentalDeal | None:",
        "    return cache(db)",
        "def ret(db: Db):",
        "    d = find(db)",
        "    db.add(d)",
        "def one(db: Db):",
        "    fine = db.exec(select(Fine).where(Fine.id == 1)).first()",
        "    db.add(fine)",
        "def many(db: Db, rows):",
        "    for f in db.exec(select(Fine)).all():",
        "        db.delete(f)",
        "    db.add_all([Car(plate=r) for r in rows])",
        "    db.add_all([Fine(), RentalDeal()])",
      ),
    });
    expect(linesOf(g, "service:svc|writes_to|db:sql:car")).toEqual(["app/api.py:13", "app/api.py:25", "app/api.py:5", "app/api.py:8"]);
    expect(linesOf(g, "service:svc|writes_to|db:sql:traffic_fines")).toEqual(["app/api.py:11", "app/api.py:21", "app/api.py:24", "app/api.py:26"]);
    expect(linesOf(g, "service:svc|writes_to|db:sql:rentaldeal")).toEqual(["app/api.py:18", "app/api.py:26"]);
    expect(out(g).some((x) => x.includes("?"))).toBe(false);
  });

  it("unknown model or object -> dynamic edge with a reason", async () => {
    const g = await scan({
      "app/repo.py": src("from sqlmodel import Session, select", "class Repo:", "    def __init__(self, model, s: Session):", "        self.model = model", "        self.s = s", "    def all(self):", "        return self.s.exec(select(self.model)).all()", "    def save(self, obj):", "        self.s.add(obj)"),
    });
    expect(out(g)).toEqual(["reads_from db:sql:<dynamic> ?", "writes_to db:sql:<dynamic> ?"]);
    for (const e of Object.values(g.edgesById)) expect(e.ambiguityReason).toMatch(/model class not statically known/);
  });

  it("same method names on other objects, other select functions and non-table models give nothing", async () => {
    const g = await scan({
      "app/schemas.py": src("from sqlmodel import SQLModel", "class Note(SQLModel):", "    text: str", "class Car: ..."),
      "app/x.py": src(
        "from select import select",
        "from sqlmodel import Session, select as sel, func",
        "from app.schemas import Car, Note",
        "select([1], [], [])",
        "seen = set()",
        "seen.add(Car())",
        "registry = {}",
        "registry.get(Car, 1)",
        "def f(cache, s: Session):",
        "    cache.add(Note(text='x'))",
        "    cache.get(Note, 1)",
        "    cache.delete('k')",
        "    s.exec(sel(1))",
        "    s.exec(sel(func.now()))",
      ),
    });
    expect(out(g)).toEqual([]);
  });

  it("a set or cache that holds table objects is not the database", async () => {
    const g = await scan({ "app/models.py": SQLMODEL, "app/x.py": src("import sqlmodel", "from app.models import Car", "seen = set()", "seen.add(Car())", "def f(cache):", "    cache.get(Car, 1)", "    cache.delete(Car())") });
    expect(out(g).filter((x) => !x.startsWith("queries"))).toEqual([]);
  });
});

describe("SQLAlchemy 2.0", () => {
  it("select, scalars, get, query, insert/update/delete, sessionmaker and AsyncSession", async () => {
    const g = await scan({
      "app/models.py": SQLALCHEMY,
      "app/db.py": src("from sqlalchemy.orm import sessionmaker", "from sqlalchemy.ext.asyncio import async_sessionmaker", "SessionLocal = sessionmaker(bind=engine)", "AsyncLocal = async_sessionmaker(engine)"),
      "app/r.py": src("import sqlalchemy as sa", "from sqlalchemy.orm import Session", "from app.models import Car", "def f(s: Session):", "    return s.scalars(sa.select(Car).where(Car.id == 1)).all()"),
      "app/w.py": src(
        "from sqlalchemy import delete, insert, select, update",
        "from sqlalchemy.dialects.postgresql import insert as pg_insert",
        "from app.db import AsyncLocal, SessionLocal",
        "from app.models import Car, Fine",
        "def a():",
        "    with SessionLocal() as s:",
        "        s.add(Fine())",
        "        s.query(Fine).filter(Fine.id == 1).delete()",
        "        s.query(Car).first()",
        "async def b():",
        "    async with AsyncLocal() as s:",
        "        car = (await s.execute(select(Car).where(Car.id == 1))).scalar_one_or_none()",
        "        await s.delete(car)",
        "        await s.execute(insert(Car).values(id=1))",
        "        await s.execute(pg_insert(Car).values(id=1).on_conflict_do_nothing())",
        "        await s.execute(update(Car).values(id=2))",
        "        await s.execute(delete(Fine))",
      ),
    });
    expect(linesOf(g, "service:svc|reads_from|db:sql:cars")).toEqual(["app/r.py:5", "app/w.py:12", "app/w.py:9"]);
    expect(linesOf(g, "service:svc|writes_to|db:sql:cars")).toEqual(["app/w.py:13", "app/w.py:14", "app/w.py:15", "app/w.py:16"]);
    expect(linesOf(g, "service:svc|writes_to|db:sql:fines")).toEqual(["app/w.py:17", "app/w.py:7", "app/w.py:8"]);
    expect(Object.values(g.edgesById).every((e) => e.confidence === "exact")).toBe(true);
  });

  it("Core tables, a subquery, Flask-SQLAlchemy db.session, a table name from a constant and from a mixin", async () => {
    const g = await scan({
      "app/names.py": 'T = "parts"\n',
      "app/m.py": src(
        "from flask_sqlalchemy import SQLAlchemy",
        "from sqlalchemy import Column, Integer, MetaData, Table",
        "from app.names import T",
        "db = SQLAlchemy()",
        "class Part(db.Model):",
        "    __tablename__ = T",
        "class Named:",
        '    __tablename__ = "bolts"',
        "class Bolt(Named, db.Model): ...",
        'stock = Table("stock", MetaData(), Column("id", Integer))',
      ),
      "app/x.py": src("from sqlalchemy import select, func", "from app.m import Bolt, Part, db, stock", "def f():", "    db.session.add(Part())", "    sub = select(stock.c.id).subquery()", "    db.session.execute(select(func.max(sub.c.id)))", "    db.session.execute(select(sub))", "    db.session.execute(db.select(Bolt))"),
    });
    expect(out(g).filter((x) => !x.startsWith("queries"))).toEqual(["reads_from db:sql:bolts", "reads_from db:sql:stock", "writes_to db:sql:parts ~"]);
  });

  it("declared_attr __tablename__: the class name is followed, any other computation is dynamic", async () => {
    const g = await scan({
      "app/m.py": src(
        "from sqlalchemy import select as pick",
        "from sqlalchemy.orm import DeclarativeBase, declared_attr",
        "class Base(DeclarativeBase):",
        "    @declared_attr.directive",
        "    def __tablename__(cls) -> str:",
        "        return cls.__name__.lower()",
        "class Odd(DeclarativeBase):",
        "    @declared_attr.directive",
        "    def __tablename__(cls) -> str:",
        "        return snake(cls.__name__)",
        "class Crane(Base): ...",
        "class Winch(Odd): ...",
        "a = pick(Crane)",
        "b = pick(Winch)",
      ),
    });
    expect(out(g)).toEqual(["reads_from db:sql:<dynamic> ?", "reads_from db:sql:crane ~"]);
  });

  it("a long statement chain stays cheap", async () => {
    const g = await scan({ "app/models.py": SQLALCHEMY, "app/x.py": src("from sqlalchemy import select", "from app.models import Car", "q = select(Car)", ...Array.from({ length: 40 }, (_, i) => `q = q.where(Car.id != ${i}).where(Car.id != ${i})`), "def f(s: 'Session'):", "    s.delete(s.scalars(q).first())") });
    expect(out(g)).toContain("reads_from db:sql:cars");
  });
});
