#!/usr/bin/env node
/* A 25-project workspace for measuring the Codebase Map at multi-project scale.

   Usage: node scripts/map-fixture/generate.mjs <outDir> [--filler N] [--no-git]

   Writes <outDir>/workspace/<project>/... (25 independent folders, each its own git repo unless
   --no-git) and <outDir>/truth.json, the ground truth: which project pairs really depend on each
   other (and how), and which pairs only look related (name collisions, prose, shared table
   names in different databases). Nothing here is aimed at one detector; the code is written the
   way these projects are normally written, so recall and false links are both measurable.

   --filler N adds N plain modules per project (imports only within the project) so a run can be
   timed at a realistic size. The fixture has no dependency on the extension. */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const outDir = resolve(args.find((a) => !a.startsWith("--")) ?? "map-fixture-out");
const fillerAt = args.indexOf("--filler");
const FILLER = fillerAt >= 0 ? Number(args[fillerAt + 1]) || 0 : 0;
const USE_GIT = !args.includes("--no-git");

/* Content is written with String.raw, so fixture code must not contain a backtick or `${`. */
const trim = (s) => s.replace(/^\n/, "").replace(/\s+$/, "") + "\n";

/** @type {Record<string, { lang: string; kind: string; files: Record<string, string> }>} */
const projects = {};
const P = (name, lang, kind, files) => { projects[name] = { lang, kind, files }; };

/* ───────────── frontends ───────────── */

P("web-storefront", "typescript", "frontend", {
  "package.json": JSON.stringify({
    name: "web-storefront", version: "1.4.0", private: true,
    dependencies: { react: "^18.3.1", "@acme/shared-types": "file:../shared-types" },
  }, null, 2),
  "Dockerfile": "FROM node:20 AS build\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\n\nFROM nginx:alpine\nCOPY --from=build /app/dist /usr/share/nginx/html\n",
  "NOTES.md": trim(String.raw`
# Storefront notes

- Checkout posts to the orders service directly; there is no BFF on the web path.
- The catalog base URL differs per environment, hence the env var with a local default.
- Do not call the payments gateway from the browser. Card capture goes through billing.
`),
  "src/api/client.ts": trim(String.raw`
import type { Order, NewOrder } from "@acme/shared-types";

const ORDERS = process.env.ORDERS_API_URL ?? "http://orders-api:8000";
const CATALOG = process.env.CATALOG_API_URL ?? "http://catalog-api:8080";

export async function createOrder(body: NewOrder): Promise<Order> {
  const res = await fetch(ORDERS + "/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error("order failed: " + res.status);
  return res.json();
}

export async function listProducts() {
  const res = await fetch(CATALOG + "/products");
  return res.json();
}

export async function ping() {
  return fetch("/health");
}
`),
  "src/App.tsx": trim(String.raw`
import { useEffect, useState } from "react";
import type { Order } from "@acme/shared-types";
import { createOrder, listProducts } from "./api/client";
import { formatPrice } from "./utils";

export function App() {
  const [products, setProducts] = useState<{ id: string; name: string; price: number }[]>([]);
  const [last, setLast] = useState<Order | null>(null);
  useEffect(() => { listProducts().then(setProducts); }, []);
  return (
    <ul>
      {products.map((p) => (
        <li key={p.id} onClick={() => createOrder({ productId: p.id, qty: 1 }).then(setLast)}>
          {p.name} {formatPrice(p.price)}
        </li>
      ))}
      {last && <li>placed {last.id}</li>}
    </ul>
  );
}
`),
  "src/utils.ts": trim(String.raw`
export function formatPrice(cents: number): string {
  return "$" + (cents / 100).toFixed(2);
}
`),
});

P("admin-portal", "typescript", "frontend", {
  "package.json": JSON.stringify({
    name: "admin-portal", version: "0.9.2", private: true,
    dependencies: { react: "^18.3.1", "@acme/shared-types": "file:../shared-types" },
  }, null, 2),
  "src/services/users.ts": trim(String.raw`
import type { User } from "@acme/shared-types";

const base = process.env.USERS_API_URL ?? "http://users-api:5000";

export const getUser = (id: string): Promise<User> => fetch(base + "/users/" + id).then((r) => r.json());
export const listUsers = (): Promise<User[]> => fetch(base + "/users").then((r) => r.json());
`),
  "src/services/orders.ts": trim(String.raw`
import type { Order } from "@acme/shared-types";

const base = process.env.ORDERS_API_URL ?? "http://orders-api:8000";

export const listOrders = (): Promise<Order[]> => fetch(base + "/orders").then((r) => r.json());
export const cancelOrder = (id: string) => fetch(base + "/orders/" + id, { method: "DELETE" });
`),
  "src/services/invoices.ts": trim(String.raw`
import type { Invoice } from "@acme/shared-types";

const base = process.env.BILLING_URL ?? "http://billing-service:8081";

export const listInvoices = (): Promise<Invoice[]> => fetch(base + "/invoices").then((r) => r.json());
`),
  "src/pages/Dashboard.tsx": trim(String.raw`
import { listOrders } from "../services/orders";
import { listInvoices } from "../services/invoices";
import { listUsers } from "../services/users";

export async function loadDashboard() {
  const [orders, invoices, users] = await Promise.all([listOrders(), listInvoices(), listUsers()]);
  return { orders: orders.length, invoices: invoices.length, users: users.length };
}
`),
});

P("mobile-bff", "typescript", "api", {
  "package.json": JSON.stringify({
    name: "mobile-bff", version: "2.1.0",
    dependencies: { express: "^4.19.2", axios: "^1.7.2", "@acme/shared-types": "file:../shared-types" },
  }, null, 2),
  "src/server.ts": trim(String.raw`
import express from "express";
import axios from "axios";
import type { Order } from "@acme/shared-types";

const app = express();
const catalog = process.env.CATALOG_API_URL ?? "http://catalog-api:8080";
const orders = process.env.ORDERS_API_URL ?? "http://orders-api:8000";
const recommender = process.env.RECOMMENDER_URL ?? "http://ml-recommender:8001";

app.get("/mobile/home", async (req, res) => {
  const [products, recs] = await Promise.all([
    axios.get(catalog + "/products"),
    axios.get(recommender + "/recommend", { params: { user: req.query.user } }),
  ]);
  res.json({ products: products.data, recommended: recs.data });
});

app.get("/mobile/orders", async (_req, res) => {
  const r = await axios.get<Order[]>(orders + "/orders");
  res.json(r.data);
});

app.get("/health", (_req, res) => res.send("ok"));
app.listen(3000);
`),
});

