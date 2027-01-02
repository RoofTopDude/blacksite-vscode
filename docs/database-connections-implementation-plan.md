# External Data and the Data page: implementation plan

Status: **phases 0, 1 and 2 built, first released in 2.6.0. Phase 3 (approved writes) not started.** · Prepared 2027-01-01
against 2.5.0 (`d2f4bf9`).
Clickable mockup with sample data: [external-data-mockup.html](external-data-mockup.html).
What was built differs from the plan in these ways:

- An agent login that can write or owns tables is refused everywhere, also on a local server. The plan only
  warned there.
- There is no switch yet to keep rows in saved chats for a Development connection. They are always left out.
- The chat's card gets its rows from the extension's memory, so they are in none of the chat's events.
- A page of a large result, read back with `tool_output_page` or `tool_output_search`, is treated like the
  result itself.
- The owner agreed to all five recommendations at the end.

## Goal

1. **External Data**, a new tab in Library beside Data. A user pastes a connection string and is browsing
   their Postgres database within a minute, in a layout they already know from other database apps.
2. **The agent, by invitation.** The user then chooses which tables and columns the agent can read. It
   never holds a password and changes nothing the user did not approve.
3. **The Data page, finished.** It says what Blacksite keeps, in plain words, and everything on it works.

## Where things stand

| Today | Consequence |
| --- | --- |
| The Data Workbench and `db_*` tools work only on Blacksite's own SQLite file. | No live database without an MCP server. |
| An MCP server works, but the user must write the role, pick a server and configure it. | The safe setup is the one people will skip. |
| MCP approvals cover a tool, not a statement. | "Always allow" on `execute_sql` approves every future query. |
| `query-guard.ts` was written for SQLite and reads the first keyword. | It calls every `SELECT` a read. In Postgres a `SELECT` can call a function that writes. |
| Commands start with a cleaned environment (`process-env.ts`). | Good: `DATABASE_URL` and `PGPASSWORD` do not leak into the agent's shell. |

## What protects what

The order matters. Each layer assumes the ones below it may fail.

1. **The database role.** Postgres decides what can be read or written. This is the boundary; nothing
   above it is allowed to be the only thing stopping the agent.
2. **Separate logins for reading and writing.** The read path holds a login that cannot write, so a bug
   in our code cannot turn a read into a write.
3. **The transaction.** Every read runs alone in a `READ ONLY` transaction that is rolled back.
4. **The approval.** Every write is shown in full and answered once.
5. **The parser.** Used to explain a statement and refuse odd ones early. Never used as the boundary.

### What this does not protect

Say these in the setup flow and the guide, not only here.

- **Other copies of the password.** The agent can read a project's `.env` file, and a shell command
  runs as the user, so `psql` can use a saved `pgpass` file. Blacksite keeps *its* credential away from
  the agent. It cannot hide one left elsewhere on the machine.
- **Data the agent is allowed to read.** Rows go to the user's model provider.
- **Text inside rows.** A row can contain instructions aimed at the agent.
- **Names.** Any Postgres login can list table and column names, including ones it cannot read.

## Decisions

1. **New tools, not a `connection` argument on `db_*`.** Our protections recognise tools by name or
   runtime prefix: `browserTool()` for what is written to disk, `planModeWithholds()`,
   `_noteUntrustedContent()` and `approvalCategory()`. A separate `database.*` family gets each of them
   right for every call. An optional argument would need a special case in all of them, and missing one
   would fail silently.
2. **Columns are hidden by grants, not by masking.** Masking by column name is easy to get around:
   `SELECT u::text FROM users u` returns the whole row under another name. If the role has no grant on
   `users.email`, there is nothing to get around.
3. **Connections are not settings.** They live in `globalState`, and permission to use one in a project
   lives in `workspaceState`, for the reason given in `bypass-permissions.ts`: a settings file can
   arrive with a repository, and the agent can write to one.
4. **A password belongs to one destination.** It is stored with its host, port, database and user.
   Changing any of them deletes it and asks again, so nothing can redirect a saved password.
5. **Two logins per connection: the user's and the agent's.** The user browses with their own, so the tab
   is useful straight away and shows everything they can see. The agent gets a separate, limited one, and
   only when invited. Agent tools are given a service that can open only the agent's login, and a test
   proves it. The user's login also runs every query in a read-only transaction.
6. **The agent cannot change the schema.** It writes a migration file; the user runs it.
7. **One grid, one editor, one row panel,** shared by External Data and Data, so both feel the same and
   are fixed once.
