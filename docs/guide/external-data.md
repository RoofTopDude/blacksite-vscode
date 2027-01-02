# External Data

Connect your own PostgreSQL databases and browse them next to your code. If you want, let the agent read
the tables and columns you choose. It never sees your password, and it cannot change anything.

Open it with **Blacksite: Open External Data**, or from the **External Data** page under Library in the
sidebar.

---

## Connect

1. Choose **Connect a database**.
2. Paste a connection string, such as `postgresql://<user>:<password>@<host>:5432/shop`. Your hosting service
   shows it under **Connect** or **Connection details**. If your project has one in a `.env` file,
   Blacksite offers it. You can also enter the details one by one.
3. Say what it is: **Development**, **Staging** or **Production**. Blacksite never guesses, because a
   tunnel makes a live database look like one on your computer.

The password is kept in VS Code's secure storage. It is never put in settings, in the project, or in a
chat. It belongs to one server, port, database and user: change any of them and you are asked again.

Connections to other computers are encrypted, and the server's certificate is checked. If a check fails
you are told why before you decide to go on without it.

It works with PostgreSQL 14 and later, and with services that run it, such as Neon, Supabase, RDS and
Cloud SQL. Other kinds of database are not supported.

---

## Look around

| Page | What it does |
| --- | --- |
| **Browse** | Tables and rows. Sort, filter, follow a link to another table, open one row, save to CSV. **Structure** shows columns, keys and indexes |
| **Query** | Write SQL with suggestions from your tables, or describe what you want and let a model draft it. Save the ones worth keeping |
| **Activity** | What ran from this project, by you and by the agent |
| **Agent access** | What the agent may read |

**Nothing in Browse or Query changes your data.** Your own queries run in a read-only transaction too, whatever
your login is allowed to do.

"Write it for me" sends your model provider the names and types of tables and columns, and your question.
It never sends rows.

---

## Let the agent in

The agent knows nothing about a connection until you share it. Open **Agent access**, or press **Let the
agent in** above a table.

1. Tick the tables it may read, and untick any columns it should not. Columns that look personal or secret
   start unticked.
2. Choose whether it reads freely or is asked **once per chat**. Development starts as the first, Staging
   and Production as the second.
3. Apply. Blacksite makes a separate login on your server with only those rights, signs in with it, and
   checks what it can really do before the agent gets it.

If your login may not create others, Blacksite gives you the SQL to hand to whoever can, and then you
enter the login it makes.

Tables and columns added later stay hidden until you tick them. Access is given in one project at a time.

Then ask in the chat: *"Which customers ordered most last month?"* The agent looks up the tables, runs a
read, and answers. Open the step to see the query and its rows, and press **Open in External Data** to run
it yourself. **View as agent** shows you exactly what it sees.

### What protects you

- **The database enforces it.** A column you left out cannot be read by any query, because the login has
  no right to it. Nothing is merely hidden or blanked out.
- **Administrator logins are refused** for the agent, and so is any login that can write.
- **It can only read.** When something has to change, the agent writes a migration for you to run.
- **It is never told where the database is**, or who it signs in as.

### What to know first

- **What it reads goes to your model provider**, like everything else in a chat. Leave out what should
  not.
- **Rows are not kept in saved chats, logs or Blacksite's memory.** The query is kept without its values.
  The agent's own answers can repeat what it read, and those are kept. With a ChatGPT or Google sign-in,
  that program also keeps its own record of the conversation.
- **A stored value can contain instructions** meant to mislead an agent. They are marked as data, and a
  plan run that has read a database stops approving network commands by itself.
- **The agent can run commands.** If a file in your project holds a stronger login, a command could use
  it. This page limits the agent's database tools, not your shell. See
  [Approvals & Safety](approvals-and-safety.html).
- **A query is real work for a live server.** The agent's reads stop after 30 seconds
  or 1,000 rows.

---

## Stop

Turn off **Let the agent read this database** to end its access in this project at once. **Remove the
agent's login** also deletes that login from the server. **Forget this connection**, in its settings,
removes the password, saved queries and activity from your computer. Your data is not touched.

---

## If something goes wrong

| Message | What to do |
| --- | --- |
| The user name or password was not accepted | Copy the connection string again. Special characters in a password must be encoded, as your hosting service's own string does |
| Nothing answered at that address and port | Check that the database is running, and that your network, VPN or the service's list of allowed addresses lets you in |
| The server's certificate could not be checked | Add the service's certificate file with `sslrootcert=` in the connection string |
| The agent cannot find a table | It may not be shared. Look with **View as agent**, then tick it under **Agent access** |
| The agent's access stopped working | Its login can do more than it was given, or was changed on the server. Open **Agent access** and apply again |

---

## Related

- [Data](data-workbench.html): Blacksite's own store for the project
- [Approvals & Safety](approvals-and-safety.html)
- [Tool Reference](tool-reference.html#your-databases)