P("ios-app", "swift", "frontend", {
  "Package.swift": trim(String.raw`
// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "AcmeShop",
    platforms: [.iOS(.v16)],
    targets: [.target(name: "AcmeShop")]
)
`),
  "Sources/AcmeShop/Config.swift": trim(String.raw`
import Foundation

enum Config {
    static let baseURL = URL(string: "http://mobile-bff:3000")!
}
`),
  "Sources/AcmeShop/HomeClient.swift": trim(String.raw`
import Foundation

struct HomeClient {
    func load() async throws -> Data {
        let url = Config.baseURL.appendingPathComponent("mobile/home")
        let (data, _) = try await URLSession.shared.data(from: url)
        return data
    }
    func orders() async throws -> Data {
        let url = Config.baseURL.appendingPathComponent("mobile/orders")
        let (data, _) = try await URLSession.shared.data(from: url)
        return data
    }
}
`),
});

P("legacy-php-portal", "php", "frontend", {
  "composer.json": JSON.stringify({ name: "acme/legacy-portal", require: { php: ">=8.1" } }, null, 2),
  "public/index.php": trim(String.raw`
<?php
require_once __DIR__ . '/../src/accounts.php';
require_once __DIR__ . '/../src/db.php';

$route = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($route === '/orders') {
    // the portal's own printable order sheet, built from the local cache table
    echo render_order_sheet(local_pdo());
} elseif ($route === '/account') {
    echo render_account((int) $_GET['id']);
}
`),
  "src/accounts.php": trim(String.raw`
<?php
function fetch_user(int $id): array {
    $base = getenv('USERS_API_URL') ?: 'http://users-api:5000';
    $json = file_get_contents($base . '/users/' . $id);
    return json_decode($json, true);
}

function render_account(int $id): string {
    $user = fetch_user($id);
    return '<h1>' . htmlspecialchars($user['name']) . '</h1>';
}
`),
  "src/db.php": trim(String.raw`
<?php
function local_pdo(): PDO {
    return new PDO(getenv('LEGACY_DB_DSN') ?: 'sqlite:/var/lib/portal/cache.db');
}

function render_order_sheet(PDO $pdo): string {
    $rows = $pdo->query("SELECT ref, total FROM order_sheet_cache")->fetchAll();
    return json_encode($rows);
}

function core_pdo(): PDO {
    return new PDO(getenv('CORE_DATABASE_URL') ?: 'pgsql:host=db-core;dbname=acme_core');
}

function users_directory(): array {
    return core_pdo()->query("SELECT id, email FROM users")->fetchAll();
}
`),
});

/* ───────────── api services ───────────── */

P("orders-api", "python", "api", {
  "pyproject.toml": trim(String.raw`
[project]
name = "orders-api"
version = "3.2.0"
dependencies = ["fastapi", "uvicorn", "psycopg", "confluent-kafka", "grpcio"]
`),
  "Dockerfile": "FROM python:3.12-slim\nWORKDIR /srv\nCOPY . .\nRUN pip install .\nCMD [\"uvicorn\", \"orders.app:app\", \"--host\", \"0.0.0.0\", \"--port\", \"8000\"]\n",
  "docs/adr/0003-publish-order-created.md": trim(String.raw`
# ADR 3: publish order.created from the orders service

Status: accepted

Billing and notifications both react to a new order. Publishing one event keeps orders from
knowing who listens. The event is emitted after the row is committed, never before.
`),
  "orders/app.py": trim(String.raw`
from fastapi import FastAPI, HTTPException

from orders import repo, events

app = FastAPI()


@app.post("/orders")
def create_order(body: dict):
    order = repo.insert_order(body["productId"], body.get("qty", 1))
    events.order_created(order)
    return order


@app.get("/orders")
def list_orders():
    return repo.list_orders()


@app.get("/orders/{order_id}")
def get_order(order_id: str):
    order = repo.get_order(order_id)
    if order is None:
        raise HTTPException(status_code=404)
    return order


@app.delete("/orders/{order_id}")
def cancel_order(order_id: str):
    repo.cancel(order_id)


@app.get("/health")
def health():
    return {"ok": True}
`),
  "orders/repo.py": trim(String.raw`
import os
import psycopg

DSN = os.environ.get("DATABASE_URL", "postgresql://orders@db-core/acme_core")


def _conn():
    return psycopg.connect(DSN)


def insert_order(product_id, qty):
    with _conn() as c:
        row = c.execute(
            "INSERT INTO orders (product_id, qty, status) VALUES (%s, %s, 'new') RETURNING id, status",
            (product_id, qty),
        ).fetchone()
        return {"id": row[0], "status": row[1]}


def list_orders():
    with _conn() as c:
        return c.execute("SELECT id, product_id, status FROM orders ORDER BY id DESC").fetchall()


def get_order(order_id):
    with _conn() as c:
        return c.execute("SELECT id, product_id, qty, status FROM orders WHERE id = %s", (order_id,)).fetchone()


def cancel(order_id):
    with _conn() as c:
        c.execute("UPDATE orders SET status = 'cancelled' WHERE id = %s", (order_id,))
`),
  "orders/events.py": trim(String.raw`
import json
import os
from confluent_kafka import Producer

producer = Producer({"bootstrap.servers": os.environ.get("KAFKA_BROKERS", "kafka:9092")})


def order_created(order):
    producer.produce("order.created", json.dumps(order).encode())
    producer.flush()
`),
  "orders/grpc_server.py": trim(String.raw`
import grpc
from concurrent import futures

import orders_pb2
import orders_pb2_grpc
from orders import repo


class OrdersService(orders_pb2_grpc.OrdersServicer):
    def GetOrder(self, request, context):
        row = repo.get_order(request.id)
        return orders_pb2.Order(id=row[0], product_id=row[1], status=row[3])


def serve():
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
    orders_pb2_grpc.add_OrdersServicer_to_server(OrdersService(), server)
    server.add_insecure_port("[::]:9000")
    server.start()
    server.wait_for_termination()
`),
  "scripts/gen_proto.sh": "#!/bin/sh\npython -m grpc_tools.protoc -I ../proto-contracts --python_out=. --grpc_python_out=. ../proto-contracts/orders.proto\n",
});