8. **A Postgres parser, not more regular expressions.** `libpg-query` is Postgres's own parser compiled
   to WebAssembly (MIT, about 1.8 MB unpacked). `query-guard.ts` stays as it is for SQLite.

## Design

### Connection process

`src/database/connection-process.ts`, bundled on its own like `out/read-query-process.js`, one process
per open connection. A huge result or a driver fault then cannot take the editor down. It uses `pg` and
`pg-cursor` (both MIT). The password is sent over the process channel, never in arguments or the
environment.

For each read:

1. Refuse anything that is not one `SELECT`, `VALUES`, `TABLE`, `SHOW`, or `EXPLAIN` of one.
2. `BEGIN READ ONLY`, then set the statement, lock and idle limits for this transaction.
3. Send the statement with the extended protocol (`queryMode: "extended"`), where Postgres itself
   rejects more than one statement. This is what the archived reference MCP server lacked.
4. Fetch through a cursor until the row limit or the byte limit, whichever comes first.
5. Always `ROLLBACK`. If that fails, throw the connection away.

Stop sends a cancel request before ending the process: ending it alone leaves the query running on the
server until its time limit.

`READ ONLY` stops writes to tables. It does not stop every side effect: functions from `dblink` or an
untrusted language can still reach outside. That is why the role check below exists.

Encryption with certificate checking is the default for any host that is not this computer. Accepting
an unchecked certificate is a visible choice per connection. We pass `pg` every connection value
explicitly, because it otherwise fills gaps from `PG*` variables and `pgpass`.

### Role check

Run on the **agent's** login, when it is created and on each new connection. The user's own login may be
anything, including an administrator. It asks Postgres what the login can really do, including
through roles it belongs to.

| Found | Result |
| --- | --- |
| Superuser, can create roles, skips row security, or can read server files or run server programs | Agent access refused |
| Can write, or owns tables, on a read login | Agent access refused |
| Can run `SECURITY DEFINER` functions, or `dblink`, foreign servers or untrusted languages are usable | Warning that lists them |
| Can read everything | Allowed, and labelled "Can read every table" |

### Tools

Offered only when the project has a connection, and loaded on demand like other families.

| Tool | Does |
| --- | --- |
| `database_list` | Connections allowed in this project: name, label, what the role can do. Never host, user or password |
| `database_schema` | Search or describe tables, keys, indexes, estimated row counts. Only what the role can read |
| `database_query` | One read, with `params` for values. Returns rows, types, and whether it was cut short |
| `database_change` | Proposes one `INSERT`, `UPDATE` or `DELETE`, with a reason. Phase 3 |

Row counts come from Postgres's statistics; `count(*)` on a large live table is not free. Errors keep
the Postgres code and hint, which the agent needs to correct itself, with the address and login
removed.

The `db_*` descriptions change to say "Blacksite's own local store", so the two are not confused.

### When it asks

Each connection carries a label the user picks: **Development**, **Staging** or **Production**. It is
never guessed from the address, because a tunnel makes production look like `localhost`.

| | Development | Staging, Production |
| --- | --- | --- |
| Read | Runs | Asks once per chat |
| Write | Asks every time | Asks every time |

Writes get a new approval category, `database`, with `once: true`. These places would otherwise answer
for the user, and each needs a test that it does not:

- `_approvalReviewer()` in `chat-provider.ts`: bypass returns "allow" before anything else is considered.
- `_allowWaitingApprovals()`: **turning bypass on approves every card already waiting**, and
  `approveQueued()` does the same for a plan run's queue.
- `triageAutoApproval()` and the model reviewer in Auto-approve.
- `autonomousApprovalPolicy: "allow"`.
- A plan run's charter (`envelopeCovers`).

Two more rules:

- `takePreapproval` matches on tool name and description. The description must hold the connection and
  the complete statement, or approving one queued write would approve a different one.
- Plan mode withholds `database_change`. Subagents and Ticket Loops have no data tools today and get
  none here.

Reading marks the conversation as having read outside content (source `database`), so an unattended run
stops approving network commands by itself, as it does after reading a web page.

### What is written to disk

By default, rows are not. `ToolOutputStore.cap()`, `stripMediaForPersistence()`, the execution log and
the log export keep the statement's shape, columns, row count and time. Values in the statement become
placeholders. After a reload the agent runs the query again if it needs the rows.

