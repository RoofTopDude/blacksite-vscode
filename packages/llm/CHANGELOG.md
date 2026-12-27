# Changelog

## Unreleased

- `gemini`: Google's Gemini models over the Interactions API, with an API key. Streams text,
  thought summaries and tool calls, replays thought signatures, takes images, sound, video and PDFs,
  and maps the reasoning-effort setting onto each model's thinking levels. `completeText`,
  `compressHistory`, the model catalog, limits and pricing know it too.
- OpenAI reasoning models use the Responses API by default on OpenAI's own endpoint. `useResponsesApi`
  still decides on another endpoint, and up to GPT-5.3.
- Hosted web search on every provider: OpenAI (Responses), Gemini and AWS join Anthropic, OpenRouter and
  ChatGPT. `ModelTransport.hostedSearchRoute` is now a method that takes the model, and a route says
  what it can filter. On Bedrock the search is its own request: `ModelClient.searchWeb`.
- Processing tiers on Gemini, Bedrock Converse and OpenRouter, and `ultrafast` on OpenAI.
  `serviceTiersFor` lists what a route has. Usage reports the tier that served the request.
- OpenAI's Pro reasoning mode, and a message's `phase` kept in history.
- OpenRouter: `reasoning_details` are replayed, the catalog's reasoning depths are used, usage carries
  the cost it reports, and `zdr` routing.
- Bedrock Converse: `reasoningEffort` for models other than Claude (`bedrockReasoning` lists them), and
  `sampling.topP`. A model that refuses several parts of a request loses each in turn, not only one.
- Bedrock API keys: `BedrockCredentials.apiKey`, and `AWS_BEARER_TOKEN_BEDROCK` in the environment.
- Fixed: `AWS_REGION` was ignored unless the access keys came from the environment too.
- `readTerminalPath` gives the PATH a terminal opened now would have.
- `locateCodex` finds the Codex CLI off the PATH on macOS, Linux and Windows, and `CodexAppServer` takes it (or any
  function) in place of a path. A Codex that exits while starting says why.
- `/testing`: Gemini SSE fixture builders.

## 0.1.0

First release. The model layer of the Blacksite VS Code extension (1.33.0-pre.2), extracted unchanged
into its own package.

- `createModelClient`: Anthropic, OpenAI Chat Completions and Responses, OpenRouter, Bedrock
  Converse and Mantle, with one event stream for all of them.
- `ProviderTurnRunner` and `complete`: fold a stream into a result. Retries transient failures
  before the first byte and mid-stream, and can wait out an outage.
- `ModelTransport`: plug in your own transport. `subscriptionTransport` and (from `/node`)
  `createChatGptTransport` adapt the ChatGPT subscription through Codex.
- `completeText`: one-shot, non-streaming completions. `compressHistory`: compaction summaries.
- The model catalog, limits and pricing; the thinking plan and Anthropic beta features.
- Bedrock SigV4 signing on Web Crypto, so the core runs in browsers and workers.
- `/node`: the AWS credential chain, the Codex app-server client and `ChatGptService`.
- `/testing`: SSE and Bedrock event-stream fixture builders.
