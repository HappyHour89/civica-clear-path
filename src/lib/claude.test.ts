import Anthropic from "@anthropic-ai/sdk";
import { Messages } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { Messages as StandardMessages } from "@anthropic-ai/sdk/resources/messages/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as askRoute } from "../app/api/ask/route";
import { POST as billRoute } from "../app/api/bill/route";
import { POST as chargesRoute } from "../app/api/charges/route";
import { POST as compareRoute } from "../app/api/compare/route";
import { CivicaError, parseJsonAnswer, research, resetProviderStateForTests } from "./claude";
import { BriefingSchema, FollowUpSchema } from "./schemas";
import { sampleBill, sampleBriefing, sampleCharges, sampleComparison } from "./testFixtures";

type FakeMessage = { stop_reason: string; content: unknown[] };

function searchResult(...urls: string[]) {
  return {
    type: "web_search_tool_result",
    tool_use_id: "srvtoolu_1",
    content: urls.map((url) => ({ type: "web_search_result", url, title: url, encrypted_content: "x", page_age: null })),
  };
}

function toolCall(name: string, input: unknown) {
  return { type: "tool_use", id: "toolu_1", name, input };
}

function mockResponses(...responses: FakeMessage[]) {
  const spy = vi.spyOn(Messages.prototype, "create");
  for (const response of responses) {
    spy.mockResolvedValueOnce(response as never);
  }
  return spy;
}

const followUp = { answer: "Cloture needs 60 votes [1].", sources: [] };

describe("API key cleanup", () => {
  it("drops spaces, line breaks and quotes that come along with a pasted key", async () => {
    const { cleanKey } = await import("./claude");
    expect(cleanKey('  "sk-ant-abc123"\n')).toBe("sk-ant-abc123");
    expect(cleanKey("sk-ant-abc123")).toBe("sk-ant-abc123");
    expect(cleanKey("   ")).toBeUndefined();
    expect(cleanKey(undefined)).toBeUndefined();
  });
});

