/*
  Web search through AWS (Web Search in Bedrock AgentCore). No Bedrock model has a search of its own
  that works with every model, so this one is called directly, with the credentials the model already
  uses, and its results go back to the model as an ordinary tool result.
*/
import { readBedrockHttpError, signBedrockRequest } from "./bedrock-client.js";
import type { BedrockCredentials } from "./bedrock-types.js";
import { MAX_FILTER_DOMAINS } from "./hosted-search.js";
import type { HostedSearchPolicy, HostedSearchResult } from "./types.js";

/** Regions the service runs in. */
const REGIONS = new Set(["us-east-1", "us-east-2", "us-west-2", "ap-southeast-2", "ap-northeast-1", "eu-west-1"]);
const MAX_QUERY_LENGTH = 200;
const TIMEOUT_MS = 30_000;
const EXCERPT_LENGTH = 2000;

const hasAccessKeys = (credentials: BedrockCredentials): boolean => !!credentials.accessKeyId && !!credentials.secretAccessKey;

/** Whether these credentials can search: a region that has it, and access keys to sign with. A
 *  Bedrock API key only opens the models. */
export function awsSearchAvailable(credentials: BedrockCredentials): boolean {
  return REGIONS.has(credentials.region) && hasAccessKeys(credentials);
}

/** One search. Throws a readable error; an empty list means it found nothing. */
export async function searchWebWithAws(
  credentials: BedrockCredentials,
  query: string,
  policy: HostedSearchPolicy,
  options: { maxResults?: number; signal?: AbortSignal } = {},
): Promise<HostedSearchResult[]> {
  const searchQuery = query.trim();
  if (!searchQuery) throw new Error("The search query is empty.");
  if (searchQuery.length > MAX_QUERY_LENGTH) throw new Error(`AWS Web Search takes up to ${MAX_QUERY_LENGTH} characters; this query has ${searchQuery.length}. Search for fewer things at once.`);
  if (!hasAccessKeys(credentials)) throw new Error("AWS Web Search needs an AWS access key. A Bedrock API key only opens the models.");
  if (!REGIONS.has(credentials.region)) throw new Error(`AWS Web Search does not run in ${credentials.region}. It runs in ${[...REGIONS].join(", ")}.`);

  const include = policy.scope === "approved" ? policy.allowedDomains.slice(0, MAX_FILTER_DOMAINS) : [];
  const exclude = policy.deniedDomains.slice(0, MAX_FILTER_DOMAINS);
  const domainFilter = { ...(include.length ? { include } : {}), ...(exclude.length ? { exclude } : {}) };
  const body = JSON.stringify({
    searchQuery,
    maxResults: options.maxResults ?? 10,
    ...(Object.keys(domainFilter).length ? { filters: { domainFilter } } : {}),
  });
  const url = `https://bedrock-agentcore.${credentials.region}.amazonaws.com/web-search/web-search.v1/invoke`;
  const headers = await signBedrockRequest(credentials, "POST", url, { "content-type": "application/json", accept: "application/json" }, body, "bedrock-agentcore");
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetch(url, { method: "POST", headers, body, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
  if (!response.ok) {
    const error = await readBedrockHttpError(response);
    const detail = error.message.replace(/^Bedrock/, "AWS Web Search");
    throw new Error(response.status === 403 ? `${detail} The AWS identity needs the bedrock-agentcore:InvokeWebSearch permission.` : detail);
  }
  const data = await response.json() as { results?: unknown };
  return (Array.isArray(data.results) ? data.results : [])
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item): HostedSearchResult => {
      const field = (key: string, max: number) => typeof item[key] === "string" && item[key].trim() ? item[key].trim().slice(0, max) : undefined;
      const title = field("title", 300), link = field("url", 2000), snippet = field("text", EXCERPT_LENGTH), age = field("publishedAt", 80);
      return { ...(title ? { title } : {}), ...(link ? { url: link } : {}), ...(snippet ? { snippet } : {}), ...(age ? { age } : {}) };
    })
    .filter((item) => item.url || item.snippet);
}
