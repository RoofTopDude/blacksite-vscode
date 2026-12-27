import DOMPurify from "dompurify";
import { useEffect, useRef, useState } from "react";
import { searchesOf, type SearchFound, type Turn } from "@/lib/chat-model";

const SHOWN = 6;

function siteOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; }
}

/** Google gives its sources a redirect address and puts the site's name in the title. */
const nameOf = (source: SearchFound["sources"][number]): string => {
  const site = siteOf(source.url);
  return site === "vertexaisearch.cloud.google.com" && source.title ? source.title : site;
};

/** Google's own search chips, as it sends them. Its terms ask for them to be shown unchanged with an
 *  answer that used its search, so they get a shadow root: their styles and the chat's stay apart. */
function SearchSuggestions({ html }: { html: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    root.innerHTML = DOMPurify.sanitize(html, { USE_PROFILES: { html: true, svg: true }, ADD_TAGS: ["style"], FORCE_BODY: true });
  }, [html]);
  return <div ref={hostRef} className="search-suggestions" role="group" aria-label="Google Search suggestions" />;
}

/** The pages an answer's web searches turned up, as links. */
export function Sources({ turn }: { turn: Turn }) {
  const [all, setAll] = useState(false);
  const searches = searchesOf(turn);
  const sources = [...new Map(searches.flatMap((search) => search.sources).map((source) => [source.url, source])).values()];
  // The newest search's chips cover the answer; earlier ones led up to it.
  const suggestions = searches.findLast((search) => search.suggestionsHtml)?.suggestionsHtml;
  if (!sources.length && !suggestions) return null;
  const shown = all ? sources : sources.slice(0, SHOWN);
  return (
    <div className="turn-sources">
      {shown.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span>Web sources</span>
          {shown.map((source) => <a key={source.url} href={source.url} title={source.title ? `${source.title}\n${source.url}` : source.url}>{nameOf(source)}</a>)}
          {sources.length > shown.length && <button type="button" className="text-action" onClick={() => setAll(true)}>{sources.length - shown.length} more</button>}
        </div>
      )}
      {suggestions && <SearchSuggestions html={suggestions} />}
    </div>
  );
}