P("catalog-api", "go", "api", {
  "go.mod": "module github.com/acme/catalog-api\n\ngo 1.22\n\nrequire github.com/lib/pq v1.10.9\n",
  "main.go": trim(String.raw`
package main

import (
	"encoding/json"
	"log"
	"net/http"
)

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/products", listProducts)
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
	log.Fatal(http.ListenAndServe(":8080", mux))
}

func listProducts(w http.ResponseWriter, r *http.Request) {
	items, err := loadProducts()
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	json.NewEncoder(w).Encode(items)
}
`),
  "store.go": trim(String.raw`
package main

import (
	"database/sql"
	"os"

	_ "github.com/lib/pq"
)

type Product struct {
	ID    string
	Name  string
	Price int
}

func open() (*sql.DB, error) {
	return sql.Open("postgres", os.Getenv("DATABASE_URL"))
}

func loadProducts() ([]Product, error) {
	db, err := open()
	if err != nil {
		return nil, err
	}
	rows, err := db.Query("SELECT id, name, price FROM products ORDER BY name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Product
	for rows.Next() {
		var p Product
		rows.Scan(&p.ID, &p.Name, &p.Price)
		out = append(out, p)
	}
	return out, nil
}

func saveProduct(p Product) error {
	db, err := open()
	if err != nil {
		return err
	}
	_, err = db.Exec("INSERT INTO products (id, name, price) VALUES ($1, $2, $3)", p.ID, p.Name, p.Price)
	if err == nil {
		publishUpdated(p)
	}
	return err
}
`),
  "events.go": trim(String.raw`
package main

import "github.com/segmentio/kafka-go"

var writer = &kafka.Writer{Addr: kafka.TCP("kafka:9092"), Topic: "product.updated"}

func publishUpdated(p Product) {
	writer.WriteMessages(nil, kafka.Message{Key: []byte(p.ID), Value: []byte(p.Name)})
}
`),
});

P("users-api", "csharp", "api", {
  "UsersApi.csproj": "<Project Sdk=\"Microsoft.NET.Sdk.Web\">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n",
  "Program.cs": trim(String.raw`
using Microsoft.EntityFrameworkCore;
using UsersApi.Data;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddDbContext<UsersContext>(o => o.UseNpgsql(builder.Configuration["DATABASE_URL"]));
var app = builder.Build();

app.MapGet("/users", async (UsersContext db) => await db.Users.ToListAsync());
app.MapGet("/users/{id}", async (int id, UsersContext db) => await db.Users.FindAsync(id));
app.MapGet("/health", () => "ok");
app.Run();
`),
  "Data/UsersContext.cs": trim(String.raw`
using Microsoft.EntityFrameworkCore;

namespace UsersApi.Data;

public class UsersContext : DbContext
{
    public UsersContext(DbContextOptions<UsersContext> options) : base(options) { }
    public DbSet<User> Users => Set<User>();
}
`),
  "Data/User.cs": trim(String.raw`
using System.ComponentModel.DataAnnotations.Schema;

namespace UsersApi.Data;

[Table("users")]
public class User
{
    public int Id { get; set; }
    public string Name { get; set; } = "";
    public string Email { get; set; } = "";
}
`),
});

P("billing-service", "java", "api", {
  "pom.xml": trim(String.raw`
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.acme</groupId>
  <artifactId>billing-service</artifactId>
  <version>1.7.0</version>
</project>
`),
  "src/main/resources/application.yml": "server:\n  port: 8081\npayments:\n  url: http://payments-gateway:9090\norders:\n  grpc: orders-api:9000\n",
  "docs/adr/0001-invoice-after-order.md": trim(String.raw`
# ADR 1: invoices are created from the order.created event

An invoice is created by billing when it sees the event, not by the orders service. If billing
is down the event waits in the topic; orders never blocks on billing.
`),
  "src/main/java/com/acme/billing/InvoiceController.java": trim(String.raw`
package com.acme.billing;

import java.util.List;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class InvoiceController {
    private final InvoiceRepository repo;

    public InvoiceController(InvoiceRepository repo) { this.repo = repo; }

    @GetMapping("/invoices")
    public List<Invoice> invoices() { return repo.findAll(); }
}
`),
  "src/main/java/com/acme/billing/OrderEvents.java": trim(String.raw`
package com.acme.billing;

import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.kafka.core.KafkaTemplate;

public class OrderEvents {
    private final InvoiceRepository repo;
    private final PaymentsClient payments;
    private final KafkaTemplate<String, String> kafka;

    public OrderEvents(InvoiceRepository repo, PaymentsClient payments, KafkaTemplate<String, String> kafka) {
        this.repo = repo; this.payments = payments; this.kafka = kafka;
    }

    @KafkaListener(topics = "order.created")
    public void onOrderCreated(String payload) {
        Invoice invoice = repo.create(payload);
        if (payments.charge(invoice)) {
            kafka.send("invoice.paid", invoice.id());
        }
    }
}
`),
  "src/main/java/com/acme/billing/PaymentsClient.java": trim(String.raw`
package com.acme.billing;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.client.RestTemplate;

public class PaymentsClient {
    @Value("__DOLLAR__{payments.url}")
    private String paymentsUrl;
    private final RestTemplate http = new RestTemplate();

    public boolean charge(Invoice invoice) {
        Boolean ok = http.postForObject(paymentsUrl + "/charge", invoice, Boolean.class);
        return Boolean.TRUE.equals(ok);
    }
}
`),
  "src/main/java/com/acme/billing/InvoiceRepository.java": trim(String.raw`
package com.acme.billing;

import java.util.List;
import org.springframework.jdbc.core.JdbcTemplate;

public class InvoiceRepository {
    private final JdbcTemplate jdbc;

    public InvoiceRepository(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    public Invoice create(String orderJson) {
        jdbc.update("INSERT INTO invoices (order_ref, status) VALUES (?, 'open')", orderJson);
        return new Invoice(orderJson);
    }

    public List<Invoice> findAll() {
        return jdbc.query("SELECT id, order_ref, status FROM invoices", (rs, i) -> new Invoice(rs.getString("order_ref")));
    }
}
`),
  "src/main/java/com/acme/billing/OrdersGrpcClient.java": trim(String.raw`
package com.acme.billing;

import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;

public class OrdersGrpcClient {
    private final OrdersGrpc.OrdersBlockingStub stub;

    public OrdersGrpcClient(String target) {
        ManagedChannel channel = ManagedChannelBuilder.forTarget(target).usePlaintext().build();
        this.stub = OrdersGrpc.newBlockingStub(channel);
    }

    public OrderMessage lookup(String id) {
        return stub.getOrder(OrderRequest.newBuilder().setId(id).build());
    }
}
`),
  "build/generate-proto.sh": "#!/bin/sh\nprotoc -I ../proto-contracts --java_out=src/main/java --grpc-java_out=src/main/java ../proto-contracts/orders.proto\n",
});

