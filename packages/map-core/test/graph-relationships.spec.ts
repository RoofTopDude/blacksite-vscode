import { describe, expect, it } from "vitest";
import { buildServiceRelationships, detectServices, type IndexedFileContent } from "../src/relationship-indexer.js";
import { buildProjectTopology } from "../src/project-topology.js";

function file(path: string, content: string): IndexedFileContent {
  return { path, content };
}

describe("detectServices", () => {
  it("discovers monorepo service roots from common project markers", () => {
    const services = detectServices([
      "services/users/package.json",
      "services/billing/pyproject.toml",
      "libs/common/src/index.ts",
    ]);

    expect(services.map((service) => service.root).sort()).toEqual(["services/billing", "services/users"]);
    expect(services.find((service) => service.root === "services/users")?.markers).toContain("package.json");
  });

  it("recognizes .NET (.csproj/.sln), Gradle, Ruby, and PHP project markers", () => {
    const services = detectServices([
      "services/orders-api/OrdersApi.csproj",
      "services/billing/build.gradle.kts",
      "services/legacy/Gemfile",
      "services/reports/composer.json",
      "services/mobile/pubspec.yaml",
      "services/realtime/mix.exs",
      "services/analytics/build.sbt",
      "services/scripting/acme.rockspec",
      "Solution.sln",
    ]);

    expect(services.map((service) => service.root).sort()).toEqual([
      ".", "services/analytics", "services/billing", "services/legacy", "services/mobile",
      "services/orders-api", "services/realtime", "services/reports", "services/scripting",
    ]);
  });
});

