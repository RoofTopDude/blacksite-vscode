import type { ExternalDataOp, OpInput, OpOutput } from "../../../../database/protocol";
import type { Environment } from "../../../../database/types";
import { call } from "@/lib/host-call";

export const ask = <K extends ExternalDataOp>(op: K, input?: OpInput<K>, signal?: AbortSignal): Promise<OpOutput<K>> => call(op, input, signal);

export const ENVIRONMENTS: readonly { id: Environment; label: string }[] = [
  { id: "development", label: "Development" }, { id: "staging", label: "Staging" }, { id: "production", label: "Production" },
];
export const environmentLabel = (id: Environment): string => ENVIRONMENTS.find((entry) => entry.id === id)!.label;
export const place = (connection: { host: string; port: number }): string => connection.host.startsWith("/") ? "local socket" : `${connection.host}${connection.port === 5432 ? "" : `:${connection.port}`}`;