Three limits to state plainly: the agent's own replies and compaction summaries can quote values; the
rows stay in the live conversation; and on the ChatGPT sign-in and Antigravity routes, the other
program keeps its own conversation record, which we do not control.

Each connection has an **Activity** list: time, chat, statement, rows, duration, and who approved it.

### The External Data tab

Page id `external-data`, label **External Data** to match its neighbours, in the Library group after Data.
It gets its own entry in `workspace-navigation.ts`, its own provider, and can open as an editor tab like
other pages.

**Connecting.** One form: use the connection string found in the project's `.env`, or paste one; a name;
Development, Staging or Production. The extension reads `.env` itself and the value never goes through a
chat. On success the user lands in their tables, not on a settings page.

| Part | What the user gets |
| --- | --- |
| **Connection switcher** | Always visible, with its coloured label, so nobody mistakes production for a test copy |
| **Browse** | Tables by schema with a search box. Rows with types in the headers, sorting, filters as removable chips, paging. NULL looks different from empty |
| **Links** | A foreign key value opens the row it points to |
| **Row panel** | Every field of a row, full text. Up and Down move between rows |
| **Structure** | Columns, types, links, and whether the agent can read each one |
| **Query** | Editor with colouring and completion of table and column names (CodeMirror, MIT). Run, Stop, save, recent, CSV |
| **Activity** | What ran, by the user or the agent, and what was refused. Never the results |
| **Agent access** | See below |

**Widths.** At 820 px and wider: table list, rows and row panel side by side. Narrower: the table list
becomes a button that opens over the rows, and the row panel covers them. It must work at 300 px, the
width VS Code first gives a sidebar. The first column stays in place when scrolling sideways.

**Large tables.** Row counts are Postgres's estimates and say "about". Pages are fetched by key where the
table has one, so page 500 is as quick as page 2. A slow query can be stopped.

**Every state is designed:** connecting, wrong password, unreachable, connection lost, no tables, no rows,
no permission. Each says what happened and what to do. Postgres's own message is shown underneath.

### Agent access

Off for a new connection, with one line above the rows offering to let the agent in.

1. **Choose.** Tables and columns as tick boxes. Names that suggest secrets or personal data (`password`,
   `token`, `email`, `ssn`) start unticked. Tables added later stay hidden until ticked.
2. **Apply.** Blacksite creates the agent's role using the user's login, and shows the exact SQL on
   request. If that login may not create roles, the user copies the SQL for whoever can, or types in a
   role they were given. The password is random and sent already hashed, so it appears in neither the SQL
   nor the server's log. Some hosted services may refuse that; then we say so and offer the manual way.
3. **Check.** Blacksite signs in as the agent, runs the role check, and confirms that a hidden column and a
   write are both refused. Only then is access on.

**View as agent** in Browse shows the tab through the agent's login: the real thing, not a simulation.

If a `.env` file the agent can read holds a stronger login, say so here, with what to do about it.

### The user and the agent together

- **Ask the agent** on a table, row or result opens a chat with a reference to it. Row contents are
  attached only if the user presses the button on a row or a result, and the card shows what is attached.
- **Write it for me** in Query has the agent draft the statement in the editor. The user runs it.
- A query the agent runs appears in the chat as a small grid with **Open in External Data**.
- Saved queries belong to a connection, and each side can use the other's.

### The Data page

What is wrong today, read from the source:

| Found | Fix |
| --- | --- |
| The example query and the assistant's example read `core_tool_events`, which nothing writes. Both always come back empty. | Examples that return something. Drop the unused tables and views |
| Every conversation has an empty title and the status "active" for ever. | Store the title. Show last activity instead of a status |
| An error in Explorer is never shown: the page stores it and displays it nowhere. | Show errors where they happen |
| Saving a query always adds a copy: the page never sends the id it was given. | Save updates, **Save as** copies |
| A query typed by the user runs inside the editor's own process and cannot be stopped. The agent's does not. | Use the same separate process, with Stop |
| Filtering waits for Enter without saying so. NULL and empty text look the same. Only long cells open the row. | Comes with the shared grid |
| RAG is a second list of what Vectors shows. | One **Search** tab |
| The pgvector option cannot connect in an installed copy: `pg` is not packaged. | Remove it (question 5) |

It opens on **Overview**: conversations, messages, sources and the search index, in those words. The
tables stay under **Browse** with readable names, and the real ones on hover. **Assistant** becomes
**Write it for me**, as in External Data. An empty index explains how to fill it.

