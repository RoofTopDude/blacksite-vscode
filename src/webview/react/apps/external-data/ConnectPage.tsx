import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Check, ChevronRight, FileKey2, Lock } from "lucide-react";
import { isThisComputer, parseConnectionString } from "../../../../database/connection-string";
import type { ConnectInput, ConnectionView, ConnectSource, FoundConnection } from "../../../../database/protocol";
import type { Encryption, Environment, Failure } from "../../../../database/types";
import { FailureNote } from "@/components/data/FailureNote";
import { useTask } from "@/lib/host-call";
import { cn } from "@/lib/utils";
import { ask, place } from "./api";
import { EnvironmentPicker } from "./parts";

const EXAMPLE = `postgresql://${"user:password"}@host:5432/database`;

const WORTH_TRYING: Partial<Record<Failure["kind"], { encryption: Encryption; button: string; note: string }>> = {
  certificate: {
    encryption: "unverified", button: "Connect without checking",
    note: "The connection would still be encrypted, but Blacksite could not be sure which server is answering. Many hosting services use certificates that only their own file can check: add sslrootcert=… to the connection string to use one.",
  },
  "no-encryption": {
    encryption: "off", button: "Connect unencrypted",
    note: "Your password and data would cross the network in a form others on it could read. Fine on a private network you trust.",
  },
  "needs-encryption": { encryption: "verify", button: "Connect with encryption", note: "" },
};

const EMPTY = { host: "", port: "5432", database: "", user: "", password: "" };

