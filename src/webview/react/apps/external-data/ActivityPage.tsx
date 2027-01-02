import { useEffect, useState } from "react";
import type { ConnectionView } from "../../../../database/protocol";
import type { ActivityEntry } from "../../../../database/types";
import { FailureNote } from "@/components/data/FailureNote";
import { plural } from "@/components/data/values";
import { useTask } from "@/lib/host-call";
import { ask } from "./api";
import { Segmented } from "./parts";

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const when = (at: number): string => (new Date(at).toDateString() === new Date().toDateString() ? time : day).format(at);

export function ActivityPage({ connection, version }: { connection: ConnectionView; version: number }) {
  const entries = useTask<ActivityEntry[]>();
  const [who, setWho] = useState<"all" | ActivityEntry["who"]>("all");
  const { run } = entries;
  useEffect(() => { void run((signal) => ask("activity", { id: connection.id }, signal)); }, [run, connection.id, version]);
  const shown = (entries.value ?? []).filter((entry) => who === "all" || entry.who === who);
  return (
    <section className="dx-main" aria-label="Activity">
      <div className="dx-head">
        <Segmented label="Who" value={who} options={[{ id: "all", label: "Everyone" }, { id: "agent", label: "Agent" }, { id: "you", label: "You" }]} onChange={setWho} />
        <span className="dx-grow" />
        <span className="dx-muted dx-small dx-roomy">Only what ran. Values and results are never kept here.</span>
      </div>
      {entries.failure && <FailureNote failure={entries.failure} />}
      {shown.length ? (
        <div className="dx-acts" role="list">
          {shown.map((entry, at) => (
            <div key={`${entry.at} ${at}`} className="dx-act" role="listitem">
              <time dateTime={new Date(entry.at).toISOString()} title={new Date(entry.at).toLocaleString()}>{when(entry.at)}</time>
              <b>{entry.who === "agent" ? "Agent" : "You"}</b>
              <div>
                {entry.sql ? <code title={entry.what}>{entry.what}</code> : entry.what}
                {entry.problem && <div className="dx-small" style={{ color: "var(--s-err)" }}>{entry.refused ? "Refused: " : ""}{entry.problem}</div>}
                {entry.chat && <div className="dx-muted dx-small truncate">{entry.chat}</div>}
              </div>
              {entry.rows !== undefined && <span>{plural(entry.rows, "row")}, {entry.ms} ms</span>}
            </div>
          ))}
        </div>
      ) : entries.value && <div className="dx-empty">{who === "agent" ? "The agent has not run anything here." : "Nothing has run here yet from this project."}</div>}
    </section>
  );
}