describe("research", () => {
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = "test-key";
    resetProviderStateForTests();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resumes a paused search turn and returns the validated tool answer", async () => {
    const paused = { stop_reason: "pause_turn", content: [searchResult("https://a.gov/x")] };
    const spy = mockResponses(paused, {
      stop_reason: "tool_use",
      content: [searchResult("https://b.gov/y"), toolCall("submit_answer", followUp)],
    });

    const { data, searchedUrls } = await research({
      messages: [{ role: "user", content: "q" }],
      toolName: "submit_answer",
      toolDescription: "d",
      schema: FollowUpSchema,
      maxSearches: 2,
    });

    expect(data).toEqual(followUp);
    expect([...searchedUrls]).toEqual(["a.gov/x", "b.gov/y"]);
    const secondCall = spy.mock.calls[1][0] as { messages: unknown[] };
    // A paused turn is sent back as-is, with no extra user message.
    expect(secondCall.messages).toEqual([
      { role: "user", content: "q" },
      { role: "assistant", content: paused.content },
    ]);
  });

  it("sends an answer in the wrong language back once to be rewritten", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const english = { answer: "A cloture vote ends debate in the Senate. It needs sixty votes to pass, and it is used to stop a filibuster on a bill.", sources: [] };
    const korean = { answer: "토론 종결 투표는 상원에서 토론을 끝내는 절차입니다. 통과하려면 60표가 필요하며, 법안에 대한 필리버스터를 멈추는 데 사용됩니다.", sources: [] };
    const spy = mockResponses(
      { stop_reason: "tool_use", content: [toolCall("submit_answer", english)] },
      { stop_reason: "tool_use", content: [toolCall("submit_answer", korean)] },
    );
    const { data } = await research({
      messages: [{ role: "user", content: "q" }],
      toolName: "submit_answer",
      toolDescription: "d",
      schema: FollowUpSchema,
      maxSearches: 1,
      language: "ko",
    });
    expect(data).toEqual(korean);
    const retry = spy.mock.calls[1][0] as { messages: { role: string; content: unknown }[] };
    expect(JSON.stringify(retry.messages.at(-1))).toContain("not written in Korean");
  });

  it("sends the expected request shape", async () => {
    const spy = mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_answer", followUp)] });
    await research({
      messages: [{ role: "user", content: "q" }],
      toolName: "submit_answer",
      toolDescription: "d",
      schema: FollowUpSchema,
      maxSearches: 3,
    });
    const params = spy.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(params).toMatchObject({
      model: "claude-opus-5-5",
      fallbacks: "default",
      betas: ["server-side-fallback-2026-07-01"],
      tool_choice: { type: "auto" },
    });
    expect(params).not.toHaveProperty("thinking");
    const tools = params.tools as { name: string; strict?: boolean; max_uses?: number }[];
    expect(tools[0]).toMatchObject({ name: "web_search", max_uses: 3 });
    expect(tools[1]).toMatchObject({ name: "submit_answer", strict: true });
  });

  it("sends a plain Messages request to Meta AI when CIVICA_PROVIDER=meta", async () => {
    process.env.CIVICA_PROVIDER = "meta";
    process.env.META_AI_API_KEY = "meta-key";
    try {
      const spy = mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_answer", followUp)] });
      await research({
        messages: [{ role: "user", content: "q" }],
        toolName: "submit_answer",
        toolDescription: "d",
        schema: FollowUpSchema,
        maxSearches: 3,
      });
      const params = spy.mock.calls[0][0] as unknown as Record<string, unknown>;
      expect(params.model).toBe("muse-wonder-1.0");
      expect(params).not.toHaveProperty("betas");
      expect(params).not.toHaveProperty("fallbacks");
      expect(params).not.toHaveProperty("output_config");
      const client = spy.mock.contexts[0] as unknown as { _client: Anthropic };
      expect(client._client.baseURL).toBe("https://api.meta.ai");
      expect(client._client.authToken).toBe("meta-key");
      expect(client._client.apiKey).toBeNull();
    } finally {
      delete process.env.CIVICA_PROVIDER;
      delete process.env.META_AI_API_KEY;
    }
  });

  it("retries Meta with a minimal request after a 400, and keeps using it", async () => {
    process.env.CIVICA_PROVIDER = "meta";
    process.env.META_AI_API_KEY = "meta-key";
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const spy = vi.spyOn(Messages.prototype, "create");
      spy.mockRejectedValueOnce(new Anthropic.BadRequestError(400, undefined, "unknown tool type", new Headers()));
      spy.mockResolvedValue({ stop_reason: "tool_use", content: [toolCall("submit_answer", followUp)] } as never);
      const options = {
        messages: [{ role: "user" as const, content: "q" }],
        toolName: "submit_answer",
        toolDescription: "d",
        schema: FollowUpSchema,
        maxSearches: 3,
      };
      const { data } = await research(options);
      expect(data).toEqual(followUp);
      await research(options);

      type Params = { tools: { name: string; strict?: boolean }[]; system: unknown };
      const [full, retry, next] = spy.mock.calls.map((call) => call[0] as unknown as Params);
      expect(full.tools.map((t) => t.name)).toEqual(["web_search", "submit_answer"]);
      for (const minimal of [retry, next]) {
        expect(minimal.tools).toHaveLength(1);
        expect(minimal.tools[0]).not.toHaveProperty("strict");
        expect(typeof minimal.system).toBe("string");
      }
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      delete process.env.CIVICA_PROVIDER;
      delete process.env.META_AI_API_KEY;
    }
  });

  it("falls back to a no-tools JSON answer when Meta rejects tool requests", async () => {
    process.env.CIVICA_PROVIDER = "meta";
    process.env.META_AI_API_KEY = "meta-key";
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const toolSpy = vi.spyOn(Messages.prototype, "create");
      toolSpy.mockRejectedValue(new Anthropic.BadRequestError(400, undefined, "tools not supported", new Headers()));
      const textSpy = vi.spyOn(StandardMessages.prototype, "create").mockResolvedValue({
        stop_reason: "end_turn",
        content: [{ type: "text", text: "```json\n" + JSON.stringify(followUp) + "\n```" }],
      } as never);
      const options = {
        messages: [{ role: "user" as const, content: "q" }],
        toolName: "submit_answer",
        toolDescription: "d",
        schema: FollowUpSchema,
        maxSearches: 3,
      };
      const { data, searchedUrls } = await research(options);
      expect(data).toEqual(followUp);
      expect(searchedUrls.size).toBe(0);
      expect(toolSpy).toHaveBeenCalledTimes(2);
      const params = textSpy.mock.calls[0][0] as unknown as Record<string, unknown>;
      expect(params).not.toHaveProperty("tools");
      expect(params.system).toContain("JSON Schema");

      // Later requests go straight to the JSON form.
      await research(options);
      expect(toolSpy).toHaveBeenCalledTimes(2);
      expect(textSpy).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.CIVICA_PROVIDER;
      delete process.env.META_AI_API_KEY;
    }
  });

  it("keeps the provider's reason out of the user-facing error", async () => {
    process.env.CIVICA_PROVIDER = "meta";
    process.env.META_AI_API_KEY = "meta-key";
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = { type: "error", error: { type: "invalid_request_error", message: "model: unknown model" } };
    try {
      vi.spyOn(Messages.prototype, "create").mockRejectedValue(
        new Anthropic.BadRequestError(400, body, "400 raw", new Headers()),
      );
      vi.spyOn(StandardMessages.prototype, "create").mockRejectedValue(
        new Anthropic.BadRequestError(400, body, "400 raw", new Headers()),
      );
      const error = await research({
        messages: [{ role: "user", content: "q" }],
        toolName: "t",
        toolDescription: "d",
        schema: FollowUpSchema,
        maxSearches: 1,
      }).catch((e) => e);
      expect(error).toBeInstanceOf(CivicaError);
      expect(error.status).toBe(400);
      expect(error.message).not.toContain("unknown model");
    } finally {
      delete process.env.CIVICA_PROVIDER;
      delete process.env.META_AI_API_KEY;
    }
  });

  it("parses JSON answers wrapped in prose and reports schema problems", () => {
    expect(parseJsonAnswer(`Sure! ${JSON.stringify(followUp)} Hope that helps.`, FollowUpSchema)).toEqual({
      ok: true,
      data: followUp,
    });
    const bad = parseJsonAnswer('{"answer": 5}', FollowUpSchema);
    expect(bad.ok).toBe(false);
    expect(parseJsonAnswer("no json here", FollowUpSchema)).toEqual({ ok: false, error: "no JSON object found" });
  });

  it("turns a billing rejection into a friendly 503", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low" } };
    vi.spyOn(Messages.prototype, "create").mockRejectedValueOnce(
      new Anthropic.BadRequestError(400, body, "400 raw", new Headers()),
    );
    const error = await research({ messages: [], toolName: "t", toolDescription: "d", schema: FollowUpSchema, maxSearches: 1 }).catch((e) => e);
    expect(error.status).toBe(503);
    expect(error.message).not.toMatch(/credit/i);
  });

  it("retries Claude once with a plain request after a 400, then keeps using it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spy = vi
      .spyOn(Messages.prototype, "create")
      .mockRejectedValueOnce(new Anthropic.BadRequestError(400, undefined, "bad", new Headers()))
      .mockResolvedValueOnce({ stop_reason: "tool_use", content: [toolCall("t", followUp)] } as never)
      .mockResolvedValueOnce({ stop_reason: "tool_use", content: [toolCall("t", followUp)] } as never);
    const options = { messages: [], toolName: "t", toolDescription: "d", schema: FollowUpSchema, maxSearches: 1 };
    await expect(research(options)).resolves.toMatchObject({ data: followUp });
    const retry = spy.mock.calls[1][0] as unknown as Record<string, unknown>;
    expect(retry).not.toHaveProperty("betas");
    expect(retry).not.toHaveProperty("output_config");
    const tools = retry.tools as { name: string; strict?: boolean }[];
    expect(tools.map((tool) => tool.name)).toEqual(["web_search", "t"]);
    expect(tools[1]).not.toHaveProperty("strict");

    await research(options);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls[2][0]).not.toHaveProperty("betas");
  });

  it("gives up after the plain request is rejected too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spy = vi
      .spyOn(Messages.prototype, "create")
      .mockRejectedValue(new Anthropic.BadRequestError(400, undefined, "bad", new Headers()));
    await expect(
      research({ messages: [], toolName: "t", toolDescription: "d", schema: FollowUpSchema, maxSearches: 1 }),
    ).rejects.toMatchObject({ status: 400 });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("uses Meta mode for the Claude Code-style ANTHROPIC_BASE_URL setup", async () => {
    const saved = { ...process.env };
    delete process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_BASE_URL = "https://api.meta.ai";
    process.env.ANTHROPIC_AUTH_TOKEN = "meta-token";
    process.env.ANTHROPIC_MODEL = "muse-wonder-1.0";
    try {
      const spy = mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_answer", followUp)] });
      await research({
        messages: [{ role: "user", content: "q" }],
        toolName: "submit_answer",
        toolDescription: "d",
        schema: FollowUpSchema,
        maxSearches: 3,
      });
      const params = spy.mock.calls[0][0] as unknown as Record<string, unknown>;
      expect(params.model).toBe("muse-wonder-1.0");
      expect(params).not.toHaveProperty("betas");
      const client = spy.mock.contexts[0] as unknown as { _client: Anthropic };
      expect(client._client.baseURL).toBe("https://api.meta.ai");
      expect(client._client.authToken).toBe("meta-token");
    } finally {
      process.env = saved;
    }
  });

  it("can turn web search off for providers that lack it", async () => {
    process.env.CIVICA_WEB_SEARCH = "off";
    try {
      const spy = mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_answer", followUp)] });
      await research({
        messages: [{ role: "user", content: "q" }],
        toolName: "submit_answer",
        toolDescription: "d",
        schema: FollowUpSchema,
        maxSearches: 3,
      });
      const params = spy.mock.calls[0][0] as unknown as { tools: { name: string }[] };
      expect(params.tools.map((t) => t.name)).toEqual(["submit_answer"]);
    } finally {
      delete process.env.CIVICA_WEB_SEARCH;
    }
  });

  it("names the Meta key when it is missing", async () => {
    process.env.CIVICA_PROVIDER = "meta";
    try {
      const error = await research({
        messages: [],
        toolName: "t",
        toolDescription: "d",
        schema: FollowUpSchema,
        maxSearches: 1,
      }).catch((e) => e);
      expect(error).toBeInstanceOf(CivicaError);
      expect(error.message).toContain("META_AI_API_KEY");
    } finally {
      delete process.env.CIVICA_PROVIDER;
    }
  });

  it("asks for the tool when Claude answers in prose", async () => {
    const prose = { stop_reason: "end_turn", content: [{ type: "text", text: "Here is an answer" }] };
    const spy = mockResponses(prose, { stop_reason: "tool_use", content: [toolCall("submit_answer", followUp)] });
    await research({
      messages: [{ role: "user", content: "q" }],
      toolName: "submit_answer",
      toolDescription: "d",
      schema: FollowUpSchema,
      maxSearches: 1,
    });
    const secondCall = spy.mock.calls[1][0] as { messages: { role: string; content: unknown }[] };
    expect(secondCall.messages.at(-1)).toEqual({
      role: "user",
      content: "Please call the submit_answer tool now with your complete answer.",
    });
  });

  it("turns a refusal into a friendly error", async () => {
    mockResponses({ stop_reason: "refusal", content: [] });
    await expect(
      research({ messages: [], toolName: "t", toolDescription: "d", schema: FollowUpSchema, maxSearches: 1 }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("rejects answers that do not match the schema", async () => {
    mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_briefing", { title: "only a title" })] });
    await expect(
      research({ messages: [], toolName: "submit_briefing", toolDescription: "d", schema: BriefingSchema, maxSearches: 1 }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("maps API rate limits to HTTP 429", async () => {
    vi.spyOn(Messages.prototype, "create").mockRejectedValueOnce(
      new Anthropic.RateLimitError(429, undefined, "rate limited", new Headers()),
    );
    await expect(
      research({ messages: [], toolName: "t", toolDescription: "d", schema: FollowUpSchema, maxSearches: 1 }),
    ).rejects.toMatchObject({ status: 429 });
  });

  it("fails clearly when the API key is missing", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const error = await research({
      messages: [],
      toolName: "t",
      toolDescription: "d",
      schema: FollowUpSchema,
      maxSearches: 1,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(CivicaError);
    expect(error.status).toBe(500);
  });
});

describe("POST /api/ask", () => {
  beforeEach(() => {
    resetProviderStateForTests();
    process.env.ANTHROPIC_API_KEY = "test-key";
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function askRequest(fields: Record<string, string | Blob>, ip: string) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return new Request("http://localhost/api/ask", {
      method: "POST",
      body: form,
      headers: { "x-forwarded-for": ip },
    });
  }

  // A stand-in for client.beta.messages.stream(): replays the message's
  // blocks to the registered listeners, then resolves with the message.
  function mockStream(message: FakeMessage) {
    return vi.spyOn(Messages.prototype, "stream").mockImplementation((() => {
      const listeners: Record<string, ((...args: unknown[]) => void)[]> = {};
      const stream = {
        on(name: string, listener: (...args: unknown[]) => void) {
          (listeners[name] ??= []).push(listener);
          return stream;
        },
        async finalMessage() {
          for (const block of message.content) {
            for (const l of listeners.streamEvent ?? []) l({ type: "content_block_start", index: 0, content_block: block });
            for (const l of listeners.contentBlock ?? []) l(block);
          }
          return message;
        },
      };
      return stream;
    }) as never);
  }

  it("streams searches, sources and the finished briefing as lines of JSON", async () => {
    mockStream({
      stop_reason: "tool_use",
      content: [
        { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "filibuster rules" } },
        searchResult("https://www.senate.gov/about/powers-procedures/filibusters-cloture.htm"),
        toolCall("submit_briefing", sampleBriefing),
      ],
    });
    const response = await askRoute(
      askRequest({ question: "What is the filibuster?", language: "en", state: "", stream: "1" }, "10.0.0.9"),
    );
    expect(response.headers.get("Content-Type")).toContain("application/x-ndjson");
    const lines = (await response.text())
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.type)).toEqual(["search", "source", "writing", "done"]);
    expect(lines[0].query).toBe("filibuster rules");
    expect(lines[1].url).toContain("senate.gov");
    expect(lines.at(-1).briefing.sources.map((s: { id: number }) => s.id)).toEqual([1]);
  });

  it("reports a failure inside the stream as an error line", async () => {
    mockStream({ stop_reason: "refusal", content: [] });
    const response = await askRoute(askRequest({ question: "q", language: "en", state: "", stream: "1" }, "10.0.0.10"));
    const last = JSON.parse((await response.text()).trim().split("\n").at(-1)!);
    expect(last).toMatchObject({ type: "error", status: 422 });
  });

  it("drops unverified sources and unsafe links before responding", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const englishAnswer = {
      stop_reason: "tool_use",
      content: [
        searchResult("https://www.senate.gov/about/powers-procedures/filibusters-cloture.htm/"),
        toolCall("submit_briefing", sampleBriefing),
      ],
    };
    // Korean was asked for, so the English sample is sent back once for a rewrite.
    const spy = mockResponses(englishAnswer, englishAnswer);

    const response = await askRoute(
      askRequest({ question: "What is the filibuster?", language: "ko", state: "CA" }, "10.0.0.1"),
    );
    const { briefing, publishToken } = await response.json();

    expect(response.status).toBe(200);
    expect(publishToken).toEqual(expect.any(String));
    expect(briefing.sources.map((s: { id: number }) => s.id)).toEqual([1]);
    expect(briefing.key_facts[1].source_ids).toEqual([]);
    expect(briefing.helpful_websites).toHaveLength(1);

    const params = spy.mock.calls[0][0] as unknown as { messages: { content: { type: string; text?: string }[] }[] };
    const prompt = params.messages[0].content.at(-1)?.text ?? "";
    expect(prompt).toContain("Korean");
    expect(prompt).toContain("California (CA)");
    expect(prompt).toContain("<user_question>\nWhat is the filibuster?\n</user_question>");
  });

  it("tells the model the reader's situations and keeps only verified citations", async () => {
    const spy = mockResponses({
      stop_reason: "tool_use",
      content: [
        searchResult("https://www.senate.gov/about/powers-procedures/filibusters-cloture.htm"),
        toolCall("submit_briefing", sampleBriefing),
      ],
    });
    const response = await askRoute(
      askRequest(
        { question: "What is the filibuster?", language: "en", state: "", situations: "renter,bogus,parent,renter" },
        "10.0.0.9",
      ),
    );
    const { briefing } = await response.json();
    expect(briefing.for_you[0].source_ids).toEqual([1]);

    const params = spy.mock.calls[0][0] as unknown as { messages: { content: { type: string; text?: string }[] }[] };
    const prompt = params.messages[0].content.at(-1)?.text ?? "";
    expect(prompt).toContain("Reader's situations: renter (rents their home); parent (is a parent or caregiver)");
    expect(prompt).not.toContain("bogus");
  });

  it("does not expose the AI provider's reason in error responses", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = { type: "error", error: { type: "invalid_request_error", message: "max_tokens too large" } };
    vi.spyOn(Messages.prototype, "create").mockRejectedValue(
      new Anthropic.BadRequestError(400, body, "400 raw", new Headers()),
    );
    const response = await askRoute(askRequest({ question: "q", language: "en" }, "10.0.0.10"));
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain("max_tokens");
  });

  it("requires a question or a file", async () => {
    const response = await askRoute(askRequest({ question: "  ", language: "en" }, "10.0.0.2"));
    expect(response.status).toBe(400);
  });

  it("rejects unsupported languages", async () => {
    const response = await askRoute(askRequest({ question: "Hi", language: "fr" }, "10.0.0.3"));
    expect(response.status).toBe(400);
  });

  it("sends an uploaded PDF to Claude as a document, and never offers to publish it", async () => {
    const spy = mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_briefing", sampleBriefing)] });
    const pdf = new File(["%PDF-1.7 fake"], "bill.pdf", { type: "application/pdf" });
    const response = await askRoute(askRequest({ question: "", language: "en", file: pdf }, "10.0.0.4"));
    expect(response.status).toBe(200);
    expect((await response.json()).publishToken).toBeNull();
    const params = spy.mock.calls[0][0] as unknown as { messages: { content: { type: string; title?: string }[] }[] };
    expect(params.messages[0].content[0]).toMatchObject({ type: "document", title: "bill.pdf" });
  });

  it("keeps clauses worth a second look only for uploaded documents", async () => {
    const watch = { kind: "automatic", title: "Renews every year", explanation: "Unless you cancel.", quote: "shall renew" };
    const withWatch = { ...sampleBriefing, watch_outs: [watch] };
    mockResponses(
      { stop_reason: "tool_use", content: [toolCall("submit_briefing", withWatch)] },
      { stop_reason: "tool_use", content: [toolCall("submit_briefing", withWatch)] },
    );
    const pdf = new File(["%PDF-1.7 fake"], "lease.pdf", { type: "application/pdf" });
    const fromDoc = await askRoute(askRequest({ question: "", language: "en", file: pdf }, "10.0.0.11"));
    expect((await fromDoc.json()).briefing.watch_outs).toEqual([watch]);
    const fromQuestion = await askRoute(askRequest({ question: "What is a lease?", language: "en" }, "10.0.0.12"));
    expect((await fromQuestion.json()).briefing.watch_outs).toEqual([]);
  });

  it("rate limits repeated requests from the same visitor", async () => {
    vi.spyOn(Messages.prototype, "create").mockResolvedValue({
      stop_reason: "tool_use",
      content: [toolCall("submit_briefing", sampleBriefing)],
    } as never);
    const statuses = [];
    for (let i = 0; i < 9; i++) {
      statuses.push((await askRoute(askRequest({ question: "q", language: "en" }, "10.0.0.5"))).status);
    }
    expect(statuses.slice(0, 8).every((s) => s === 200)).toBe(true);
    expect(statuses[8]).toBe(429);
  });
});

describe("POST /api/compare", () => {
  beforeEach(() => {
    resetProviderStateForTests();
    process.env.ANTHROPIC_API_KEY = "test-key";
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function compareRequest(fields: Record<string, string | Blob>, ip: string) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return new Request("http://localhost/api/compare", { method: "POST", body: form, headers: { "x-forwarded-for": ip } });
  }

  it("sends the older and newer versions in order and drops unverified citations", async () => {
    const spy = mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_comparison", sampleComparison)] });
    const older = new File(["%PDF-1.7 old"], "lease-2025.pdf", { type: "application/pdf" });
    const response = await compareRoute(
      compareRequest({ before: older, afterText: "Rent is $1,950 per month.", language: "en", situations: "renter" }, "10.3.0.1"),
    );
    expect(response.status).toBe(200);
    const { comparison } = await response.json();
    expect(comparison.changes).toHaveLength(2);
    expect(comparison.for_you[0].source_ids).toEqual([]);

    const params = spy.mock.calls[0][0] as unknown as { messages: { content: { type: string; text?: string; title?: string }[] }[] };
    const blocks = params.messages[0].content;
    expect(blocks[0].text).toContain("VERSION A (older)");
    expect(blocks[1]).toMatchObject({ type: "document", title: "lease-2025.pdf" });
    expect(blocks[2].text).toContain("VERSION B (newer)");
    expect(blocks[3]).toMatchObject({ type: "document", title: "Newer version" });
    expect(blocks[4].text).toContain("Reader's situations: renter");
  });

  it("needs both versions", async () => {
    const response = await compareRoute(compareRequest({ beforeText: "Old text", language: "en" }, "10.3.0.2"));
    expect(response.status).toBe(400);
  });

  it("shows no changes when the files are not versions of the same document", async () => {
    mockResponses({
      stop_reason: "tool_use",
      content: [toolCall("submit_comparison", { ...sampleComparison, same_document: false, mismatch_note: "Different documents." })],
    });
    const response = await compareRoute(compareRequest({ beforeText: "A lease", afterText: "A recipe", language: "en" }, "10.3.0.3"));
    expect((await response.json()).comparison.changes).toEqual([]);
  });
});

describe("POST /api/bill", () => {
  beforeEach(() => {
    resetProviderStateForTests();
    process.env.ANTHROPIC_API_KEY = "test-key";
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const billRequest = (body: unknown, ip: string) =>
    new Request("http://localhost/api/bill", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
    });

  it("returns the bill with its timeline in order and only a searched official link", async () => {
    const spy = mockResponses({
      stop_reason: "tool_use",
      content: [
        searchResult("https://www.congress.gov/bill/119th-congress/house-bill/1234"),
        toolCall("submit_bill_status", sampleBill),
      ],
    });
    const response = await billRoute(billRequest({ query: "HR 1234", language: "en", state: "CA" }, "10.4.0.1"));
    expect(response.status).toBe(200);
    const { bill } = await response.json();
    expect(bill.timeline.map((e: { date: string }) => e.date)).toEqual(["2026-02-20", "2026-03-01"]);
    expect(bill.official_url).toBe(sampleBill.official_url);
    expect(bill.sources).toHaveLength(1);
    const params = spy.mock.calls[0][0] as unknown as { messages: { content: string }[] };
    expect(params.messages[0].content).toContain("<bill_request>\nHR 1234\n</bill_request>");
  });

  it("drops an official link the search never returned", async () => {
    mockResponses({ stop_reason: "tool_use", content: [toolCall("submit_bill_status", sampleBill)] });
    const { bill } = await (await billRoute(billRequest({ query: "HR 1234", language: "en" }, "10.4.0.2"))).json();
    expect(bill.official_url).toBe("");
    expect(bill.sources).toEqual([]);
  });

  it("rejects an empty request", async () => {
    expect((await billRoute(billRequest({ query: " ", language: "en" }, "10.4.0.3"))).status).toBe(400);
  });
});

describe("POST /api/charges", () => {
  beforeEach(() => {
    resetProviderStateForTests();
    process.env.ANTHROPIC_API_KEY = "test-key";
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const chargeRequest = (fields: Record<string, string | Blob>, ip: string) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return new Request("http://localhost/api/charges", { method: "POST", body: form, headers: { "x-forwarded-for": ip } });
  };

  it("sends the bill with privacy rules, and keeps only verified citations and links", async () => {
    const spy = mockResponses({
      stop_reason: "tool_use",
      content: [searchResult("https://www.example.gov/water-rates"), toolCall("submit_charge_report", sampleCharges)],
    });
    const bill = new File(["%PDF-1.7 water"], "water-bill.pdf", { type: "application/pdf" });
    const response = await chargesRoute(
      chargeRequest({ file: bill, note: "It went up $40", language: "en", state: "CA" }, "10.5.0.1"),
    );
    expect(response.status).toBe(200);
    const { report } = await response.json();
    expect(report.line_items[0].source_ids).toEqual([1]);
    expect(report.who_decides[0].url).toBe("");

    const params = spy.mock.calls[0][0] as unknown as { messages: { content: { type: string; text?: string; title?: string }[] }[] };
    const [document, request] = params.messages[0].content;
    expect(document).toMatchObject({ type: "document", title: "water-bill.pdf" });
    expect(request.text).toContain("never repeat the person's name, street address, account number");
    expect(request.text).toContain("<reader_note>\nIt went up $40\n</reader_note>");
  });

  it("needs a bill", async () => {
    expect((await chargesRoute(chargeRequest({ note: "hi", language: "en" }, "10.5.0.2"))).status).toBe(400);
  });
});