P("payments-gateway", "rust", "api", {
  "Cargo.toml": "[package]\nname = \"payments-gateway\"\nversion = \"0.6.0\"\nedition = \"2021\"\n\n[dependencies]\naxum = \"0.7\"\ntokio = { version = \"1\", features = [\"full\"] }\nserde = { version = \"1\", features = [\"derive\"] }\n",
  "src/main.rs": trim(String.raw`
use axum::{routing::{get, post}, Router};

mod charge;

#[tokio::main]
async fn main() {
    let app = Router::new()
        .route("/charge", post(charge::charge))
        .route("/refund", post(charge::refund))
        .route("/health", get(|| async { "ok" }));
    let listener = tokio::net::TcpListener::bind("0.0.0.0:9090").await.unwrap();
    axum::serve(listener, app).await.unwrap();
}
`),
  "src/charge.rs": trim(String.raw`
use axum::Json;
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Charge {
    pub order_ref: String,
}

pub async fn charge(Json(body): Json<Charge>) -> Json<bool> {
    Json(!body.order_ref.is_empty())
}

pub async fn refund(Json(_body): Json<Charge>) -> Json<bool> {
    Json(true)
}
`),
});

P("ml-recommender", "python", "api", {
  "pyproject.toml": "[project]\nname = \"ml-recommender\"\nversion = \"0.4.1\"\ndependencies = [\"fastapi\", \"psycopg\", \"scikit-learn\"]\n",
  "recommender/api.py": trim(String.raw`
from fastapi import FastAPI

from recommender import model

app = FastAPI()


@app.get("/recommend")
def recommend(user: str):
    return model.top_products(user, limit=10)
`),
  "recommender/model.py": trim(String.raw`
import os
import psycopg

DSN = os.environ.get("DATABASE_URL", "postgresql://ml@db-core/acme_core")


def _history(user):
    with psycopg.connect(DSN) as c:
        return c.execute("SELECT product_id, qty FROM orders WHERE user_ref = %s", (user,)).fetchall()


def _catalog():
    with psycopg.connect(DSN) as c:
        return c.execute("SELECT id, name FROM products").fetchall()


def top_products(user, limit):
    seen = {row[0] for row in _history(user)}
    return [p for p in _catalog() if p[0] not in seen][:limit]
`),
});

/* ───────────── workers and pipelines ───────────── */

P("notifications-worker", "python", "worker", {
  "pyproject.toml": "[project]\nname = \"notifications-worker\"\nversion = \"1.1.0\"\ndependencies = [\"confluent-kafka\", \"requests\"]\n",
  "worker/main.py": trim(String.raw`
import json
import os
import requests
from confluent_kafka import Consumer

from worker import mail

USERS = os.environ.get("USERS_API_URL", "http://users-api:5000")

consumer = Consumer({"bootstrap.servers": "kafka:9092", "group.id": "notifications"})
consumer.subscribe(["order.created", "invoice.paid"])


def email_for(user_id):
    return requests.get(f"{USERS}/users/{user_id}").json()["email"]


def run():
    while True:
        msg = consumer.poll(1.0)
        if msg is None or msg.error():
            continue
        payload = json.loads(msg.value())
        if msg.topic() == "order.created":
            mail.send(email_for(payload["user"]), "Thanks for your order")
        else:
            mail.send(email_for(payload["user"]), "Your invoice is paid")
`),
  "worker/mail.py": trim(String.raw`
import os
import requests

PROVIDER = "https://api.sendgrid.com/v3/mail/send"


def send(to, subject):
    requests.post(PROVIDER, headers={"Authorization": "Bearer " + os.environ["MAIL_KEY"]},
                  json={"to": to, "subject": subject})
`),
});

P("search-indexer", "go", "worker", {
  "go.mod": "module github.com/acme/search-indexer\n\ngo 1.22\n",
  "main.go": trim(String.raw`
package main

import (
	"database/sql"
	"log"
	"os"

	"github.com/segmentio/kafka-go"
)

func main() {
	reader := kafka.NewReader(kafka.ReaderConfig{Brokers: []string{"kafka:9092"}, Topic: "product.updated", GroupID: "search"})
	db, err := sql.Open("postgres", os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal(err)
	}
	for {
		if _, err := reader.ReadMessage(nil); err != nil {
			log.Fatal(err)
		}
		reindex(db)
	}
}

func reindex(db *sql.DB) {
	rows, _ := db.Query("SELECT id, name FROM products")
	defer rows.Close()
	for rows.Next() {
		var id, name string
		rows.Scan(&id, &name)
		pushToSearch(id, name)
	}
}

func pushToSearch(id, name string) {}
`),
});

P("analytics-pipeline", "python", "worker", {
  "pyproject.toml": "[project]\nname = \"analytics-pipeline\"\nversion = \"0.8.0\"\ndependencies = [\"psycopg\", \"pandas\"]\n",
  "pipeline/extract.py": trim(String.raw`
import os
import pandas as pd
import psycopg

CORE = os.environ.get("CORE_DATABASE_URL", "postgresql://analytics@db-core/acme_core")


def orders_frame():
    with psycopg.connect(CORE) as c:
        return pd.read_sql("SELECT id, product_id, qty, created_at FROM orders", c)


def invoices_frame():
    with psycopg.connect(CORE) as c:
        return pd.read_sql("SELECT id, order_ref, status FROM invoices", c)
`),
  "pipeline/load.py": trim(String.raw`
import os
import psycopg

WAREHOUSE = os.environ.get("WAREHOUSE_URL", "postgresql://analytics@warehouse/acme_dw")


def load_sales(rows):
    with psycopg.connect(WAREHOUSE) as c:
        for r in rows:
            c.execute("INSERT INTO fact_sales (order_id, product_id, qty) VALUES (%s, %s, %s)", r)
`),
});

/* ───────────── schemas ───────────── */

