import { CircleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { Failure } from "../../../../database/types";

/** What happened, then what the database itself said, then what can be done. */
export function FailureNote({ failure, sql, children }: { failure: Failure; sql?: string | undefined; children?: ReactNode }) {
  const line = failure.position && sql ? sql.slice(0, failure.position - 1).split("\n").length : undefined;
  // They asked for this one.
  if (failure.kind === "stopped") return <div className="dx-note" role="status"><div className="dx-grow dx-muted">Stopped.</div>{children}</div>;
  return (
    <div className="dx-note is-error" role="alert">
      <CircleAlert aria-hidden />
      <div className="dx-grow">
        {line !== undefined && sql!.includes("\n") ? `Line ${line}: ` : ""}{failure.message}
        {failure.hint && <div className="dx-small dx-muted">{failure.hint}</div>}
        {failure.detail && <div className="dx-detail">{failure.detail}</div>}
      </div>
      {children}
    </div>
  );
}