describe("buildServiceRelationships", () => {
  it("matches an OpenAPI provider to a fetch consumer by method and path", () => {
    const result = buildServiceRelationships([
      file("services/users/openapi.yaml", `
openapi: 3.0.0
paths:
  /users/{id}:
    get:
      operationId: getUser
`),
      file("services/users/package.json", "{}"),
      file("services/web/package.json", "{}"),
      file("services/web/src/client.ts", `export async function load(id: string) { return fetch("http://users:3000/users/" + id); }`),
    ]);

    expect(result.truncated).toBe(false);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([
      expect.objectContaining({
        kind: "api",
        serviceFrom: "services/web",
        serviceTo: "services/users",
        label: "GET /users/{id}",
        sourcePath: "services/web/src/client.ts",
        targetPath: "services/users/openapi.yaml",
      }),
    ]);
  });

  it("raises confidence when a path match is corroborated by an independent name match", () => {
    const result = buildServiceRelationships([
      file("services/backend-one/package.json", "{}"),
      file("services/backend-one/src/routes.ts", `app.get("/status", handler);`),
      file("services/caller-a/package.json", "{}"),
      file("services/caller-a/src/client.ts", `fetch("http://localhost:9999/status");`),
      file("services/caller-b/package.json", "{}"),
      file("services/caller-b/src/client.ts", `fetch("http://backend-one:9999/status");`),
    ]);

    const edges = result.edges.filter((edge) => edge.kind === "api");
    const pathOnly = edges.find((edge) => edge.sourcePath === "services/caller-a/src/client.ts");
    const corroborated = edges.find((edge) => edge.sourcePath === "services/caller-b/src/client.ts");
    // Same path match in both cases; caller-b's host also names the target
    // service ("backend-one"), an independent signal path-matching alone
    // doesn't have — that corroboration earns a higher confidence tier.
    expect(pathOnly?.confidence).toBeCloseTo(0.9);
    expect(corroborated?.confidence).toBeCloseTo(0.95);
  });

  it("matches pragmatic route declarations and HTTP clients across services", () => {
    const result = buildServiceRelationships([
      file("apps/orders/package.json", "{}"),
      file("apps/orders/src/routes.ts", `router.post("/orders/:id/cancel", handler);`),
      file("apps/gateway/package.json", "{}"),
      file("apps/gateway/src/api.ts", `axios.post(process.env.ORDERS_SERVICE_URL + "/orders/123/cancel");`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");

    expect(apiEdge).toMatchObject({
      kind: "api",
      serviceFrom: "apps/gateway",
      serviceTo: "apps/orders",
      label: "POST /orders/:id/cancel",
    });
    expect(apiEdge?.evidence?.join(" ")).toContain("ORDERS_SERVICE_URL");
  });

  it("matches GraphQL operations to schema fields", () => {
    const result = buildServiceRelationships([
      file("services/catalog/package.json", "{}"),
      file("services/catalog/schema.gql", "type Query { product(id: ID!): Product }"),
      file("services/storefront/package.json", "{}"),
      file("services/storefront/src/query.ts", "const q = `query ProductPage { product(id: \"1\") { id } }`;"),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/storefront",
      serviceTo: "services/catalog",
      label: "Query.product",
    });
  });

  it("matches proto RPC client references to service declarations", () => {
    const result = buildServiceRelationships([
      file("services/identity/package.json", "{}"),
      file("services/identity/protos/auth.proto", "service AuthService { rpc Login (LoginRequest) returns (LoginReply); }"),
      file("services/admin/package.json", "{}"),
      file("services/admin/src/auth.ts", "client.Login({ username });"),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/admin",
      serviceTo: "services/identity",
      label: "AuthService.Login",
    });
  });

  it("matches a Spring Java controller to a JS/TS fetch consumer (polyglot)", () => {
    const result = buildServiceRelationships([
      file("services/inventory/pom.xml", "<project></project>"),
      file("services/inventory/src/main/java/com/acme/inventory/StockController.java", `
@RestController
public class StockController {
  @GetMapping("/inventory/{sku}")
  public Stock getStock(@PathVariable String sku) { return null; }
}
`),
      file("services/storefront/package.json", "{}"),
      file("services/storefront/src/api.ts", `fetch("http://inventory:8080/inventory/ABC123");`),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/storefront",
      serviceTo: "services/inventory",
      label: "GET /inventory/{sku}",
    });
  });

  it("matches a Spring @RequestMapping(method=...) to a RestTemplate consumer", () => {
    const result = buildServiceRelationships([
      file("services/accounts/pom.xml", "<project></project>"),
      file("services/accounts/src/main/java/AccountController.java", `
@RequestMapping(value = "/accounts/{id}", method = RequestMethod.GET)
public Account getAccount(String id) { return null; }
`),
      file("services/ledger/pom.xml", "<project></project>"),
      file("services/ledger/src/main/java/AccountClient.java", `
Account a = restTemplate.getForObject("http://accounts/accounts/42", Account.class);
`),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/ledger",
      serviceTo: "services/accounts",
      label: "GET /accounts/{id}",
    });
  });

  it("matches Go router idioms (Gin/chi/Echo-style) to a stdlib http client", () => {
    const result = buildServiceRelationships([
      file("services/pricing/go.mod", "module github.com/acme/pricing"),
      file("services/pricing/main.go", `
func main() {
	r := gin.Default()
	r.GET("/prices/:sku", getPriceHandler)
	r.Run()
}
`),
      file("services/checkout/go.mod", "module github.com/acme/checkout"),
      file("services/checkout/client.go", `
func fetchPrice(sku string) {
	http.Get("http://pricing:8080/prices/ABC123")
}
`),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/checkout",
      serviceTo: "services/pricing",
      label: "GET /prices/:sku",
    });
  });

  it("matches a method-agnostic net/http HandleFunc registration by path", () => {
    const result = buildServiceRelationships([
      file("services/notify/go.mod", "module github.com/acme/notify"),
      file("services/notify/main.go", `http.HandleFunc("/notify/send", sendHandler)`),
      file("services/worker/go.mod", "module github.com/acme/worker"),
      file("services/worker/send.go", `http.NewRequest("POST", "http://notify/notify/send", body)`),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/worker",
      serviceTo: "services/notify",
    });
  });

  it("matches ASP.NET Core [HttpGet] attributes to an HttpClient consumer", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Controllers/OrdersController.cs", `
[ApiController]
public class OrdersController : ControllerBase {
  [HttpGet("orders/{id}")]
  public IActionResult GetOrder(int id) => Ok();
}
`),
      file("services/billing/Billing.csproj", "<Project></Project>"),
      file("services/billing/OrdersClient.cs", `
public async Task<Order> GetOrder(int id) => await httpClient.GetAsync("http://orders-api/orders/" + id);
`),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/billing",
      serviceTo: "services/orders-api",
    });
  });

  it("expands ASP.NET [controller] tokens while composing controller-level routes", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Controllers/OrdersController.cs", `
[Route("api/[controller]")]
public class OrdersController : ControllerBase {
  [HttpGet]
  public IActionResult List() => Ok();
}
`),
      file("services/billing/Billing.csproj", "<Project></Project>"),
      file("services/billing/OrdersClient.cs", `
public async Task<Orders> List() => await httpClient.GetAsync("http://orders-api/api/orders");
`),
    ]);

    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ kind: "api", serviceFrom: "services/billing", serviceTo: "services/orders-api" });
    /* The route's label carries the literal "[controller]" text (the label is
       always the provider's own declared path) — only the *matching* is
       template-aware, so a real request path like "api/orders" still lines up. */
    expect(apiEdge?.label).toContain("api/Orders");
    expect(apiEdge?.label).not.toContain("[controller]");
  });

  it("composes ASP.NET controller + action routes and expands [action] tokens", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Controllers/OrdersController.cs", `
[Route("api/[controller]")]
public class OrdersController : ControllerBase {
  [HttpGet("[action]/{id}")]
  public IActionResult GetOrder(int id) => Ok();
}
`),
      file("services/billing/Billing.csproj", "<Project></Project>"),
      file("services/billing/OrdersClient.cs", `
public async Task<Order> GetOrder(int id) => await httpClient.GetAsync("http://orders-api/api/orders/getorder/42");
`),
    ]);

    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ kind: "api", serviceFrom: "services/billing", serviceTo: "services/orders-api" });
    expect(apiEdge?.label).toContain("GetOrder");
    expect(apiEdge?.label).not.toContain("[action]");
  });

  it("matches HttpClientFactory named-client BaseAddress patterns", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Controllers/OrdersController.cs", `
[Route("api/[controller]")]
public class OrdersController : ControllerBase {
  [HttpGet("{id}")]
  public IActionResult GetOrder(int id) => Ok();
}
`),
      file("services/billing/Billing.csproj", "<Project></Project>"),
      file("services/billing/Program.cs", `
services.AddHttpClient("orders", client => client.BaseAddress = new Uri("http://orders-api/api/"));
var client = httpClientFactory.CreateClient("orders");
await client.GetAsync("orders/42");
`),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/billing",
      serviceTo: "services/orders-api",
    });
  });

  it("matches typed HttpClient registrations with relative calls", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Controllers/OrdersController.cs", `
[Route("api/[controller]")]
public class OrdersController : ControllerBase {
  [HttpGet("{id}")]
  public IActionResult GetOrder(int id) => Ok();
}
`),
      file("services/billing/Billing.csproj", "<Project></Project>"),
      file("services/billing/Program.cs", `
services.AddHttpClient<OrdersClient>(client => client.BaseAddress = new Uri("http://orders-api/api/"));
`),
      file("services/billing/OrdersClient.cs", `
public class OrdersClient {
  private readonly HttpClient _httpClient;
  public OrdersClient(HttpClient httpClient) { _httpClient = httpClient; }
  public Task<HttpResponseMessage> Get(int id) => _httpClient.GetAsync("orders/42");
}
`),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/billing",
      serviceTo: "services/orders-api",
    });
  });

  it("defaults a RestSharp request with no explicit Method to GET, not any-method", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Controllers/OrdersController.cs", `
[HttpGet("orders/{id}")]
public IActionResult Get(int id) => Ok();

[HttpDelete("orders/{id}")]
public IActionResult Delete(int id) => Ok();
`),
      file("services/billing/Billing.csproj", "<Project></Project>"),
      /* The request carries an absolute URL so the consumer is a verified
         client (a bare relative path is now a same-origin candidate that needs
         topology corroboration — see the same-origin tests below). */
      file("services/billing/OrdersClient.cs", `
var request = new RestRequest("http://orders-api/orders/42");
client.Execute(request);
`),
    ]);

    /* An implicit-GET RestRequest must path-match the GET route only —
       treating the missing Method as "matches any method" (the bug) would
       also wrongly connect it to the DELETE route at the same path. */
    const apiEdges = result.edges.filter((edge) => edge.kind === "api" && edge.serviceFrom === "services/billing");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]?.label).toContain("GET");
  });

  it("gates language-specific route detection by file extension", () => {
    /* A .ts file containing Go-shaped and Java-shaped route text must not be
       scanned by the Go/Java-only detectors — only the always-on JS/decorator
       patterns apply outside their own language. */
    const result = buildServiceRelationships([
      file("services/weird/package.json", "{}"),
      file("services/weird/notes.ts", `
        // r.GET("/should/not/match", h) -- Go-shaped text in a .ts file
        // @GetMapping("/should/not/match") -- Java-shaped text in a .ts file
      `),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("matches a gRPC Stub-suffixed call site to a proto service declaration", () => {
    const result = buildServiceRelationships([
      file("services/identity/package.json", "{}"),
      file("services/identity/protos/auth.proto", "service AuthService { rpc Login (LoginRequest) returns (LoginReply); }"),
      file("services/admin/pom.xml", "<project></project>"),
      file("services/admin/src/main/java/AdminService.java", "authStub.Login(request);"),
    ]);

    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      kind: "api",
      serviceFrom: "services/admin",
      serviceTo: "services/identity",
      label: "AuthService.Login",
    });
  });

  it("tracks config, event, and data relationships as separate layers", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/src/events.ts", `bus.publish("user.created", payload); db.query("insert into users values (?)");`),
      file("services/search/package.json", "{}"),
      file("services/search/src/index.ts", `process.env.USERS_SERVICE_URL; bus.subscribe("user.created", handler); db.query("select * from users");`),
    ]);

    expect(result.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "config", serviceFrom: "services/search", serviceTo: "services/users", label: "USERS_SERVICE_URL" }),
      expect.objectContaining({ kind: "event", serviceFrom: "services/users", serviceTo: "services/search", label: "user.created" }),
      expect.objectContaining({ kind: "data", serviceFrom: "services/users", serviceTo: "services/search", label: "users" }),
    ]));
  });

  it("recognizes API_URL aliases without mistaking Python imports or UI clicks for shared contracts", () => {
    const result = buildServiceRelationships([
      file("services/catalog/package.json", "{}"),
      file("services/catalog/routes.ts", `app.get("/items", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.py", `from catalog import models\nbase = process.env.CATALOG_API_URL\nfetch("\${CATALOG_API_URL}/items")\nbutton.on("click", handler);`),
      file("services/events/package.json", "{}"),
      file("services/events/pub.ts", `bus.publish("ui.click", payload);`),
    ]);
    expect(result.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "api", serviceFrom: "services/web", serviceTo: "services/catalog" }),
      expect.objectContaining({ kind: "config", label: "CATALOG_API_URL" }),
    ]));
    expect(result.edges.some((edge) => edge.kind === "data" && edge.label === "catalog")).toBe(false);
    expect(result.edges.some((edge) => edge.kind === "event" && edge.label === "ui.click")).toBe(false);
  });

  it("links two .NET services that persist the same EF entity as a shared-data relationship", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Data/OrdersContext.cs", `namespace Orders.Data; public class OrdersContext : DbContext { public DbSet<Ticket> Tickets { get; set; } }`),
      file("services/tickets-api/TicketsApi.csproj", "<Project></Project>"),
      file("services/tickets-api/Data/TicketsContext.cs", `namespace Tickets.Data; public class TicketsContext : DbContext { public DbSet<Ticket> Tickets { get; set; } }`),
    ]);

    const ticketEdges = result.edges.filter((edge) => edge.kind === "data" && edge.label === "Ticket");
    expect(ticketEdges.length).toBeGreaterThan(0);
    const roots = new Set(ticketEdges.flatMap((edge) => [edge.serviceFrom, edge.serviceTo]));
    expect(roots).toEqual(new Set(["services/orders-api", "services/tickets-api"]));
  });

  it("maps EF [Table] attributes to a shared-data relationship by table name", () => {
    const result = buildServiceRelationships([
      file("services/a/A.csproj", "<Project></Project>"),
      file("services/a/Entities/Invoice.cs", `namespace A; [Table("Invoices")] public class Invoice {}`),
      file("services/b/B.csproj", "<Project></Project>"),
      file("services/b/Entities/Invoice.cs", `namespace B; [Table("Invoices")] public class Invoice {}`),
    ]);
    expect(result.edges.some((edge) => edge.kind === "data" && edge.label === "Invoices")).toBe(true);
  });

  it("uses project topology to break ambiguous cross-service path matches", () => {
    const files = [
      file("package.json", JSON.stringify({ private: true, workspaces: ["apps/*", "services/*"] })),
      file("apps/web/package.json", JSON.stringify({ name: "@acme/web", dependencies: { "@acme/orders": "workspace:*" } })),
      file("services/orders/package.json", JSON.stringify({ name: "@acme/orders" })),
      file("services/orders/src/routes.ts", `app.get("/status", handler);`),
      file("services/users/package.json", JSON.stringify({ name: "@acme/users" })),
      file("services/users/src/routes.ts", `app.get("/status", handler);`),
      file("apps/web/src/api.ts", `fetch("http://localhost:8080/status");`),
    ];
    const topology = buildProjectTopology(files);
    const result = buildServiceRelationships(files, 5000, topology);

    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({
      kind: "api",
      serviceFrom: "apps/web",
      serviceTo: "services/orders",
    });
  });

  it("preserves exactly tied API providers with stable ambiguity metadata and source lines", () => {
    const files = [
      file("services/alpha-service/package.json", "{}"),
      file("services/alpha-service/routes.ts", `// provider alpha\napp.get("/status", statusHandler);`),
      file("services/beta-service/package.json", "{}"),
      file("services/beta-service/routes.ts", `// provider beta\napp.get("/status", statusHandler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `const ready = true;\nfetch("http://localhost/status");`),
    ];

    const forward = buildServiceRelationships(files);
    const reversed = buildServiceRelationships([...files].reverse());
    const apiEdges = forward.edges.filter((edge) => edge.kind === "api");

    expect(apiEdges).toHaveLength(2);
    expect(new Set(apiEdges.map((edge) => edge.serviceTo))).toEqual(new Set(["services/alpha-service", "services/beta-service"]));
    expect(new Set(apiEdges.map((edge) => edge.ambiguityGroup)).size).toBe(1);
    expect(apiEdges.every((edge) => edge.ambiguousCandidateCount === 2)).toBe(true);
    expect(apiEdges.every((edge) => edge.sourceLine === 1 && edge.targetLine === 1)).toBe(true);
    expect(apiEdges.map((edge) => edge.id).sort()).toEqual(
      reversed.edges.filter((edge) => edge.kind === "api").map((edge) => edge.id).sort(),
    );
  });

  it("aggregates event fan-out by service pair and topic with bounded actionable evidence", () => {
    const files: IndexedFileContent[] = [
      file("services/orders/package.json", "{}"),
      file("services/orders/src/a.ts", `const ready = true;\n\nbus.publish("orders.created", payload);`),
      file("services/orders/src/b.ts", `bus.publish("orders.created", payload);`),
      file("services/search/package.json", "{}"),
      file("services/search/src/a.ts", `// listener\nbus.subscribe("orders.created", handler);\nbus.subscribe("orders.created", audit);`),
      file("services/search/src/b.ts", `bus.subscribe("orders.created", project);`),
    ];
    const forward = buildServiceRelationships(files);
    const reversed = buildServiceRelationships([...files].reverse());
    const eventEdges = forward.edges.filter((edge) => edge.kind === "event" && edge.label === "orders.created");

    expect(eventEdges).toHaveLength(1);
    expect(eventEdges[0]).toMatchObject({
      serviceFrom: "services/orders",
      serviceTo: "services/search",
      sourceOccurrenceCount: 2,
      targetOccurrenceCount: 3,
      occurrenceCount: 6,
      sourcePath: "services/orders/src/a.ts",
      targetPath: "services/search/src/a.ts",
      sourceLine: 2,
      targetLine: 1,
    });
    expect(eventEdges[0]?.evidence?.length).toBeLessThanOrEqual(8);
    expect(eventEdges[0]?.evidence?.join(" ")).toContain("services/orders/src/a.ts:3");
    expect(eventEdges[0]?.id).toBe(reversed.edges.find((edge) => edge.kind === "event")?.id);
  });

  it("aggregates case-normalized data resources without writer-by-reader edge explosion", () => {
    const files: IndexedFileContent[] = [
      file("services/orders/package.json", "{}"),
      file("services/orders/src/a.ts", `db.query("INSERT INTO Orders values (?)");`),
      file("services/orders/src/b.ts", `// write\ndb.query("update orders set state = ?");`),
      file("services/reporting/package.json", "{}"),
      file("services/reporting/src/a.ts", `// read\ndb.query("select * FROM orders");\ndb.query("select * from Orders");`),
      file("services/reporting/src/b.ts", `db.query("select * from orders");`),
    ];
    const result = buildServiceRelationships(files);
    const dataEdges = result.edges.filter((edge) =>
      edge.kind === "data"
      && edge.serviceFrom === "services/orders"
      && edge.serviceTo === "services/reporting"
      && edge.label?.toLowerCase() === "orders"
    );

    expect(dataEdges).toHaveLength(1);
    expect(dataEdges[0]).toMatchObject({
      sourceOccurrenceCount: 2,
      targetOccurrenceCount: 3,
      occurrenceCount: 6,
      sourcePath: "services/orders/src/a.ts",
      targetPath: "services/reporting/src/a.ts",
      sourceLine: 0,
      targetLine: 1,
    });
    expect(dataEdges[0]?.evidence?.length).toBeLessThanOrEqual(8);
  });

  it("matches the whole corpus without a signal-count truncation cap", () => {
    /* Well past the old MAX_SIGNALS_PER_KIND=3000 ceiling: every consumer must
       still be matched (truth is preserved) and, since matching is now a keyed
       join rather than an O(providers×consumers) scan, it must not truncate. */
    const files: IndexedFileContent[] = [
      file("services/api/package.json", "{}"),
      file("services/api/routes.ts", `app.get("/data", handler);`),
      file("services/web/package.json", "{}"),
    ];
    for (let i = 0; i < 3001; i += 1) {
      files.push(file(`services/web/c${i}.ts`, `fetch("http://api/data");`));
    }
    const result = buildServiceRelationships(files, 100_000);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(3001);
    expect(result.truncated).toBe(false);
  });

  it("does not let a mock @patch decorator stand in as an API provider", () => {
    /* unittest.mock's `@patch("payments.core.charge")` matches the generic
       method-decorator route pattern; without the module-path guard it becomes
       a `PATCH payments.core.charge` provider that the gateway's call — which
       merely names the payments host — then binds to, wiring a live service
       edge onto a test double. */
    const result = buildServiceRelationships([
      file("services/payments/pyproject.toml", ""),
      file("services/payments/tests/test_charge.py", `
from unittest.mock import patch

@patch("payments.core.charge")
def test_charge(mock):
    pass
`),
      file("services/gateway/pyproject.toml", ""),
      file("services/gateway/client.py", `requests.get("http://payments/health")`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("does not read a bare path fragment in prose as a gRPC call", () => {
    /* The old `word/word` RPC pattern turned any "Orders/Create" text — here in
       a comment — into an operation that exact-matches a proto rpc, fabricating
       a cross-service API edge from documentation. */
    const result = buildServiceRelationships([
      file("services/identity/package.json", "{}"),
      file("services/identity/auth.proto", "service Orders { rpc Create (Req) returns (Res); }"),
      file("services/web/package.json", "{}"),
      file("services/web/notes.ts", `// see the diagram in docs Orders/Create for the flow`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("does not read a Dockerfile FROM instruction as a shared-data table access", () => {
    /* `FROM users:latest` is a base image, not `SELECT ... FROM users`. Without
       the SELECT-context gate it paired with a real `insert into users` in
       another service and manufactured a shared-database relationship. */
    const result = buildServiceRelationships([
      file("services/db-writer/pyproject.toml", ""),
      file("services/db-writer/repo.py", `db.execute("insert into users (id) values (1)")`),
      file("services/img/pyproject.toml", ""),
      file("services/img/Dockerfile", `FROM users:latest\nRUN echo build`),
    ]);
    expect(result.edges.some((edge) => edge.kind === "data" && edge.label === "users")).toBe(false);
  });

  it("does not read a `select` method, member or comment as the SELECT that validates a FROM", () => {
    /* Found by running the Map MCP on this repo: a `the` table linked map-core to
       the extension. `actions.select(null)`, a `select: (id) => void` member and
       "select and fly to the star" each sat within the lookback window of a
       comment saying "from the Notes timeline", and any one satisfied the gate. */
    const result = buildServiceRelationships([
      file("services/core/pyproject.toml", ""),
      file("services/core/corpus.ts", `/* never delete from the corpus */\nexport const x = 1;`),
      file("services/web/package.json", "{}"),
      file("services/web/App.tsx", `
const onPick = () => { actions.select(null); };
/* Host-requested navigation ("Show on map" from the Notes timeline): select
   and fly to the file's star. */
`),
      file("services/web/types.ts", `
interface Surface {
  select: (id: string | null) => void;
  /** The displayed order, reported up from the list so j/k walks what is on screen. */
  setOrder: (ids: string[]) => void;
}
`),
      file("services/web/protocol.ts", `
  /** Fly the camera to (and select) this file's star, from the Notes timeline tab. */
  | { type: "focus_node"; path: string };
`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "data")).toEqual([]);
  });

  it("never takes an English word after delete from / insert into as a table", () => {
    const result = buildServiceRelationships([
      file("services/a/pyproject.toml", ""),
      file("services/a/notes.py", `# we never delete from the cache; insert into this list only`),
      file("services/b/pyproject.toml", ""),
      file("services/b/q.py", `db.execute("select id from the")`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "data")).toEqual([]);
  });

  it("still reads multi-line and subquery SELECT ... FROM as data access", () => {
    const result = buildServiceRelationships([
      file("services/writer/pyproject.toml", ""),
      file("services/writer/repo.py", `db.execute("insert into orders (id) values (1)")`),
      file("services/reader/pyproject.toml", ""),
      file("services/reader/query.py", `db.execute("""
        select u.id, count(*) as n
          from users u
         where u.id in (select owner from orders)
      """)`),
    ]);
    expect(result.edges.some((edge) =>
      edge.kind === "data" && edge.label?.toLowerCase() === "orders"
      && edge.serviceFrom === "services/writer" && edge.serviceTo === "services/reader",
    )).toBe(true);
  });

  it("links a schema project that defines a table to every service that reads or writes it", () => {
    const result = buildServiceRelationships([
      file("db-schema/migrations/V1__orders.sql", "CREATE TABLE IF NOT EXISTS orders (\n  id BIGSERIAL PRIMARY KEY\n);\n"),
      file("services/orders/pyproject.toml", ""),
      file("services/orders/repo.py", `db.execute("INSERT INTO orders (id) VALUES (1)")`),
      file("services/reports/pyproject.toml", ""),
      file("services/reports/q.py", `db.execute("SELECT id FROM orders")`),
    ]);
    const schema = result.edges.filter((edge) => edge.kind === "data" && edge.detail?.includes("defines"));
    expect(schema.map((edge) => edge.serviceTo).sort()).toEqual(["services/orders", "services/reports"]);
    expect(schema.every((edge) => edge.sourcePath === "db-schema/migrations/V1__orders.sql")).toBe(true);
    /* The writer -> reader link is still there alongside the schema links. */
    expect(result.edges.some((edge) => edge.kind === "data" && edge.serviceFrom === "services/orders" && edge.serviceTo === "services/reports")).toBe(true);
  });

  it("does not link two projects whose same-named tables live in different databases", () => {
    /* The multi-project fixture's false links: a blog's own `users` subscriber table (SQLite)
       linked to the core users table and to every service that reads `users`. */
    const result = buildServiceRelationships([
      file("core-schema/flyway.conf", "flyway.url=jdbc:postgresql://db-core:5432/acme_core\n"),
      file("core-schema/migrations/V1__users.sql", "CREATE TABLE users (id SERIAL PRIMARY KEY);\n"),
      file("users/pyproject.toml", ""),
      file("users/db.py", `DSN = os.environ.get("DATABASE_URL", "postgresql://users@db-core/acme_core")`),
      file("users/repo.py", `db.execute("SELECT id FROM users")`),
      file("blog/package.json", "{}"),
      file("blog/db.ts", `import Database from "better-sqlite3";\nconst db = new Database("blog.db");\ndb.prepare("INSERT INTO users (email) VALUES (?)").run(e);\ndb.prepare("SELECT email FROM users").all();`),
      file("warehouse/pyproject.toml", ""),
      file("warehouse/load.py", `WH = "postgresql://etl@warehouse/acme_dw"\ndb.execute("INSERT INTO users (id) VALUES (1)")`),
    ]);
    const data = result.edges.filter((edge) => edge.kind === "data");
    expect(data.map((edge) => `${edge.serviceFrom}->${edge.serviceTo}`).sort()).toEqual(["core-schema->users"]);
    const schema = data[0]!;
    expect(schema.detail).toContain("in acme_core");
    expect(schema.confidence).toBeGreaterThan(0.7);
  });

  it("keeps a table link when one side's database is unknown and the other is networked", () => {
    const result = buildServiceRelationships([
      file("orders/pyproject.toml", ""),
      file("orders/repo.py", `DSN = "postgresql://orders@db/acme_core"\ndb.execute("INSERT INTO orders (id) VALUES (1)")`),
      file("reports/go.mod", "module reports"),
      file("reports/q.go", `db, _ := sql.Open("postgres", os.Getenv("DATABASE_URL"))\ndb.Query("SELECT id FROM orders")`),
    ]);
    expect(result.edges.some((edge) => edge.kind === "data" && edge.serviceFrom === "orders" && edge.serviceTo === "reports")).toBe(true);
  });

  it("links infrastructure that provisions a database to the project that defines its tables", () => {
    const result = buildServiceRelationships([
      file("infra-data/main.tf", `resource "aws_db_instance" "core" {\n  engine  = "postgres"\n  db_name = "acme_core"\n}\n`),
      file("core-schema/flyway.toml", `[environments.default]\nurl = "jdbc:postgresql://db-core:5432/acme_core"\n`),
      file("core-schema/migrations/V1__orders.sql", "CREATE TABLE orders (id BIGSERIAL PRIMARY KEY);\n"),
      file("orders/pyproject.toml", ""),
      file("orders/repo.py", `DSN = "postgresql://orders@db-core/acme_core"\ndb.execute("INSERT INTO orders (id) VALUES (1)")`),
    ]);
    const provision = result.edges.filter((edge) => edge.detail?.includes("provisions"));
    expect(provision.map((edge) => `${edge.serviceFrom}->${edge.serviceTo}:${edge.label}`)).toEqual(["infra-data->core-schema:acme_core"]);
  });

  it("links Terraform to the projects it reads state from and deploys, by exact project name", () => {
    const result = buildServiceRelationships([
      file("infra-data/main.tf", `resource "aws_db_instance" "core" {\n  db_name = "acme_core"\n}\n`),
      file("orders-api/pyproject.toml", ""),
      file("web/package.json", "{}"),
      file("infra-services/main.tf", [
        `data "terraform_remote_state" "data" {`,
        `  backend = "s3"`,
        `  config = {`,
        `    key = "infra-data/terraform.tfstate"`,
        `  }`,
        `}`,
        `resource "aws_ecs_service" "orders_api" {`,
        `  name            = "orders-api"`,
        `  task_definition = "orders-api:3"`,
        `}`,
        `resource "aws_ecs_service" "web" {`,
        `  name = "web"`,
        `}`,
      ].join("\n")),
    ]);
    const config = result.edges.filter((edge) => edge.kind === "config")
      .map((edge) => `${edge.serviceFrom}->${edge.serviceTo}:${edge.label}`).sort();
    /* `web` is too generic a name to identify a project. */
    expect(config).toEqual([
      "infra-services->infra-data:remote state infra-data",
      "infra-services->orders-api:deploys orders-api",
    ]);
  });

  it("resolves a Spring @Value base URL from application.yml for a RestTemplate call", () => {
    const result = buildServiceRelationships([
      file("billing/pom.xml", "<project/>"),
      file("billing/src/main/resources/application.yml", "server:\n  port: 8081\npayments:\n  url: http://payments:9090\n"),
      file("billing/src/main/java/PaymentsClient.java", [
        `public class PaymentsClient {`,
        `    @Value("\${payments.url}")`,
        `    private String paymentsUrl;`,
        `    private final RestTemplate http = new RestTemplate();`,
        `    boolean charge(Invoice i) { return http.postForObject(paymentsUrl + "/charge", i, Boolean.class); }`,
        `}`,
      ].join("\n")),
      file("payments/Cargo.toml", "[package]\nname = \"payments\"\n"),
      file("payments/src/main.rs", `let app = Router::new().route("/charge", post(charge));`),
    ]);
    expect(result.edges.some((edge) => edge.kind === "api" && edge.serviceFrom === "billing" && edge.serviceTo === "payments")).toBe(true);
  });

  it("reads ASP.NET Core minimal-API routes, including route groups", () => {
    const result = buildServiceRelationships([
      file("users/UsersApi.csproj", "<Project/>"),
      file("users/Program.cs", `var app = builder.Build();\napp.MapGet("/users", () => db.Users);\nvar admin = app.MapGroup("/admin");\nadmin.MapPost("/users/{id}/ban", (int id) => Ban(id));`),
      file("portal/package.json", "{}"),
      file("portal/client.ts", `fetch("http://users:5000/users");\nfetch("http://users:5000/admin/users/7/ban", { method: "POST" });`),
    ]);
    const api = result.edges.filter((edge) => edge.kind === "api" && edge.serviceTo === "users").map((edge) => edge.label).sort();
    expect(api).toEqual(["GET /users", "POST /admin/users/{id}/ban"]);
  });

  it("resolves a Swift base URL declared in another file of the same project", () => {
    const result = buildServiceRelationships([
      file("ios/Package.swift", "// swift-tools-version:5.9"),
      file("ios/Sources/App/Config.swift", `enum Config {\n    static let baseURL = URL(string: "http://bff:3000")!\n}`),
      file("ios/Sources/App/HomeClient.swift", `struct HomeClient {\n  func load() async throws -> Data {\n    let url = Config.baseURL.appendingPathComponent("mobile/home")\n    let (data, _) = try await URLSession.shared.data(from: url)\n    return data\n  }\n}`),
      file("bff/package.json", "{}"),
      file("bff/server.ts", `app.get("/mobile/home", handler);`),
    ]);
    expect(result.edges.some((edge) => edge.kind === "api" && edge.serviceFrom === "ios" && edge.serviceTo === "bff")).toBe(true);
  });

  it("resolves a config token by the project that sets it, not the first project seen", () => {
    /* Two projects each set API_URL to a different service. Before, the first value won for
       every project, so the second project's calls were bound to the wrong service. */
    const result = buildServiceRelationships([
      file("orders/package.json", "{}"),
      file("orders/routes.ts", `app.get("/orders", h);`),
      file("users/package.json", "{}"),
      file("users/routes.ts", `app.get("/users", h);`),
      file("admin/package.json", "{}"),
      file("admin/.env", "API_URL=http://orders:3000\n"),
      file("admin/client.ts", `fetch(process.env.API_URL + "/orders")`),
      file("shop/package.json", "{}"),
      file("shop/.env", "API_URL=http://users:3000\n"),
      file("shop/client.ts", `fetch(process.env.API_URL + "/users")`),
    ]);
    const api = result.edges.filter((edge) => edge.kind === "api")
      .map((edge) => `${edge.serviceFrom}->${edge.serviceTo}`).sort();
    expect(api).toEqual(["admin->orders", "shop->users"]);
  });

  it("pairs RabbitMQ queue publishers with the queue's consumer", () => {
    const result = buildServiceRelationships([
      file("a/package.json", "{}"),
      file("a/pub.ts", `channel.sendToQueue("thumbnails", Buffer.from(id));`),
      file("b/pyproject.toml", ""),
      file("b/pub.py", `channel.basic_publish(exchange="", routing_key="emails", body=msg)`),
      file("c/pyproject.toml", ""),
      file("c/worker.py", `channel.basic_consume(queue="thumbnails", on_message_callback=cb)\nchannel.basic_consume(queue="emails", on_message_callback=cb)`),
    ]);
    const events = result.edges.filter((edge) => edge.kind === "event")
      .map((edge) => `${edge.serviceFrom} -${edge.label}-> ${edge.serviceTo}`).sort();
    expect(events).toEqual(["a -thumbnails-> c", "b -emails-> c"]);
  });

  it("pairs Kafka producers and consumers across the common client shapes", () => {
    /* Shapes from the multi-project fixture, none of which paired before: confluent-kafka
       `produce(`, a multi-topic `subscribe([...])`, Spring `@KafkaListener(topics = …)`,
       kafka-go Writer/ReaderConfig structs, and KafkaTemplate `send(`. */
    const result = buildServiceRelationships([
      file("orders/pyproject.toml", ""),
      file("orders/events.py", `producer.produce("order.created", json.dumps(order).encode())`),
      file("billing/pom.xml", "<project/>"),
      file("billing/OrderEvents.java", `@KafkaListener(topics = "order.created", groupId = "billing")\npublic void on(String p) { kafka.send("invoice.paid", id); }`),
      file("notify/pyproject.toml", ""),
      file("notify/main.py", `consumer.subscribe(["order.created", "invoice.paid"])\nmail.send(email_for(payload["user"]), "Thanks")`),
      file("catalog/go.mod", "module catalog"),
      file("catalog/events.go", `var w = &kafka.Writer{Addr: kafka.TCP("kafka:9092"), Topic: "product.updated"}`),
      file("search/go.mod", "module search"),
      file("search/main.go", `r := kafka.NewReader(kafka.ReaderConfig{Brokers: []string{"kafka:9092"}, Topic: "product.updated", GroupID: "search"})`),
    ]);
    const events = result.edges.filter((edge) => edge.kind === "event")
      .map((edge) => `${edge.serviceFrom} -${edge.label}-> ${edge.serviceTo}`).sort();
    expect(events).toEqual([
      "billing -invoice.paid-> notify",
      "catalog -product.updated-> search",
      "orders -order.created-> billing",
      "orders -order.created-> notify",
    ]);
  });

  it("reads a subscribe call's options as options, not topics", () => {
    const result = buildServiceRelationships([
      file("a/pyproject.toml", ""),
      file("a/pub.py", `producer.send("kafka:9092", b"x")\nproducer.send("billing", b"x")`),
      file("b/pyproject.toml", ""),
      file("b/sub.py", `KafkaConsumer("orders", bootstrap_servers="kafka:9092", group_id="billing")`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "event")).toEqual([]);
  });

  it("still reads real SELECT ... FROM and UPDATE ... SET as data access", () => {
    /* The gate must not cost real recall: a genuine query and a genuine update
       still register as read/write on the same table across services. */
    const result = buildServiceRelationships([
      file("services/writer/pyproject.toml", ""),
      file("services/writer/repo.py", `db.execute("update accounts set balance = 0 where id = 1")`),
      file("services/reader/pyproject.toml", ""),
      file("services/reader/query.py", `db.execute("select id, balance from accounts")`),
    ]);
    expect(result.edges.some((edge) =>
      edge.kind === "data" && edge.label?.toLowerCase() === "accounts"
      && edge.serviceFrom === "services/writer" && edge.serviceTo === "services/reader",
    )).toBe(true);
  });

  it("does not connect a same-origin relative fetch to a foreign route without corroboration", () => {
    /* `fetch("/api/users/42")` in a frontend usually targets that app's own
       backend. Matching it to whichever service shares the route shape was the
       dominant false-positive engine in the validation corpus — route tokens
       are not evidence that a call crosses services. */
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/api/users/:id", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("/api/users/42");`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("keeps a topology-corroborated same-origin match, downranked and marked", () => {
    const files = [
      file("package.json", JSON.stringify({ private: true, workspaces: ["apps/*", "services/*"] })),
      file("apps/web/package.json", JSON.stringify({ name: "@acme/web", dependencies: { "@acme/orders": "workspace:*" } })),
      file("services/orders/package.json", JSON.stringify({ name: "@acme/orders" })),
      file("services/orders/src/routes.ts", `app.get("/status", handler);`),
      file("services/users/package.json", JSON.stringify({ name: "@acme/users" })),
      file("services/users/src/routes.ts", `app.get("/status", handler);`),
      file("apps/web/src/api.ts", `fetch("/status");`),
    ];
    const topology = buildProjectTopology(files);
    const result = buildServiceRelationships(files, 5000, topology);

    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    /* Only the declared dependency survives; the identically shaped route in
       services/users is filtered, and what remains reads as tentative. */
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ serviceFrom: "apps/web", serviceTo: "services/orders" });
    expect(apiEdges[0]?.confidence ?? 1).toBeLessThan(0.7);
    expect(apiEdges[0]?.detail).toContain("same-origin");
  });

  it("resolves a file-local base variable assigned from an env var", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/users/:id", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", "const BASE_URL = process.env.USERS_SERVICE_URL;\nfetch(`${BASE_URL}/users/42`);"),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/users", label: "GET /users/:id" });
    expect(apiEdge?.confidence).toBeCloseTo(0.95);
  });

  it("resolves env-configured hosts through .env + compose and vetoes identical routes elsewhere", () => {
    const result = buildServiceRelationships([
      file(".env", "USERS_URL=http://users:3000"),
      file("docker-compose.yml", "services:\n  users:\n    build: ./services/users\n"),
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/status", handler);`),
      file("services/decoy/package.json", "{}"),
      file("services/decoy/routes.ts", `app.get("/status", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", "fetch(`${USERS_URL}/status`);"),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    /* The client is configured (env -> URL -> compose service -> root) to reach
       services/users; the same route shape in services/decoy must not match. */
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/users" });
    expect(apiEdges[0]?.confidence ?? 0).toBeGreaterThanOrEqual(0.95);
  });

  it("routes same-origin calls through nginx proxy config to the upstream service", () => {
    const result = buildServiceRelationships([
      file("docker-compose.yml", "services:\n  orders:\n    build: ./services/orders\n"),
      file("services/web/package.json", "{}"),
      file("services/web/nginx.conf", `location /api/ { proxy_pass http://orders:8080; }`),
      file("services/web/src/app.ts", `fetch("/api/orders/7");`),
      file("services/orders/package.json", "{}"),
      file("services/orders/routes.ts", `app.get("/api/orders/:id", handler);`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/orders",
      label: "GET /api/orders/:id",
    });
    expect(apiEdge?.confidence ?? 0).toBeGreaterThanOrEqual(0.95);
  });

  it("routes relative fetches through a CRA package.json proxy", () => {
    const result = buildServiceRelationships([
      file("docker-compose.yml", "services:\n  api:\n    build: ./services/api\n"),
      file("services/cra/package.json", JSON.stringify({ name: "cra", proxy: "http://api:4000" })),
      file("services/cra/src/app.js", `fetch("/tickets");`),
      file("services/api/package.json", "{}"),
      file("services/api/routes.js", `app.get("/tickets", handler);`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/cra",
      serviceTo: "services/api",
    });
  });

  it("surfaces a config-verified client whose route has no declared provider", () => {
    /* Env/config-driven calls were previously invisible whenever route matching
       failed — a structural recall gap, not a tuning issue. */
    const result = buildServiceRelationships([
      file(".env", "BILLING_URL=http://billing:9000"),
      file("docker-compose.yml", "services:\n  billing:\n    build: ./services/billing\n"),
      file("services/billing/package.json", "{}"),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", "fetch(`${BILLING_URL}/internal/charge`, { method: \"POST\" });"),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/billing" });
    expect(apiEdge?.detail).toContain("configured client");
    expect(apiEdge?.confidence ?? 0).toBeCloseTo(0.72);
  });

  it("keeps bare env-token references as config edges, never API edges", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/users", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `const base = process.env.USERS_SERVICE_URL;`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
    expect(result.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "config", serviceFrom: "services/web", serviceTo: "services/users", label: "USERS_SERVICE_URL" }),
    ]));
  });

  it("does not bind a bare rpc call to colliding operation names across services", () => {
    /* Two protos declare `rpc Create`. `client.Create(...)` cannot be soundly
       attributed, so no edge — previously it exact-matched both. */
    const result = buildServiceRelationships([
      file("services/orders/package.json", "{}"),
      file("services/orders/orders.proto", "service Orders { rpc Create (Req) returns (Res); }"),
      file("services/billing/package.json", "{}"),
      file("services/billing/billing.proto", "service Billing { rpc Create (Req) returns (Res); }"),
      file("services/web/package.json", "{}"),
      file("services/web/app.ts", `client.Create(req);`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("still binds a receiver-named rpc call despite operation-name collisions", () => {
    const result = buildServiceRelationships([
      file("services/orders/package.json", "{}"),
      file("services/orders/orders.proto", "service Orders { rpc Create (Req) returns (Res); }"),
      file("services/billing/package.json", "{}"),
      file("services/billing/billing.proto", "service Billing { rpc Create (Req) returns (Res); }"),
      file("services/web/package.json", "{}"),
      file("services/web/app.ts", `ordersClient.Create(req);`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ serviceTo: "services/orders", label: "Orders.Create" });
  });

  it("resolves axios instances created with an env baseURL", () => {
    const result = buildServiceRelationships([
      file("services/catalog/package.json", "{}"),
      file("services/catalog/routes.ts", `app.get("/items", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/api.ts", `
const api = axios.create({ baseURL: process.env.CATALOG_API_URL });
export const loadItems = () => api.get("/items");
`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/catalog",
      label: "GET /items",
    });
  });

  it("resolves C# BaseAddress bound through Configuration and appsettings.json", () => {
    const result = buildServiceRelationships([
      file("services/orders-api/OrdersApi.csproj", "<Project></Project>"),
      file("services/orders-api/Controllers/OrdersController.cs", `
[ApiController]
public class OrdersController : ControllerBase {
  [HttpGet("orders/{id}")]
  public IActionResult GetOrder(int id) => Ok();
}
`),
      file("services/billing/Billing.csproj", "<Project></Project>"),
      file("services/billing/appsettings.json", JSON.stringify({ Services: { Orders: "http://orders-api/" } })),
      file("services/billing/Program.cs", `
services.AddHttpClient("orders", client => client.BaseAddress = new Uri(builder.Configuration["Services:Orders"]));
var client = httpClientFactory.CreateClient("orders");
await client.GetAsync("orders/42");
`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/billing",
      serviceTo: "services/orders-api",
    });
  });

  it("lowers event confidence as occurrence counts and topic fan-out grow", () => {
    const single = buildServiceRelationships([
      file("services/a/package.json", "{}"),
      file("services/a/pub.ts", `bus.publish("orders.created", p);`),
      file("services/b/package.json", "{}"),
      file("services/b/sub.ts", `bus.subscribe("orders.created", h);`),
    ]);
    const noisyFiles = [
      file("services/a/package.json", "{}"),
      file("services/b/package.json", "{}"),
    ];
    for (let i = 0; i < 8; i += 1) {
      noisyFiles.push(file(`services/a/pub${i}.ts`, `bus.publish("orders.created", p);`));
      noisyFiles.push(file(`services/b/sub${i}.ts`, `bus.subscribe("orders.created", h);`));
    }
    const noisy = buildServiceRelationships(noisyFiles);
    const singleEdge = single.edges.find((edge) => edge.kind === "event");
    const noisyEdge = noisy.edges.find((edge) => edge.kind === "event");
    /* One clean pair keeps the base confidence; a 64-pair token collision is
       collision evidence and must rank lower, not higher. */
    expect(singleEdge?.confidence).toBeCloseTo(0.65);
    expect(noisyEdge?.occurrenceCount).toBe(64);
    expect(noisyEdge?.confidence ?? 1).toBeLessThan(singleEdge?.confidence ?? 0);
  });

  it("applies the relationship edge cap without failing indexing", () => {
    const files: IndexedFileContent[] = [
      file("services/users/package.json", "{}"),
      file("services/users/src/routes.ts", `app.get("/users", handler);`),
    ];
    for (let i = 0; i < 4; i += 1) {
      files.push(file(`services/client${i}/package.json`, "{}"));
      files.push(file(`services/client${i}/src/api.ts`, `fetch("http://users/users");`));
    }

    const result = buildServiceRelationships(files, 2);
    expect(result.edges).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it("reads the verb from a fetch options object instead of assuming GET", () => {
    const result = buildServiceRelationships([
      file("services/orders/package.json", "{}"),
      file("services/orders/routes.ts", `app.post("/orders", createOrder);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://orders:3000/orders", { method: "POST", body });`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/orders",
      label: "POST /orders",
    });
  });

  it("does not bind a bare GET fetch to a POST-only route", () => {
    const result = buildServiceRelationships([
      file("services/orders/package.json", "{}"),
      file("services/orders/routes.ts", `app.post("/orders", createOrder);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://orders:3000/orders");`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("matches the axios config-object form by url and method", () => {
    const result = buildServiceRelationships([
      file("services/orders/package.json", "{}"),
      file("services/orders/routes.ts", `app.put("/orders/:id", updateOrder);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `axios({ method: "put", url: "http://orders:3000/orders/7" });`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/orders",
      label: "PUT /orders/:id",
    });
  });

  it("honors a Flask methods=[...] kwarg instead of assuming GET", () => {
    const result = buildServiceRelationships([
      file("services/payments/pyproject.toml", ""),
      file("services/payments/app.py", `
@app.route("/payments", methods=["POST"])
def create_payment():
    pass
`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://payments:5000/payments", { method: "POST" });`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]?.label).toBe("POST /payments");
  });

  it("matches Django urlpatterns with converter params to an httpx consumer", () => {
    const result = buildServiceRelationships([
      file("services/catalog/pyproject.toml", ""),
      file("services/catalog/urls.py", `
urlpatterns = [
    path("items/<int:item_id>/", views.item_detail),
]
`),
      file("services/web/pyproject.toml", ""),
      file("services/web/client.py", `httpx.get("http://catalog:8000/items/42/")`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/catalog",
    });
  });

  it("matches Laravel Route facade declarations to a Guzzle consumer", () => {
    const result = buildServiceRelationships([
      file("services/users/composer.json", "{}"),
      file("services/users/routes/web.php", `<?php Route::get('/users/{id}', [UserController::class, 'show']);`),
      file("services/gateway/composer.json", "{}"),
      file("services/gateway/src/Client.php", `<?php $response = $client->get('http://users/users/42');`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/gateway",
      serviceTo: "services/users",
      label: "GET /users/{id}",
    });
  });

  it("matches Symfony #[Route] attributes with a methods list", () => {
    const result = buildServiceRelationships([
      file("services/billing/composer.json", "{}"),
      file("services/billing/src/Controller/InvoiceController.php", `<?php
class InvoiceController {
    #[Route('/invoices/{id}', methods: ['DELETE'])]
    public function remove(int $id): Response {}
}
`),
      file("services/admin/composer.json", "{}"),
      file("services/admin/src/Api.php", `<?php $this->http->request('DELETE', 'http://billing/invoices/9');`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/admin",
      serviceTo: "services/billing",
      label: "DELETE /invoices/{id}",
    });
  });

  it("matches Rust actix/axum routes to a reqwest consumer", () => {
    const result = buildServiceRelationships([
      file("services/pricing/Cargo.toml", `[package]\nname = "pricing"`),
      file("services/pricing/src/main.rs", `
#[get("/prices/{sku}")]
async fn price(path: web::Path<String>) -> impl Responder { "" }
`),
      file("services/quotes/Cargo.toml", `[package]\nname = "quotes"`),
      file("services/quotes/src/api.rs", `
let body = reqwest::get("http://pricing:8000/prices/ABC").await?;
`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/quotes",
      serviceTo: "services/pricing",
      label: "GET /prices/{sku}",
    });
  });

  it("matches an axum .route declaration by its routing-fn verb", () => {
    const result = buildServiceRelationships([
      file("services/ledger/Cargo.toml", `[package]\nname = "ledger"`),
      file("services/ledger/src/main.rs", `let app = Router::new().route("/entries/:id", get(entry));`),
      file("services/report/Cargo.toml", `[package]\nname = "report"`),
      file("services/report/src/api.rs", `let entry = client.get("http://ledger:9000/entries/7").send().await?;`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/report",
      serviceTo: "services/ledger",
    });
  });

  it("narrows a gorilla/mux HandleFunc route by its .Methods chain", () => {
    const result = buildServiceRelationships([
      file("services/notify/go.mod", "module github.com/acme/notify"),
      file("services/notify/main.go", `r.HandleFunc("/notify/send", sendHandler).Methods("POST")`),
      file("services/worker/go.mod", "module github.com/acme/worker"),
      /* A GET request must NOT bind to the POST-narrowed registration. */
      file("services/worker/probe.go", `http.Get("http://notify/notify/send")`),
      file("services/worker/send.go", `http.NewRequest("POST", "http://notify/notify/send", body)`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ sourcePath: "services/worker/send.go" });
  });

  it("matches a JAX-RS @Path + verb annotation to a java.net.http consumer", () => {
    const result = buildServiceRelationships([
      file("services/fleet/pom.xml", "<project></project>"),
      file("services/fleet/src/main/java/FleetResource.java", `
@Path("/vehicles/{id}")
@GET
public Vehicle byId(@PathParam("id") String id) { return null; }
`),
      file("services/dispatch/pom.xml", "<project></project>"),
      file("services/dispatch/src/main/java/FleetClient.java", `
HttpRequest req = HttpRequest.newBuilder().uri(URI.create("http://fleet/vehicles/77")).GET().build();
`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/dispatch",
      serviceTo: "services/fleet",
    });
  });

  it("rejects a segment-substring overlap that is not a shape match", () => {
    /* The old matcher's `includes` rule connected provider "/users" to any
       consumer path merely containing the text "users" ("/a/users-extra"). A
       segment-shape match requires whole-segment agreement. */
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/users", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://users:3000/a/users-extra");`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("does not match a bare host-only fetch to every declared route", () => {
    /* "http://users:3000/" carries no path shape at all; the old startsWith("")
       rule let it path-match every provider in the workspace. */
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/users", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://users:3000/");`),
    ]);
    expect(result.edges.filter((edge) => edge.kind === "api")).toEqual([]);
  });

  it("treats consumer interpolation holes as wildcard segments", () => {
    const result = buildServiceRelationships([
      file("services/orders/package.json", "{}"),
      file("services/orders/routes.ts", `app.get("/orders/:id/items", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", "fetch(`http://orders:3000/orders/${orderId}/items`);"),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/orders",
      label: "GET /orders/:id/items",
    });
  });

  it("prefers the exact full-shape route over a looser suffix overlap", () => {
    /* Both providers path-match "/v2/status" as a suffix, but only one aligns
       over the full consumer path — shape quality must pick it rather than
       leaving a coin-flip ambiguity. */
    const result = buildServiceRelationships([
      file("services/health/package.json", "{}"),
      file("services/health/routes.ts", `app.get("/status", handler);`),
      file("services/gateway-v2/package.json", "{}"),
      file("services/gateway-v2/routes.ts", `app.get("/v2/status", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://internal/v2/status");`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ serviceTo: "services/gateway-v2" });
  });

  it("resolves localhost ports through docker-compose published-port mappings", () => {
    const result = buildServiceRelationships([
      file("docker-compose.yml", "services:\n  users:\n    build: ./services/users\n    ports:\n      - \"3001:3000\"\n"),
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/status", handler);`),
      file("services/decoy/package.json", "{}"),
      file("services/decoy/routes.ts", `app.get("/status", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://localhost:3001/status");`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    /* The published port identifies which service listens on localhost:3001 —
       the identical route in services/decoy must be vetoed. */
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/users" });
    expect(apiEdges[0]?.confidence ?? 0).toBeGreaterThanOrEqual(0.95);
  });

  it("composes NestJS @Controller prefixes onto method decorators", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/src/users.controller.ts", `
@Controller("users")
export class UsersController {
  @Get()
  findAll() {}

  @Get(":id")
  findOne(@Param("id") id: string) {}
}
`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://users:3000/users/42");`),
      file("services/web/list.ts", `fetch("http://users:3000/users");`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges.find((edge) => edge.sourcePath === "services/web/client.ts")?.label).toBe("GET users/:id");
    expect(apiEdges.find((edge) => edge.sourcePath === "services/web/list.ts")?.label).toBe("GET users");
  });

  it("composes Spring class-level @RequestMapping prefixes onto method mappings", () => {
    const result = buildServiceRelationships([
      file("services/accounts/pom.xml", "<project></project>"),
      file("services/accounts/src/main/java/AccountController.java", `
@RestController
@RequestMapping("/api/accounts")
public class AccountController {
  @GetMapping("/{id}")
  public Account get(@PathVariable String id) { return null; }
}
`),
      file("services/ledger/pom.xml", "<project></project>"),
      file("services/ledger/src/main/java/Client.java", `
restTemplate.getForObject("http://accounts/api/accounts/42", Account.class);
`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ serviceFrom: "services/ledger", serviceTo: "services/accounts" });
    expect(apiEdge?.label).toBe("GET /api/accounts/{id}");
  });

  it("composes FastAPI APIRouter and include_router prefixes", () => {
    const result = buildServiceRelationships([
      file("services/catalog/pyproject.toml", ""),
      file("services/catalog/app/items.py", `
items = APIRouter(prefix="/items")

@items.get("/{item_id}")
def read_item(item_id: int):
    pass

app.include_router(items, prefix="/api")
`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://catalog:8000/api/items/42");`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/catalog" });
    expect(apiEdge?.label).toBe("GET /api/items/{item_id}");
  });

  it("composes gin router-group prefixes, including nesting", () => {
    const result = buildServiceRelationships([
      file("services/pricing/go.mod", "module github.com/acme/pricing"),
      file("services/pricing/main.go", `
func main() {
	r := gin.Default()
	api := r.Group("/api")
	v1 := api.Group("/v1")
	v1.GET("/prices/:sku", handler)
}
`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://pricing:8080/api/v1/prices/ABC");`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/pricing" });
    expect(apiEdge?.label).toBe("GET /api/v1/prices/:sku");
  });

  it("composes Laravel Route::prefix group prefixes onto grouped routes", () => {
    const result = buildServiceRelationships([
      file("services/users/composer.json", "{}"),
      file("services/users/routes/api.php", `<?php
Route::prefix('api')->group(function () {
    Route::get('/users/{id}', [UserController::class, 'show']);
});
`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://users/api/users/9");`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/users" });
    expect(apiEdge?.label).toBe("GET /api/users/{id}");
  });

  it("re-roots routes from a mounted Express router file under its mount prefix", () => {
    const result = buildServiceRelationships([
      file("services/api/package.json", "{}"),
      file("services/api/src/index.ts", `
import usersRouter from "./routes/users";
app.use("/api/users", usersRouter);
`),
      file("services/api/src/routes/users.ts", `
const router = express.Router();
router.get("/:id", getUser);
export default router;
`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://api:4000/api/users/7");`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/api",
      targetPath: "services/api/src/routes/users.ts",
    });
    expect(apiEdge?.label).toBe("GET /api/users/:id");
  });

  it("composes an OpenAPI basePath onto declared paths", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/openapi.yaml", `
swagger: "2.0"
basePath: /v1
paths:
  /users/{id}:
    get:
      operationId: getUser
`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch("http://users:3000/v1/users/42");`),
    ]);
    const apiEdge = result.edges.find((edge) => edge.kind === "api");
    expect(apiEdge).toMatchObject({ serviceFrom: "services/web", serviceTo: "services/users" });
    expect(apiEdge?.label).toBe("GET /v1/users/{id}");
  });

  it("binds a stub variable to its proto service through the constructor", () => {
    /* Both protos declare `rpc Create`. The bare variable name "c" says
       nothing — but `pb.NewOrdersClient(conn)` does, so the collision is
       resolvable where an unbound `client.Create(...)` (see the earlier test)
       must stay unmatched. */
    const result = buildServiceRelationships([
      file("services/orders/go.mod", "module acme/orders"),
      file("services/orders/orders.proto", "service Orders { rpc Create (Req) returns (Res); }"),
      file("services/billing/go.mod", "module acme/billing"),
      file("services/billing/billing.proto", "service Billing { rpc Create (Req) returns (Res); }"),
      file("services/web/go.mod", "module acme/web"),
      file("services/web/main.go", `
c := pb.NewOrdersClient(conn)
c.Create(ctx, req)
`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ serviceTo: "services/orders", label: "Orders.Create" });
  });

  it("ignores route and client signals in test files", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/src/routes.ts", `app.get("/users/:id", handler);`),
      /* Supertest-style registrations and calls in tests must contribute
         nothing: no fake providers, no fake consumers. */
      file("services/users/src/routes.spec.ts", `app.post("/test-only", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/__tests__/api.test.ts", `fetch("http://users:3000/users/1");`),
      file("services/web/src/client.ts", `fetch("http://users:3000/users/42");`),
    ]);
    const apiEdges = result.edges.filter((edge) => edge.kind === "api");
    expect(apiEdges).toHaveLength(1);
    expect(apiEdges[0]).toMatchObject({ sourcePath: "services/web/src/client.ts" });
    expect(result.edges.some((edge) => edge.label?.includes("test-only"))).toBe(false);
  });

  it("resolves fetch(new URL(path, base)) through an env base", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/routes.ts", `app.get("/users/:id", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/client.ts", `fetch(new URL("/users/42", process.env.USERS_SERVICE_URL));`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/users",
      label: "GET /users/:id",
    });
  });

  it("applies axios.defaults.baseURL to bare-path axios calls", () => {
    const result = buildServiceRelationships([
      file("services/catalog/package.json", "{}"),
      file("services/catalog/routes.ts", `app.get("/items", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/api.ts", `
axios.defaults.baseURL = process.env.CATALOG_API_URL;
export const loadItems = () => axios.get("/items");
`),
    ]);
    expect(result.edges.find((edge) => edge.kind === "api")).toMatchObject({
      serviceFrom: "services/web",
      serviceTo: "services/catalog",
      label: "GET /items",
    });
  });

  it("never sources or targets a service edge on a markdown file", () => {
    const result = buildServiceRelationships([
      file("services/users/package.json", "{}"),
      file("services/users/src/routes.ts", `app.get("/users/:id", handler);`),
      file("services/web/package.json", "{}"),
      file("services/web/src/client.ts", `fetch("http://users:3000/users/" + id);`),
      /* Prose that reads exactly like the code patterns the collectors look
         for: an example curl command, a route table, and env-var mentions. */
      file("services/users/README.md", `
## API

\`\`\`
curl http://users:3000/users/42
GET /users/:id
POST /users/{id}
\`\`\`

Configured via \`API_BASE_URL\` and \`DATABASE_URL\`.
`),
      file("docs/architecture.md", `See services/web/src/client.ts calling GET /users/:id on services/users.`),
    ]);

    const mdTouched = result.edges.filter((edge) =>
      edge.sourcePath?.endsWith(".md") || edge.targetPath?.endsWith(".md"));
    expect(mdTouched).toEqual([]);
    /* The real code-to-code relationship must still be detected — this isn't
       just suppressing everything, only the doc-sourced signals. */
    expect(result.edges.some((edge) => edge.kind === "api" && edge.sourcePath === "services/web/src/client.ts")).toBe(true);
  });
});