P("db-schema-core", "sql", "schema", {
  "flyway.conf": "flyway.url=jdbc:postgresql://db-core:5432/acme_core\nflyway.user=migrator\nflyway.locations=filesystem:migrations\n",
  "migrations/V1__orders.sql": "CREATE TABLE orders (\n  id BIGSERIAL PRIMARY KEY,\n  product_id TEXT NOT NULL,\n  user_ref TEXT,\n  qty INT NOT NULL DEFAULT 1,\n  status TEXT NOT NULL,\n  created_at TIMESTAMPTZ NOT NULL DEFAULT now()\n);\n",
  "migrations/V2__products.sql": "CREATE TABLE products (\n  id TEXT PRIMARY KEY,\n  name TEXT NOT NULL,\n  price INT NOT NULL\n);\n",
  "migrations/V3__users.sql": "CREATE TABLE users (\n  id SERIAL PRIMARY KEY,\n  name TEXT NOT NULL,\n  email TEXT NOT NULL UNIQUE\n);\n",
  "migrations/V4__invoices.sql": "CREATE TABLE invoices (\n  id BIGSERIAL PRIMARY KEY,\n  order_ref TEXT NOT NULL,\n  status TEXT NOT NULL\n);\n\nCREATE INDEX invoices_order_ref ON invoices (order_ref);\n",
  "README.md": trim(String.raw`
# db-schema-core

Flyway migrations for the shared core database. Services own their queries; this repo owns the
tables. A migration that drops or renames a column needs a heads-up to every service that reads it.
`),
});

P("db-schema-analytics", "sql", "schema", {
  "flyway.toml": "[environments.default]\nurl = \"jdbc:postgresql://warehouse:5432/acme_dw\"\nuser = \"migrator\"\n\n[flyway]\nlocations = [\"filesystem:migrations\"]\n",
  "migrations/V1__fact_sales.sql": "CREATE TABLE fact_sales (\n  order_id BIGINT NOT NULL,\n  product_id TEXT NOT NULL,\n  qty INT NOT NULL\n);\n",
  "migrations/V2__dim_product.sql": "CREATE TABLE dim_product (\n  product_id TEXT PRIMARY KEY,\n  name TEXT NOT NULL\n);\n",
});

P("proto-contracts", "protobuf", "contracts", {
  "orders.proto": trim(String.raw`
syntax = "proto3";

package acme.orders;

service Orders {
  rpc GetOrder (OrderRequest) returns (OrderMessage);
}

message OrderRequest {
  string id = 1;
}

message OrderMessage {
  string id = 1;
  string product_id = 2;
  string status = 3;
}
`),
  "billing.proto": trim(String.raw`
syntax = "proto3";

package acme.billing;

service Billing {
  rpc GetInvoice (InvoiceRequest) returns (InvoiceMessage);
}

message InvoiceRequest { string id = 1; }
message InvoiceMessage { string id = 1; string status = 2; }
`),
});

P("shared-types", "typescript", "library", {
  "package.json": JSON.stringify({ name: "@acme/shared-types", version: "1.0.0", types: "src/index.d.ts" }, null, 2),
  "src/index.d.ts": trim(String.raw`
export interface NewOrder { productId: string; qty: number }
export interface Order { id: string; productId: string; status: string }
export interface Invoice { id: string; orderRef: string; status: string }
export interface User { id: number; name: string; email: string }
`),
});

/* ───────────── infrastructure and deploy ───────────── */

P("infra-network", "terraform", "infra", {
  "main.tf": trim(String.raw`
resource "aws_vpc" "main" {
  cidr_block = "10.20.0.0/16"
}

resource "aws_subnet" "private" {
  count      = 2
  vpc_id     = aws_vpc.main.id
  cidr_block = cidrsubnet(aws_vpc.main.cidr_block, 8, count.index)
}
`),
  "outputs.tf": "output \"vpc_id\" {\n  value = aws_vpc.main.id\n}\n\noutput \"private_subnets\" {\n  value = aws_subnet.private[*].id\n}\n",
});

P("infra-data", "terraform", "infra", {
  "main.tf": trim(String.raw`
resource "aws_db_instance" "core" {
  identifier        = "acme-core"
  engine            = "postgres"
  instance_class    = "db.t4g.medium"
  db_name           = "acme_core"
  allocated_storage = 100
}

resource "aws_db_instance" "warehouse" {
  identifier        = "acme-dw"
  engine            = "postgres"
  instance_class    = "db.t4g.large"
  db_name           = "acme_dw"
  allocated_storage = 500
}
`),
  "outputs.tf": "output \"core_endpoint\" {\n  value = aws_db_instance.core.endpoint\n}\n\noutput \"warehouse_endpoint\" {\n  value = aws_db_instance.warehouse.endpoint\n}\n",
});

P("infra-services", "terraform", "infra", {
  "main.tf": trim(String.raw`
module "network" {
  source = "../infra-network"
}

data "terraform_remote_state" "data" {
  backend = "s3"
  config = {
    bucket = "acme-tfstate"
    key    = "infra-data/terraform.tfstate"
  }
}

resource "aws_ecs_service" "orders_api" {
  name            = "orders-api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = "orders-api:3"
}

resource "aws_ecs_service" "catalog_api" {
  name            = "catalog-api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = "catalog-api:7"
}

resource "aws_ecs_service" "billing_service" {
  name            = "billing-service"
  cluster         = aws_ecs_cluster.main.id
  task_definition = "billing-service:2"
}

resource "aws_ecs_cluster" "main" {
  name = "acme"
}
`),
  "topics.tf": trim(String.raw`
resource "kafka_topic" "order_created" {
  name               = "order.created"
  partitions         = 6
  replication_factor = 3
}

resource "kafka_topic" "invoice_paid" {
  name               = "invoice.paid"
  partitions         = 3
  replication_factor = 3
}

resource "kafka_topic" "product_updated" {
  name               = "product.updated"
  partitions         = 3
  replication_factor = 3
}
`),
  "docs/adr/0002-one-cluster.md": trim(String.raw`
# ADR 2: one ECS cluster for all services

Separate clusters per team were tried and tripled the idle cost. One cluster, per-service task
roles. Revisit if a service needs a dedicated instance type.
`),
});