### Writes

Writing is off until the user turns it on for a connection and picks tables. That creates the second
role.

1. The agent calls `database_change` with a statement, values and a reason.
2. The card shows the connection and label, the full statement with its values, the tables, Postgres's
   row estimate, and warnings: no `WHERE`, triggers, or deletes that cascade. The estimate uses `EXPLAIN`
   without running the statement.
3. The user can press **Try it**, which runs the statement, reports the real row count and rolls back.
   The card says that this briefly locks the rows and that counters such as sequences still move.
4. **Allow once** runs exactly what was shown. If it changes more rows than the limit on the card, it
   is rolled back and the agent is told.
5. If the connection drops during the commit, the result is reported as **unknown**. It is never
   retried.

Rewind does not undo database writes. The card and the guide say so.

## Phases

### 0. Prove the boundary

A throwaway test against real Postgres in Docker. Try to break the read path: several statements at once,
`COMMIT`, `SET TRANSACTION READ WRITE`, `set_config`, writes inside `WITH`, functions that write,
whole-row casts of hidden columns, oversized rows, slow queries, cancelling. Run it again through a
connection pooler. Confirm that `pg`, `pg-cursor` and `libpg-query` bundle and load on Windows, macOS and
Linux, and what they add to the package.

*Done when:* every attempt fails for the reason we expected, and the attempts are kept as tests.

### 1. External Data for the user, and the Data page

Connection process, storage, the connect form, Browse, Query, Activity, the shared grid, editor and row
panel, then the Data page rebuilt on them. No agent access yet.

*Done when:* someone who has never seen it goes from a connection string to a filtered table without
help; every state above has been seen in a browser test at 300, 606 and 1362 px; a table with a million
rows pages without a pause; and a keyboard alone is enough.

### 2. Agent access

Agent access screen, role creation and check, `database_list`, `database_schema`, `database_query`, the
privacy rules, View as agent, and the links between chat and tab.

*Done when:* an agent answers a question that needs a join; it cannot read a column left off, by any query
in the phase 0 set; an administrator login is refused as the agent's; and a search of `.blacksite/`, the
logs and the exported log finds neither password nor a marker value planted in a row.

**Release phases 1 and 2 together as stable.** Phase 1 is useful alone and makes a good prerelease.

### 3. Approved writes

`database_change`, the writer role, the card, and every approval exception above. The user's own writes from
Query come in this phase too, with the same card.

*Done when:* with bypass on, with bypass switched on while a card is waiting, in Auto-approve, and in an
unattended plan run, no write runs without an answer to that exact statement.

### 4. Later, if people ask

Short-lived cloud logins (AWS, Google, Azure) instead of a saved password, built-in SSH tunnels, MySQL,
and linking the Codebase Map's tables to the live schema.

## Testing

- **Real Postgres** in CI on Linux, on each major version Postgres still supports. Driver mocks would
  hide the behaviour we depend on.
- **Unit tests on all three systems** for parsing, role-check rules, approval routing and redaction.
- **A test that lists every tool in the `database.*` family** and fails if one is missing from the
  privacy, plan mode, untrusted-content or approval rules.
- **Live runs** with a real model on each provider route, because tool results take different paths.
- **Browser tests** for both pages at the three widths, in both densities.
- `verify-vsix.mjs` gains the new process file and the parser's `.wasm`.

## Documents that become wrong

`docs/guide/data-workbench.md` describes five tabs and pgvector, and says the store is in `.blacksite/`. It
is normally in VS Code's storage for the workspace (`database-paths.ts`). External Data needs a page of its
own. `data-workbench.md` and `approvals-and-safety.md` both say the agent cannot execute a database
write at all. That stays true until phase 3, then must change in the same release. The bypass dialog
needs a line that database writes still ask.

## Questions for the owner

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Should bypass cover database writes? | **No.** Bypass is for work on this computer that can usually be redone. A live database has no Rewind |
| 2 | Refuse an administrator as the **agent's** login, even on a local database? | **Yes.** The user may still browse as one. Blacksite makes the limited login itself, so refusing costs nothing |
| 3 | Keep rows out of saved chats by default? | **Yes**, with a per-connection switch for Development |
| 4 | Ship reading before writing? | **Yes.** Reading is most of the value, and writing carries most of the risk |
| 5 | Remove the pgvector option rather than repair it? | **Yes.** It needs Docker, does not work in an installed copy, and the built-in search covers project-sized collections |
