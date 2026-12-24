import type { DocumentPage, DocumentRequest } from "../../../src/chromium-runner.js";

/** Stands in for an isolated browser document: serves what the host asked to be opened, and
 *  answers as a page reporting `report` would. */
export function fakeWithDocument(
  report: (html: string) => Record<string, unknown> = () => ({}),
  opened: DocumentRequest[] = [],
): <T>(request: DocumentRequest, use: (document: DocumentPage) => Promise<T>) => Promise<T> {
  return async (request, use) => {
    opened.push(request);
    const html = await fetch(request.url).then((response) => response.text());
    return use({
      call: async () => ({ sheet: "", moments: [{}] }),
      evaluate: async (expression) => (expression.includes("__preview ||") ? JSON.stringify({ errors: [], warnings: [], blank: false, ...report(html) }) : false),
      screenshot: async () => Buffer.from("ABC"),
      resize: async () => undefined,
      advance: async () => undefined,
      wait: async () => undefined,
    });
  };
}