P("deploy-config", "yaml", "deploy", {
  "docker-compose.yml": trim(String.raw`
services:
  orders-api:
    build: ../orders-api
    ports: ["8000:8000"]
    environment:
      DATABASE_URL: postgresql://orders@db-core/acme_core
  catalog-api:
    build: ../catalog-api
    ports: ["8080:8080"]
  users-api:
    build: ../users-api
    ports: ["5000:80"]
  billing-service:
    build: ../billing-service
    ports: ["8081:8081"]
    depends_on: [payments-gateway]
  payments-gateway:
    build: ../payments-gateway
    ports: ["9090:9090"]
  web-storefront:
    build: ../web-storefront
    ports: ["3001:80"]
`),
  "k8s/orders-api.yaml": trim(String.raw`
apiVersion: apps/v1
kind: Deployment
metadata:
  name: orders-api
spec:
  replicas: 3
  selector:
    matchLabels: { app: orders-api }
  template:
    metadata:
      labels: { app: orders-api }
    spec:
      containers:
        - name: orders-api
          image: registry.acme.example/orders-api:3.2.0
          readinessProbe:
            httpGet: { path: /health, port: 8000 }
`),
  "k8s/catalog-api.yaml": trim(String.raw`
apiVersion: apps/v1
kind: Deployment
metadata:
  name: catalog-api
spec:
  replicas: 2
  selector:
    matchLabels: { app: catalog-api }
  template:
    metadata:
      labels: { app: catalog-api }
    spec:
      containers:
        - name: catalog-api
          image: registry.acme.example/catalog-api:2.0.4
          readinessProbe:
            httpGet: { path: /health, port: 8080 }
`),
});

P("ops-cli", "shell", "tooling", {
  "Makefile": "restart-orders:\n\t./scripts/restart.sh orders-api\n\nbackup:\n\t./scripts/backup-core.sh\n",
  "scripts/restart.sh": "#!/bin/sh\nset -e\nkubectl rollout restart deployment/$1\nkubectl rollout status deployment/$1\n",
  "scripts/backup-core.sh": "#!/bin/sh\nset -e\npg_dump \"$CORE_DATABASE_URL\" --table=orders --table=invoices > backup.sql\n",
});

/* ───────────── docs and an unrelated project ───────────── */

P("docs-handbook", "markdown", "docs", {
  "architecture.md": trim(String.raw`
# Architecture

The web storefront and the admin portal talk to the orders, catalog, users and billing services.
The mobile apps go through mobile-bff, which also calls ml-recommender.

~~~
curl http://orders-api:8000/orders
curl http://catalog-api:8080/products
~~~

Orders are stored with:

~~~
INSERT INTO orders (product_id, qty, status) VALUES ('p1', 1, 'new');
SELECT id, status FROM orders;
~~~

When an order is created, orders-api publishes order.created. billing-service creates the invoice
and notifications-worker sends the email. See [the orders service](../orders-api/orders/app.py)
and [the billing controller](../billing-service/src/main/java/com/acme/billing/InvoiceController.java).
`),
  "runbook.md": trim(String.raw`
# Runbook

To restart orders: run the restart script in ops-cli. The payments gateway listens on 9090.
Never delete from the orders table by hand; cancel through the API instead.
`),
  "adr/0004-no-shared-library.md": trim(String.raw`
# ADR 4: shared types, not shared code

Services share type definitions only. Behavior lives in the service that owns it.
`),
});

P("unrelated-blog", "typescript", "frontend", {
  "package.json": JSON.stringify({ name: "unrelated-blog", version: "0.2.0", dependencies: { astro: "^4.9.0", "better-sqlite3": "^11.0.0" } }, null, 2),
  "src/lib/db.ts": trim(String.raw`
import Database from "better-sqlite3";

const db = new Database("blog.db");

export function recentPosts() {
  return db.prepare("SELECT slug, title FROM posts ORDER BY published DESC LIMIT 10").all();
}

export function subscribe(email: string) {
  db.prepare("INSERT INTO users (email) VALUES (?)").run(email);
}

export function subscribers() {
  return db.prepare("SELECT email FROM users").all();
}
`),
  "src/pages/api/products.ts": trim(String.raw`
export async function GET() {
  const items = [{ slug: "mug", title: "Blog mug" }, { slug: "tee", title: "Blog tee" }];
  return new Response(JSON.stringify(items));
}
`),
  "src/pages/shop.astro": trim(String.raw`
---
const res = await fetch("/api/products");
const products = await res.json();
---
<ul>{products.map((p) => <li>{p.title}</li>)}</ul>
`),
  "src/utils.ts": trim(String.raw`
export function formatPrice(cents: number): string {
  return (cents / 100).toFixed(2) + " USD";
}
`),
  "src/lib/cache.ts": trim(String.raw`
/* Entries expire on read. We never delete from the cache on a timer; select the entry to read it
   and refresh from the source when it is stale. */
const store = new Map<string, { value: unknown; at: number }>();

export function get(key: string) {
  const hit = store.get(key);
  return hit && Date.now() - hit.at < 60_000 ? hit.value : undefined;
}

export function set(key: string, value: unknown) {
  store.set(key, { value, at: Date.now() });
}
`),
  "src/content/posts/our-stack.md": trim(String.raw`
# Our stack

A friend runs orders-api and users-api at work. We heard they publish order.created, which is a
nice name for an event. This blog has nothing to do with it; it only has posts and subscribers.
`),
});

/* ───────────── ground truth ───────────── */

const link = (id, from, to, kind, how, extra = {}) => ({ id, from, to, kind, how, detectable: true, ...extra });
const trap = (id, a, b, why) => ({ id, a, b, why });

