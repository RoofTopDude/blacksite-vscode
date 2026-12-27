import { describe, expect, it } from "vitest";
import { collectDatastoreRefs, datastoreKey, datastoreVerdict } from "../src/datastores.js";

const names = (path: string, content: string): string[] =>
  collectDatastoreRefs(path, content).map((ref) => `${ref.role}:${ref.embedded ? "file" : "db"}:${ref.name}`);

describe("collectDatastoreRefs", () => {
  it("reads the database name from URLs, JDBC, DSNs and connection strings, never credentials", () => {
    expect(names("a.py", `DSN = "postgresql://orders:${"s3cret"}@db-core:5432/acme_core?sslmode=require"`)).toEqual(["use:db:acme_core"]);
    expect(names("a.conf", "flyway.url=jdbc:postgresql://db-core:5432/acme_core")).toEqual(["use:db:acme_core"]);
    expect(names("a.py", `create_engine("mysql+pymysql://u@h/shop")`)).toEqual(["use:db:shop"]);
    expect(names("a.php", `new PDO('pgsql:host=db-core;dbname=acme_core')`)).toEqual(["use:db:acme_core"]);
    expect(names("a.cs", `"Server=sql01;Database=Billing;Trusted_Connection=True"`)).toEqual(["use:db:billing"]);
    expect(names("a.go", `conn := "host=db user=x dbname=ledger sslmode=disable"`)).toEqual(["use:db:ledger"]);
    expect(names("a.java", `"jdbc:sqlserver://sql01:1433;databaseName=Payroll"`)).toEqual(["use:db:payroll"]);
  });

  it("does not read an unrelated Database assignment or a placeholder as a database", () => {
    expect(names("a.cs", `options.Database = "orders";`)).toEqual([]);
    expect(names("a.py", `"postgresql://u@localhost/db"`)).toEqual([]);
    expect(names("a.ts", "const url = `postgres://${user}@${host}/${name}`;")).toEqual([]);
  });

  it("reads embedded SQLite files from the common openers", () => {
    expect(names("a.php", `new PDO('sqlite:/var/lib/portal/cache.db')`)).toEqual(["use:file:/var/lib/portal/cache.db"]);
    expect(names("a.py", `sqlite3.connect("app.db")`)).toEqual(["use:file:app.db"]);
    expect(names("a.py", `create_engine("sqlite:///./data/app.db")`)).toEqual(["use:file:./data/app.db"]);
    expect(names("a.ts", `import Database from "better-sqlite3";\nconst db = new Database("blog.db");`)).toEqual(["use:file:blog.db"]);
    expect(names("a.ts", `const db = new Database("blog.db");`)).toEqual([]);
    expect(names("a.cs", `new SqliteConnection("Data Source=local.db")`)).toEqual(["use:file:local.db"]);
    expect(names("a.py", `sqlite3.connect(":memory:")`)).toEqual([]);
  });

  it("reads databases that infrastructure creates", () => {
    expect(names("main.tf", `resource "aws_db_instance" "core" {\n  db_name = "acme_core"\n}`)).toEqual(["provision:db:acme_core"]);
    expect(names("main.tf", `resource "postgresql_database" "dw" {\n  name  = "acme_dw"\n  owner = "etl"\n}`)).toEqual(["provision:db:acme_dw"]);
    expect(names("docker-compose.yml", "services:\n  db:\n    environment:\n      POSTGRES_DB: shop\n")).toEqual(["provision:db:shop"]);
    expect(names("init.sql", "CREATE DATABASE ledger;\n\\c ledger\nCREATE TABLE entries (id int);")).toEqual(["provision:db:ledger", "use:db:ledger"]);
    /* Only in infrastructure files: a Python `db_name = "x"` is just a variable. */
    expect(names("settings.py", `db_name = "acme_core"`)).toEqual([]);
  });
});

describe("datastoreVerdict", () => {
  const set = (...keys: string[]) => new Set(keys);

  it("separates the same database, different databases, and not knowing", () => {
    expect(datastoreVerdict(set("db:a"), set("db:a", "db:b"))).toEqual({ verdict: "same", shared: ["db:a"] });
    expect(datastoreVerdict(set("db:a"), set("db:b")).verdict).toBe("different");
    expect(datastoreVerdict(set("db:a"), set()).verdict).toBe("unknown");
    expect(datastoreVerdict(set(), set()).verdict).toBe("unknown");
  });

  it("treats a side that only opens embedded files as private to itself", () => {
    expect(datastoreVerdict(set("file:blog::blog.db"), set()).verdict).toBe("different");
    expect(datastoreVerdict(set("file:/srv/shared.db"), set("file:/srv/shared.db")).verdict).toBe("same");
  });

  it("scopes a relative embedded path to its service and keeps an absolute one shareable", () => {
    const ref = (name: string) => ({ name, embedded: true, role: "use" as const, offset: 0, evidence: "" });
    expect(datastoreKey(ref("app.db"), "svc-a")).not.toBe(datastoreKey(ref("app.db"), "svc-b"));
    expect(datastoreKey(ref("/srv/app.db"), "svc-a")).toBe(datastoreKey(ref("/srv/app.db"), "svc-b"));
  });
});
