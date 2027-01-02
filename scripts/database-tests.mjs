/* Runs tests/database against real Postgres servers in Docker, two versions at a time, and takes the
   servers down again. Five at once took Docker's whole virtual machine down with them. Usage: node scripts/database-tests.mjs [versions, such as 15,18] [filter] */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import esbuild from "esbuild";
import { copySqlParser, databaseProcessBuildOptions } from "./database-process-build.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args, { maxBuffer: 20e6 })).stdout.trim();
const versions = (/^\d/.test(process.argv[2] ?? "") ? process.argv[2] : "18").split(",");
const filters = process.argv.slice(/^\d/.test(process.argv[2] ?? "") ? 3 : 2);

const work = mkdtempSync(join(tmpdir(), "blacksite-dbtest-"));
const id = `blacksite-dbtest-${process.pid}`;
const containers = [];
// Only ever used by these servers, which listen on this computer and last a minute.
const password = randomUUID();

async function certificates() {
  const openssl = process.platform === "win32" ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl";
  const ssl = (...args) => run(openssl, args, { cwd: work, env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  await ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=Blacksite test authority");
  await ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=localhost");
  writeFileSync(join(work, "san.txt"), "subjectAltName=DNS:localhost\n");
  await ssl("x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-out", "server.crt", "-extfile", "san.txt");
}

async function server(version) {
  const name = `${id}-${version}`;
  containers.push(name);
  const start = "cp /tls/server.* /tmp/ && chown postgres /tmp/server.* && chmod 600 /tmp/server.key && exec docker-entrypoint.sh postgres "
    + "-c ssl=on -c ssl_cert_file=/tmp/server.crt -c ssl_key_file=/tmp/server.key -c fsync=off -c full_page_writes=off -c log_statement=all -c max_connections=200";
  await docker("create", "--name", name, "--network", id, "-p", "127.0.0.1::5432", "-e", `POSTGRES_PASSWORD=${password}`, "--entrypoint", "sh", `postgres:${version}-alpine`, "-c", start);
  await docker("cp", work, `${name}:/tls`);
  await docker("start", name);
  return { version, name, port: await port(name, 5432) };
}

const port = async (name, inside) => Number((await docker("port", name, String(inside))).split("\n")[0].split(":").pop());

async function pooler(behind) {
  const name = `${behind.name}-pool`;
  containers.push(name);
  writeFileSync(join(work, "pgbouncer.ini"), `[databases]\n* = host=${behind.name} port=5432\n[pgbouncer]\nlisten_addr=0.0.0.0\nlisten_port=6432\nauth_type=scram-sha-256\nauth_file=/etc/pgbouncer/userlist.txt\nauth_user=postgres\npool_mode=transaction\ndefault_pool_size=4\nignore_startup_parameters=extra_float_digits\n`);
  writeFileSync(join(work, "userlist.txt"), `"postgres" "${password}"\n`);
  await docker("create", "--name", name, "--network", id, "-p", "127.0.0.1::6432", "--entrypoint", "pgbouncer", "edoburu/pgbouncer:latest", "/etc/pgbouncer/pgbouncer.ini");
  for (const file of ["pgbouncer.ini", "userlist.txt"]) await docker("cp", join(work, file), `${name}:/etc/pgbouncer/${file}`);
  await docker("start", name);
  return port(name, 6432);
}

async function ready(name) {
  const until = Date.now() + 60_000;
  // Over the network: during its first start the server answers only on its socket, then restarts.
  while (Date.now() < until) {
    try { await docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"); return; }
    catch { await new Promise((done) => setTimeout(done, 300)); }
  }
  throw new Error(`${name} did not start:\n${await docker("logs", name).catch(() => "")}`);
}

function suite({ version, name, port: serverPort }, poolPort) {
  return new Promise((done) => {
    let output = "";
    const child = spawn(process.execPath, [join(root, "scripts/run-vitest.mjs"), "vitest.database.config.ts", ...filters], {
      cwd: root,
      env: {
        ...process.env,
        BLACKSITE_TEST_PG: JSON.stringify({
          version, container: name, port: serverPort, poolPort, password, process: join(work, "database-process.js"), ca: readFileSync(join(work, "ca.crt"), "utf8"),
        }),
      },
    });
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("exit", (code) => { console.log(`\n── Postgres ${version} ──\n${output}`); done(code === 0); });
  });
}

let passed = false;
try {
  await Promise.all([
    esbuild.build(databaseProcessBuildOptions(work)), docker("network", "create", id), certificates(),
  ]);
  copySqlParser(work);
  // The last version is also tried through a pooler.
  const waiting = versions.map((version, at) => ({ version, pooled: at === versions.length - 1 }));
  const results = [];
  const takeTurns = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const entry = await server(next.version);
      const poolPort = next.pooled ? await pooler(entry) : undefined;
      await ready(entry.name);
      results.push(await suite(entry, poolPort));
      await docker("rm", "-f", "-v", entry.name);
    }
  };
  await Promise.all([takeTurns(), takeTurns()]);
  passed = results.length === versions.length && results.every(Boolean);
} catch (error) {
  console.error(error);
} finally {
  if (containers.length) await docker("rm", "-f", "-v", ...containers).catch(() => undefined);
  await docker("network", "rm", id).catch(() => undefined);
  rmSync(work, { recursive: true, force: true });
}
process.exit(passed ? 0 : 1);