const truth = {
  projects: Object.fromEntries(Object.entries(projects).map(([n, p]) => [n, { lang: p.lang, kind: p.kind }])),
  links: [
    link("a01", "web-storefront", "orders-api", "api", "POST /orders"),
    link("a02", "web-storefront", "catalog-api", "api", "GET /products"),
    link("a03", "admin-portal", "users-api", "api", "GET /users"),
    link("a04", "admin-portal", "orders-api", "api", "GET /orders"),
    link("a05", "admin-portal", "billing-service", "api", "GET /invoices"),
    link("a06", "mobile-bff", "catalog-api", "api", "GET /products"),
    link("a07", "mobile-bff", "orders-api", "api", "GET /orders"),
    link("a08", "mobile-bff", "ml-recommender", "api", "GET /recommend"),
    link("a09", "ios-app", "mobile-bff", "api", "baseURL http://mobile-bff:3000 /mobile/home"),
    link("a10", "billing-service", "payments-gateway", "api", "POST /charge via payments.url"),
    link("a11", "notifications-worker", "users-api", "api", "GET /users/{id}"),
    link("a12", "legacy-php-portal", "users-api", "api", "GET /users/{id}"),
    link("g01", "billing-service", "orders-api", "grpc", "Orders.GetOrder over proto-contracts"),
    link("e01", "orders-api", "billing-service", "event", "order.created"),
    link("e02", "orders-api", "notifications-worker", "event", "order.created"),
    link("e03", "billing-service", "notifications-worker", "event", "invoice.paid"),
    link("e04", "catalog-api", "search-indexer", "event", "product.updated"),
    link("d01", "orders-api", "analytics-pipeline", "data", "orders table: write / read"),
    link("d02", "orders-api", "ml-recommender", "data", "orders table: write / read"),
    link("d03", "billing-service", "analytics-pipeline", "data", "invoices table: write / read"),
    link("d04", "catalog-api", "search-indexer", "data", "products table: write / read"),
    link("d05", "catalog-api", "ml-recommender", "data", "products table: write / read"),
    link("d06", "users-api", "legacy-php-portal", "data", "users table: EF entity / SELECT"),
    link("d07", "analytics-pipeline", "db-schema-analytics", "schema", "fact_sales: INSERT / CREATE TABLE"),
    link("s01", "db-schema-core", "orders-api", "schema", "orders table definition"),
    link("s02", "db-schema-core", "catalog-api", "schema", "products table definition"),
    link("s03", "db-schema-core", "users-api", "schema", "users table definition"),
    link("s04", "db-schema-core", "billing-service", "schema", "invoices table definition"),
    link("s05", "db-schema-core", "analytics-pipeline", "schema", "reads orders, invoices from the core database"),
    link("s06", "db-schema-core", "ml-recommender", "schema", "reads orders, products from the core database"),
    link("s07", "db-schema-core", "search-indexer", "schema", "reads products from the core database"),
    link("s08", "db-schema-core", "legacy-php-portal", "schema", "reads users from the core database"),
    link("p01", "web-storefront", "shared-types", "package", "file: dependency"),
    link("p02", "admin-portal", "shared-types", "package", "file: dependency"),
    link("p03", "mobile-bff", "shared-types", "package", "file: dependency"),
    link("p04", "orders-api", "proto-contracts", "contract", "gen_proto.sh reads orders.proto"),
    link("p05", "billing-service", "proto-contracts", "contract", "generate-proto.sh reads orders.proto"),
    link("t01", "infra-services", "infra-network", "infra", "module source ../infra-network"),
    link("t02", "infra-services", "infra-data", "infra", "terraform_remote_state infra-data"),
    link("t03", "infra-services", "orders-api", "deploy", "aws_ecs_service orders-api"),
    link("t04", "infra-services", "catalog-api", "deploy", "aws_ecs_service catalog-api"),
    link("t05", "infra-services", "billing-service", "deploy", "aws_ecs_service billing-service"),
    link("t06", "infra-data", "db-schema-core", "infra", "db_name acme_core"),
    link("t07", "infra-data", "db-schema-analytics", "infra", "db_name acme_dw"),
    link("c01", "deploy-config", "orders-api", "deploy", "compose build ../orders-api"),
    link("c02", "deploy-config", "catalog-api", "deploy", "compose build ../catalog-api"),
    link("c03", "deploy-config", "users-api", "deploy", "compose build ../users-api"),
    link("c04", "deploy-config", "billing-service", "deploy", "compose build ../billing-service"),
    link("c05", "deploy-config", "payments-gateway", "deploy", "compose build ../payments-gateway"),
    link("c06", "deploy-config", "web-storefront", "deploy", "compose build ../web-storefront"),
    link("o01", "ops-cli", "orders-api", "deploy", "kubectl rollout restart deployment/orders-api", { detectable: false }),
    link("o02", "ops-cli", "db-schema-core", "data", "pg_dump orders, invoices", { detectable: false }),
    link("n01", "docs-handbook", "orders-api", "docs", "markdown link to orders/app.py", { detectable: false }),
    link("n02", "docs-handbook", "billing-service", "docs", "markdown link to InvoiceController.java", { detectable: false }),
  ],
  /* Pairs that look related but are not. Any service, data, import or event edge between them is a false link. */
  traps: [
    trap("x01", "unrelated-blog", "users-api", "both have a table named users, in different databases"),
    trap("x02", "unrelated-blog", "db-schema-core", "blog's users table is its own sqlite file"),
    trap("x03", "unrelated-blog", "catalog-api", "blog serves its own /api/products, same-origin"),
    trap("x04", "unrelated-blog", "web-storefront", "same utils.ts basename and a same-origin products route"),
    trap("x05", "unrelated-blog", "orders-api", "post mentions orders-api and order.created in prose"),
    trap("x06", "legacy-php-portal", "orders-api", "the portal's own /orders page is not a call to orders-api"),
    trap("x07", "web-storefront", "payments-gateway", "notes say the browser must not call payments"),
    trap("x08", "search-indexer", "ml-recommender", "both only read products; two readers are not linked"),
    trap("x09", "catalog-api", "payments-gateway", "unrelated services; both expose /health"),
    trap("x10", "web-storefront", "users-api", "storefront never fetches users"),
    trap("x11", "ios-app", "orders-api", "iOS goes through mobile-bff, never directly"),
    trap("x12", "analytics-pipeline", "users-api", "analytics reads orders and invoices, not users"),
    trap("x13", "docs-handbook", "catalog-api", "prose and fenced examples only"),
    trap("x14", "docs-handbook", "unrelated-blog", "prose only"),
    trap("x15", "unrelated-blog", "docs-handbook", "prose only"),
  ],
  /* Seeded Map notes; ids are <project>/<path>, valid for a parent-folder run and a 25-root run. */
  notes: [
    { scope: "node", from: "orders-api/orders/events.py", category: "gotcha", title: "Emit after commit",
      note: "order.created must be produced after the INSERT commits. billing creates an invoice from it and looks the order up by id; an early event makes that lookup 404." },
    { scope: "node", from: "billing-service/src/main/java/com/acme/billing/PaymentsClient.java", category: "risk", title: "No retry on charge",
      note: "A timeout from the payments gateway returns false, so the invoice stays open and invoice.paid is never sent. Nothing retries it." },
    { scope: "edge", from: "orders-api/orders/events.py", to: "billing-service/src/main/java/com/acme/billing/OrderEvents.java", relationKind: "event", category: "architecture",
      title: "order.created contract", note: "Topic order.created, JSON body with id, productId and user. Both sides are deployed independently; add fields, never rename them." },
    { scope: "node", from: "db-schema-core/migrations/V1__orders.sql", category: "architecture", title: "Who reads orders",
      note: "orders-api writes it; analytics-pipeline and ml-recommender read it directly. Any column change needs both teams." },
    { scope: "node", from: "catalog-api/events.go", category: "todo", title: "Check the error from WriteMessages",
      note: "The product.updated publish ignores its error, so search-indexer can silently miss an update." },
    { scope: "node", from: "unrelated-blog/src/lib/db.ts", category: "question", title: "Separate database",
      note: "The users table here is the blog's subscriber list in its own sqlite file; it is not the core users table." },
    { scope: "node", from: "infra-services/topics.tf", category: "architecture", title: "Topics are declared here",
      note: "Every Kafka topic used by the services is declared in this file. Adding a topic to code without adding it here fails in production." },
  ],
};

