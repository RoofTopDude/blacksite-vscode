import { Cable, ChevronRight } from "lucide-react";
import type { DataOverview } from "../../../../data/data-page-protocol";
import { count, plural } from "@/components/data/values";
import type { BrowsePlace } from "@/components/data/Browse";
import { post } from "@/lib/bridge";

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const fullDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
/** SQLite writes UTC without saying so. */
function when(at: string): string {
  const date = new Date(`${at.replace(" ", "T")}Z`);
  const now = new Date();
  if (Number.isNaN(date.getTime())) return "";
  return (date.toDateString() === now.toDateString() ? time : now.getTime() - date.getTime() < 300 * 86_400_000 ? day : fullDay).format(date);
}
const size = (bytes: number): string => bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1_000))} KB` : `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;

export function OverviewPage({ overview, onOpen, onSearch }: { overview: DataOverview; onOpen: (place: BrowsePlace) => void; onSearch: () => void }) {
  const table = (name: string): BrowsePlace => ({ table: { schema: "main", name }, filters: [] });
  const stats: { label: string; value: number; go: () => void }[] = [
    { label: "Chats", value: overview.chats, go: () => onOpen(table("core_agent_sessions")) },
    { label: "Messages", value: overview.messages, go: () => onOpen(table("core_messages")) },
    { label: "Files you attached", value: overview.files, go: () => onOpen(table("core_documents")) },
    { label: "Passages to search", value: overview.passages, go: onSearch },
    ...(overview.notes ? [{ label: "Notes", value: overview.notes, go: () => onOpen(table("core_notes")) }] : []),
  ];
  return (
    <div className="dx-page">
      <div className="dx-col is-wide">
        <h2>What Blacksite keeps for this project</h2>
        <p>Your chats and the files you attached, so the agent can look back at them. It stays on this computer.</p>
        <div className="dx-stats">
          {stats.map((stat) => <button key={stat.label} type="button" className="dx-stat" onClick={stat.go}><b>{count(stat.value)}</b><span className="dx-muted">{stat.label}</span></button>)}
        </div>

        {overview.running > 0 && <p role="status">Reading {plural(overview.running, "file")} for search.</p>}
        {overview.failed.length > 0 && (
          <div className="dx-note is-warn" style={{ marginBottom: 18 }}>
            <div className="dx-grow">
              {plural(overview.failed.length, "file")} could not be made searchable.
              {overview.failed.map((job) => <div key={job.id} className="dx-small dx-muted" style={{ overflowWrap: "anywhere" }}>{job.what}, {when(job.at)}: {job.error}</div>)}
            </div>
          </div>
        )}

        {overview.recent.length > 0 && (
          <>
            <h3 className="dx-sub">Recent chats</h3>
            <div className="dx-choices" style={{ marginBottom: 22 }}>
              {overview.recent.map((chat) => (
                <button key={chat.id} type="button" className="dx-choice is-link" title="See its messages" onClick={() => onOpen({ ...table("core_messages"), filters: [{ column: "session_id", operator: "is", value: chat.id }], sort: { column: "turn_index", descending: false } })}>
                  <span className="dx-grow truncate">{chat.title}</span>
                  <span className="dx-muted dx-small dx-roomy">{plural(chat.messages, "message")}</span>
                  <time className="dx-muted dx-small">{when(chat.at)}</time>
                  <ChevronRight className="dx-muted size-3.5" aria-hidden />
                </button>
              ))}
            </div>
          </>
        )}

        <h3 className="dx-sub">Your own databases</h3>
        <button type="button" className="dx-found" onClick={() => post({ type: "open_external_data" })}>
          <Cable aria-hidden />
          <span className="dx-grow"><span className="block">External Data</span><span className="dx-muted dx-small">Connect a Postgres database to browse it, and choose what the agent can read.</span></span>
          <ChevronRight aria-hidden />
        </button>
        <p className="dx-small" style={{ marginTop: 22, overflowWrap: "anywhere" }}>{size(overview.size)} at <span className="dx-mono">{overview.file}</span></p>
      </div>
    </div>
  );
}
