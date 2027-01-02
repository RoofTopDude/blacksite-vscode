# Data

Blacksite keeps a small database for each project: your chats, the files it has read, and what makes them
searchable. The Data page lets you look inside, search it, and query it. Most people never need to.

To browse a database of your **own**, use [External Data](external-data.html).

Open it with **Blacksite: Open Data Workbench**, or from the **Data** page under Library in the sidebar.

---

## The pages

| Page | What it does |
| --- | --- |
| **Overview** | What is stored, how big it is, your recent chats, and anything that failed to be indexed |
| **Browse** | The tables and their rows. Sort, filter, open a row, save to CSV |
| **Query** | Write SQL (SQLite) with suggestions, or describe what you want and let a model draft it. Save queries |
| **Search** | Find a passage in the files Blacksite has read, by meaning, or by words when no embedding model is set up |

The store is a single SQLite file on your computer, normally in VS Code's storage for the workspace rather
than in the project folder. **Overview** shows where.

"Write it for me" sends your model provider table and column names and your question, never rows. Turn it
off with `blacksite.data.enableAssistant`.

---

## Reading and changing

Reads run at once. If you run a statement that changes something, you are asked first.

**The agent can only read.** It can check what a write would do with `db_preview_write_query`, and show it
to you. Running it is your action.

---

## What the agent uses

| Tool | Purpose |
| --- | --- |
| `db_list_objects` | List tables, views, search collections and saved queries |
| `db_describe_object` | Columns, types, indexes, row count and definition of one table |
| `db_preview_rows` | A page of rows, with a text filter |
| `db_run_read_query` | One read-only statement |
| `db_preview_write_query` | Says what a write would do, without running it |
| `db_vector_search` | Search the files it has read |
| `db_list_saved_queries` | Your saved queries |

---

## When it is not available

If the store cannot be opened, the page says so and the rest of Blacksite works normally. Chat, the map,
plans and context do not depend on it.

---

## Related

- [External Data](external-data.html): your own databases
- [Settings & Commands](settings-and-commands.html): the `blacksite.data.*` settings
- [Tool Reference](tool-reference.html)
