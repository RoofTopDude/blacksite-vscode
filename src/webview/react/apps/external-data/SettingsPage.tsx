import { useState } from "react";
import type { ConnectionView } from "../../../../database/protocol";
import { FailureNote } from "@/components/data/FailureNote";
import { useTask } from "@/lib/host-call";
import { ask, place } from "./api";
import { EnvironmentPicker } from "./parts";

const ENCRYPTION = {
  auto: "On this computer", verify: "Encrypted, certificate checked", unverified: "Encrypted, certificate not checked", off: "Not encrypted",
} as const;

export function SettingsPage({ connection, onChange, onForgotten }: { connection: ConnectionView; onChange: () => void; onForgotten: (script?: string) => void }) {
  const [name, setName] = useState(connection.name);
  const [sure, setSure] = useState(false);
  const forgetting = useTask<{ script?: string }>();
  const rename = (): void => { if (name.trim() && name.trim() !== connection.name) void ask("update", { id: connection.id, name: name.trim() }); else setName(connection.name); };
  return (
    <div className="dx-page">
      <div className="dx-col">
        <h2>{connection.name}</h2>
        <p>{connection.user} on {place(connection)}, database {connection.database}.{connection.version ? ` Postgres ${connection.version}.` : ""} {ENCRYPTION[connection.encryption]}.</p>
        <div className="dx-set">
          <label className="dx-grow" htmlFor="dx-rename"><strong>Name</strong><span className="dx-muted dx-small">The agent knows it by this name.</span></label>
          <input id="dx-rename" className="dx-input" style={{ width: 220 }} maxLength={60} value={name} onChange={(event) => setName(event.target.value)} onBlur={rename} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
        </div>
        <div className="dx-set">
          <span className="dx-grow"><strong>What is it?</strong></span>
          <EnvironmentPicker value={connection.environment} onChange={(environment) => void ask("update", { id: connection.id, environment })} />
        </div>
        <div className="dx-set">
          <span className="dx-grow"><strong>Server, user and password</strong><span className="dx-muted dx-small">Saved queries and activity stay.</span></span>
          <button type="button" className="dx-btn" onClick={onChange}>Change</button>
        </div>
        <div className="dx-set" style={{ borderBottom: 0 }}>
          <span className="dx-grow"><strong>Forget this connection</strong><span className="dx-muted dx-small">Deletes its password, saved queries and activity from this computer{connection.agent?.role ? ", and the agent's login from the server" : ""}. Your data is not touched.</span></span>
          {sure
            ? <><button type="button" className="dx-btn is-danger" disabled={forgetting.busy} onClick={() => void forgetting.run(() => ask("forget", { id: connection.id })).then((done) => { if (done) onForgotten(done.script); })}>{forgetting.busy ? "Forgetting" : "Yes, forget it"}</button><button type="button" className="dx-btn is-quiet" onClick={() => setSure(false)}>Cancel</button></>
            : <button type="button" className="dx-btn is-danger" onClick={() => setSure(true)}>Forget</button>}
        </div>
        {forgetting.failure && <FailureNote failure={forgetting.failure} />}
      </div>
    </div>
  );
}