/* ───────────── plain filler modules ───────────── */

const EXT = { typescript: "ts", python: "py", go: "go", csharp: "cs", java: "java", rust: "rs", php: "php", swift: "swift" };

function filler(name, lang, n) {
  const files = {};
  const ext = EXT[lang];
  if (!ext) return files;
  for (let i = 0; i < n; i++) {
    const id = String(i).padStart(3, "0");
    const prev = String(Math.max(0, i - 1)).padStart(3, "0");
    const ident = "step" + id;
    switch (lang) {
      case "typescript":
        files["src/gen/mod" + id + ".ts"] = (i ? 'import { step' + prev + ' } from "./mod' + prev + '";\n' : "") +
          "export function " + ident + "(x: number): number {\n  return " + (i ? "step" + prev + "(x) + " : "") + (i + 1) + ";\n}\n";
        break;
      case "python":
        files["gen/mod" + id + ".py"] = (i ? "from gen.mod" + prev + " import step" + prev + "\n\n\n" : "") +
          "def " + ident + "(x):\n    return " + (i ? "step" + prev + "(x) + " : "") + (i + 1) + "\n";
        break;
      case "go":
        files["gen_mod" + id + ".go"] = "package main\n\nfunc " + ident + "(x int) int {\n\treturn x + " + (i + 1) + "\n}\n";
        break;
      case "csharp":
        files["Gen/Mod" + id + ".cs"] = "namespace " + name.replace(/[^A-Za-z]/g, "") + ".Gen;\n\npublic static class Mod" + id + "\n{\n    public static int Step(int x) => x + " + (i + 1) + ";\n}\n";
        break;
      case "java":
        files["src/main/java/gen/Mod" + id + ".java"] = "package gen;\n\npublic class Mod" + id + " {\n    public static int step(int x) { return x + " + (i + 1) + "; }\n}\n";
        break;
      case "rust":
        files["src/gen/mod" + id + ".rs"] = "pub fn " + ident + "(x: i64) -> i64 {\n    x + " + (i + 1) + "\n}\n";
        break;
      case "php":
        files["src/gen/mod" + id + ".php"] = "<?php\n" + (i ? "require_once __DIR__ . '/mod" + prev + ".php';\n" : "") + "function " + ident + "($x) { return $x + " + (i + 1) + "; }\n";
        break;
      case "swift":
        files["Sources/AcmeShop/Gen" + id + ".swift"] = "func " + ident + "(_ x: Int) -> Int { x + " + (i + 1) + " }\n";
        break;
    }
  }
  return files;
}

/* ───────────── write ───────────── */

const workspace = join(outDir, "workspace");
if (existsSync(workspace)) rmSync(workspace, { recursive: true, force: true });
mkdirSync(workspace, { recursive: true });

const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.autocrlf=false", ...a], { cwd, stdio: "ignore" });

let fileCount = 0;
for (const [name, project] of Object.entries(projects)) {
  const files = { ...project.files, ...filler(name, project.lang, FILLER) };
  const root = join(workspace, name);
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel);
    mkdirSync(dirname(target), { recursive: true });
    const text = content.replaceAll("__DOLLAR__", "$");
    writeFileSync(target, text.endsWith("\n") ? text : text + "\n");
    fileCount += 1;
  }
  if (USE_GIT) {
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "initial import");
    /* Two later commits that touch the same couple of files, so each repo has some churn. */
    const names = Object.keys(project.files);
    const touch = (names.some((f) => !f.endsWith(".md")) ? names.filter((f) => !f.endsWith(".md")) : names).slice(0, 2);
    for (const round of [1, 2]) {
      for (const rel of touch) writeFileSync(join(root, rel), project.files[rel].replaceAll("__DOLLAR__", "$").replace(/\s*$/, "\n") + "\n".repeat(round));
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "revision " + round);
    }
  }
}

/* Map notes, in the store a parent-folder run reads (<workspace>/.blacksite-map/notes.json). A run
   that lists the 25 folders as roots keeps notes under its first folder instead, so copy this file
   there. Note ids are project-qualified paths, valid in both shapes. */
const stamp = "2026-11-13T00:00:00.000Z";
const annotations = truth.notes.map((n, i) => ({
  id: "fixture_note_" + String(i + 1).padStart(2, "0"),
  scope: n.scope, from: n.from, ...(n.to ? { to: n.to } : {}),
  kind: "ai", author: "agent", title: n.title, category: n.category,
  ...(n.relationKind ? { relationKind: n.relationKind } : {}),
  note: n.note, createdAt: stamp, updatedAt: stamp, sessionId: "fixture",
}));
mkdirSync(join(workspace, ".blacksite-map"), { recursive: true });
writeFileSync(join(workspace, ".blacksite-map", "notes.json"), JSON.stringify({ schemaVersion: 3, updatedAt: stamp, annotations }, null, 2) + "\n");

writeFileSync(join(outDir, "truth.json"), JSON.stringify(truth, null, 2) + "\n");
console.log("projects:", Object.keys(projects).length, " files:", fileCount, " filler per project:", FILLER, " git:", USE_GIT);
console.log("workspace:", workspace);
console.log("truth:", join(outDir, "truth.json"), " (", truth.links.length, "links,", truth.traps.length, "traps,", truth.notes.length, "notes )");