/** One form: use what the project already has, or paste a connection string. */
export function ConnectPage({ replacing, others, onDone, onCancel }: { replacing?: ConnectionView | undefined; others: boolean; onDone: (id: string) => void; onCancel: () => void }) {
  const found = useTask<FoundConnection[]>();
  const connecting = useTask<{ id: string }>();
  const [chosen, setChosen] = useState<FoundConnection | undefined>();
  const [text, setText] = useState("");
  const [details, setDetails] = useState<typeof EMPTY | undefined>();
  const [name, setName] = useState(replacing?.name ?? "");
  const [named, setNamed] = useState(!!replacing);
  const [environment, setEnvironment] = useState<Environment>(replacing?.environment ?? "development");
  const [tried, setTried] = useState(false);

  const { run: look } = found;
  useEffect(() => { void look((signal) => ask("found", undefined, signal)); }, [look]);

  const parsed = useMemo(() => text.trim() ? parseConnectionString(text) : undefined, [text]);
  const target = chosen ?? (details ? { host: details.host.trim(), port: Number(details.port), database: details.database.trim() || details.user.trim(), user: details.user.trim() } : parsed?.ok ? parsed.connection.endpoint : undefined);
  const suggested = target?.database ?? "";
  useEffect(() => { if (!named) setName(suggested); }, [named, suggested]);

  const source: ConnectSource | undefined = chosen
    ? { from: "env", file: chosen.file, variable: chosen.variable }
    : details
      ? (details.host.trim() && details.user.trim() && Number(details.port) > 0 ? { from: "details", ...target!, password: details.password } : undefined)
      : parsed?.ok ? { from: "text", text } : undefined;

  const connect = (encryption?: Encryption): void => {
    setTried(true);
    if (!source) return;
    const input: ConnectInput = { source, name: name.trim() || suggested, environment, ...(encryption ? { encryption } : {}), ...(replacing ? { replace: replacing.id } : {}) };
    void connecting.run((signal) => ask("connect", input, signal)).then((done) => { if (done) onDone(done.id); });
  };
  const submit = (event: FormEvent): void => { event.preventDefault(); connect(); };
  const failure = connecting.failure;
  const other = failure ? WORTH_TRYING[failure.kind] : undefined;
  const looksLive = target && !isThisComputer(target.host) && environment === "development";

  if (connecting.busy) {
    return (
      <div className="dx-page"><div className="dx-col is-slim">
        <h2>Connecting to {name || suggested}</h2>
        <p role="status">Waiting for {target ? place(target) : "the server"} to answer.</p>
        <div className="dx-busy" style={{ marginBottom: 18 }}><span /></div>
        <button type="button" className="dx-btn" onClick={connecting.clear}>Cancel</button>
      </div></div>
    );
  }

  return (
    <div className="dx-page">
      <form className="dx-col is-slim" onSubmit={submit}>
        <h2>{replacing ? `Change how ${replacing.name} connects` : "Connect a Postgres database"}</h2>
        <p>{replacing ? "A new server, database, user or password needs the whole connection string again." : "You can look around right away. The agent can't see it until you say so."}</p>
        {failure && (
          <div style={{ marginBottom: 14 }}>
            <FailureNote failure={other?.note ? { ...failure, hint: other.note } : failure}>
              {other && <button type="button" className="dx-btn" onClick={() => connect(other.encryption)}>{other.button}</button>}
            </FailureNote>
          </div>
        )}
        {!details && found.value?.map((entry) => {
          const on = chosen === entry;
          return (
            <button key={`${entry.file} ${entry.variable}`} type="button" aria-pressed={on} className={cn("dx-found", on && "is-on")} onClick={() => { setChosen(on ? undefined : entry); setText(""); }}>
              <FileKey2 aria-hidden />
              <span className="dx-grow">
                <span className="block font-medium">Use the one in this project</span>
                <span className="dx-muted dx-small dx-mono block" style={{ overflowWrap: "anywhere" }}>{entry.file}, {entry.variable}, {place(entry)}/{entry.database}</span>
              </span>
              {on ? <Check aria-hidden /> : <ChevronRight aria-hidden />}
            </button>
          );
        })}
        {details ? (
          <>
            {([["host", "Server", "db.example.com"], ["port", "Port", "5432"], ["database", "Database", "shop"], ["user", "User", "app"], ["password", "Password", ""]] as const).map(([field, label, hint]) => (
              <div key={field}>
                <label className="dx-label" htmlFor={`dx-${field}`}>{label}</label>
                <input id={`dx-${field}`} className="dx-input" type={field === "password" ? "password" : "text"} inputMode={field === "port" ? "numeric" : undefined} placeholder={hint} autoComplete="off" spellCheck={false} value={details[field]} aria-invalid={tried && (field === "host" || field === "user") && !details[field].trim()} onChange={(event) => setDetails({ ...details, [field]: event.target.value })} />
              </div>
            ))}
          </>
        ) : !chosen && (
          <>
            <label className="dx-label" htmlFor="dx-url">{found.value?.length ? "Or paste a connection string" : "Connection string"}</label>
            <input id="dx-url" className="dx-input dx-mono" autoFocus={!found.value?.length} placeholder={EXAMPLE} autoComplete="off" spellCheck={false} value={text} aria-invalid={!!parsed && !parsed.ok} aria-describedby="dx-url-note" onChange={(event) => setText(event.target.value)} />
            <div id="dx-url-note" className="dx-small dx-muted" style={{ marginTop: 5, overflowWrap: "anywhere" }} aria-live="polite">
              {parsed ? (parsed.ok ? `${parsed.connection.endpoint.user} on ${place(parsed.connection.endpoint)}, database ${parsed.connection.endpoint.database}${parsed.connection.password ? "" : ", no password"}` : parsed.reason) : tried ? "Paste a connection string to start." : "Your hosting service shows it under Connect or Connection details."}
            </div>
          </>
        )}
        <div className="flex flex-wrap gap-x-4">
          <div className="dx-grow" style={{ minWidth: 170 }}>
            <label className="dx-label" htmlFor="dx-name">Name</label>
            <input id="dx-name" className="dx-input" value={name} maxLength={60} onChange={(event) => { setNamed(true); setName(event.target.value); }} />
          </div>
          <div>
            <span className="dx-label">What is it?</span>
            <EnvironmentPicker value={environment} onChange={setEnvironment} />
          </div>
        </div>
        {looksLive && <p className="dx-small" style={{ margin: "8px 0 0" }}>This server is not on your computer. Choose Production if real people's data is in it.</p>}
        <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 20 }}>
          <button type="submit" className="dx-btn is-main">Connect</button>
          {(others || replacing) && <button type="button" className="dx-btn is-quiet" onClick={onCancel}>Cancel</button>}
          <button type="button" className="dx-btn is-quiet" onClick={() => { setChosen(undefined); setTried(false); setDetails(details ? undefined : { ...EMPTY, ...(parsed?.ok ? { host: parsed.connection.endpoint.host, port: String(parsed.connection.endpoint.port), database: parsed.connection.endpoint.database, user: parsed.connection.endpoint.user, password: parsed.connection.password } : {}) }); }}>{details ? "Paste a connection string instead" : "Enter the details separately"}</button>
        </div>
        <p className="dx-small flex gap-2" style={{ marginTop: 18 }}><Lock className="mt-0.5 size-3.5" aria-hidden /><span>The password is kept in VS Code's secure storage. It is never put in settings, in the project, or in a chat.</span></p>
      </form>
    </div>
  );
}
