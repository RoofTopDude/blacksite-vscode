import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { call as ask } from "@/lib/host-call";
import type { ToolCall } from "@/lib/chat-model";
import type { LiveResult } from "../../../../database/types";
import { DataGrid } from "../data/DataGrid";
import { gridColumns, plural } from "../data/values";

/** In the chat. The whole result is one click away in External Data. */
const SHOWN = 100;

/** What the agent read from one of the user's databases. The rows come from the extension's memory each
 *  time, so they are in no saved chat; after a reload the card shows the statement and says so. */
export function QueryResult({ call, done }: { call: ToolCall; done: boolean }) {
  const [live, setLive] = useState<LiveResult>();
  const [looked, setLooked] = useState(false);
  useEffect(() => {
    let here = true;
    void ask<LiveResult | null>("database_result", { toolCallId: call.id })
      .then((found) => { if (here) { setLive(found ?? undefined); setLooked(true); } }, () => { if (here) setLooked(true); });
    return () => { here = false; };
  }, [call.id, done]);
  const input = (call.input ?? {}) as { sql?: unknown };
  const result = live?.result;
  const open = (): void => { if (live) void ask("database_open", { connection: live.connection, sql: live.sql }); };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <pre className="chat-sunken detail-pre p-2">{live?.sql ?? String(input.sql ?? "")}</pre>
      {result && (
        <div className="flex max-h-72 min-h-0 flex-col overflow-hidden rounded-md border border-border border-t-0">
          <DataGrid label={`Rows from ${live.name}`} columns={gridColumns(result.columns)} rows={result.rows.slice(0, SHOWN)} empty="No rows." />
        </div>
      )}
      {done && looked && !live && <p className="text-xs leading-snug text-muted-foreground">Rows are not kept in saved chats, so only the query is here, without its values.</p>}
      {live && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {result && <span>{result.rows.length > SHOWN ? `The first ${SHOWN} of ${plural(result.rows.length, "row")}` : plural(result.rows.length, "row")}{result.stopped ? ", and there may be more" : ""}</span>}
          <Button type="button" size="sm" variant="outline" className="ml-auto" onClick={open}>Open in External Data</Button>
        </div>
      )}
    </div>
  );
}
