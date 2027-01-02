/* The process one database login runs in (see connection-client.ts). Bundled on its own to
   out/database-process.js. The password arrives over the channel, never in arguments or the
   environment. */
import { toFailure } from "./pg-failure.js";
import { PgSession } from "./pg-session.js";
import type { ProcessMessage, ProcessReply, ProcessRequest } from "./types.js";

let session: PgSession | undefined;

const answer = (reply: ProcessReply): void => { if (process.connected) process.send!(reply); };

async function handle(id: number, request: ProcessRequest): Promise<unknown> {
  if (!session) throw new Error("No database was opened.");
  switch (request.op) {
    case "connect": return session.connect();
    case "read": return session.read(request.statement, request.limits, id);
    case "lookup": return session.lookup(request.statements, request.ms, id, request.cell);
    case "apply": return session.apply(request.statements);
  }
}

process.on("message", (message: ProcessMessage) => {
  if (message.type === "open") session ??= new PgSession(message.endpoint, message.password, message.login);
  else if (message.type === "stop") session?.stop(message.id);
  else {
    handle(message.id, message.request).then(
      (result) => answer({ id: message.id, result }),
      (error: unknown) => answer({ id: message.id, failure: toFailure(error, "run") }),
    );
  }
});

// The editor has gone.
process.on("disconnect", () => {
  setTimeout(() => process.exit(0), 2_000).unref();
  void (session?.close() ?? Promise.resolve()).finally(() => process.exit(0));
});
