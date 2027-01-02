import type { DataInput, DataOutput, DataPageOp } from "../../../../data/data-page-protocol";
import { call } from "@/lib/host-call";

export const ask = <K extends DataPageOp>(op: K, input?: DataInput<K>, signal?: AbortSignal): Promise<DataOutput<K>> => call(op, input, signal);
