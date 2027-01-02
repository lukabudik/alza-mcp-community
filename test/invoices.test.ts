import { afterEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MobileAccount } from "../src/domain/mobile-account.js";
import { MobileApi } from "../src/infra/mobile-api.js";
import { createAdvancedTools } from "../src/tools/advanced.js";
import type { ToolDeps, ToolResult } from "../src/tools/types.js";

// Keep unit tests deterministic: never auto-load a real stored OAuth token.
process.env.ALZA_TOKEN_FILE = "none";

// All ids, numbers and amounts below are made up; the shapes follow the live capture
// in docs/live-evidence/invoices-isdoc-2027-01-02.md.
const UID = "100000001";
const DOC = "1000000001";
const REQUEST_ID = "00000000-0000-4000-8000-000000000001";
const PDF_HREF = `https://pdf.alza.cz:443/${DOC}/TESTHASH`;
const ISDOC = Buffer.from('<?xml version="1.0" encoding="utf-8"?>\n<Invoice xmlns="http://isdoc.cz/namespace/2013" version="6.0.2"><ID>4000000001</ID><Note>Příliš žluťoučký kůň</Note></Invoice>');
const PDF = Buffer.from("%PDF-1.7\n\u00ff\u00fe", "latin1");

type Seen = { url: URL; method: string; body: string | null };
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function stubFetch(handler: (req: Seen) => Response): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
    const req = { url: new URL(String(input)), method: init?.method ?? "GET", body: init?.body == null ? null : String(init.body) };
    seen.push(req);
    return handler(req);
  }) as typeof fetch);
  return seen;
}

const makeApi = () => new MobileApi({ visitorId: "visitor-test", baseUrl: "https://test.alza.invalid" });
const makeAccount = () => new MobileAccount(makeApi());

const listEnvelope = {
  self: { appLink: "userInvoiceFilterResult" },
  paging: { limit: 10, size: 12, previous: null, next: { href: "https://webapi.alza.cz/next" } },
  value: [
    {
      onDetailClick: { name: "1000 000 001", appLink: "orderDetail" },
      downloadAction: { href: `https://webapi.alza.cz/api/users/${UID}/v1/invoices/download/options?country=cz&documentIds=${DOC}`, name: "Faktura 4000000001" },
      invoicePhase: 3,
      createdDate: "2026-11-30T23:30:00.00Z",
      dueDate: "2026-12-15T12:00:00Z",
      variableSymbol: "1500000001",
      price: "100 Kč",
      priceWithVat: "121 Kč",
      priceToPay: "0 Kč",
    },
    { onDetailClick: null, downloadAction: null },
  ],
};

const options = (names: string[]) => ({
  title: "Vyberte formát pro stažení",
  downloadOptions: names.map((name) => ({
    onActionClick: name === "PDF" ? { name, href: PDF_HREF, appLink: "documentAttachment" } : { name, href: "https://webapi.alza.cz/ignored", form: { method: "POST" } },
  })),
});

/** Alza's download flow: options, the ISDOC request, then the attachment answers in order. */
function stubDownload(opts: { formats?: string[]; attachment?: Array<() => Response>; requestId?: unknown; pdf?: () => Response }): Seen[] {
  const answers = [...(opts.attachment ?? [])];
  return stubFetch(({ url, method }) => {
    if (url.pathname.endsWith("/download/options")) return json(options(opts.formats ?? ["PDF", "ISDOC"]));
    if (url.pathname.endsWith("/download/requests") && method === "POST") return json({ requestId: "requestId" in opts ? opts.requestId : REQUEST_ID }, 202);
    if (url.pathname.startsWith("/api/invoices/v1/attachment/")) return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    if (url.hostname === "pdf.alza.cz") return (opts.pdf ?? (() => new Response(PDF, { headers: { "content-type": "application/pdf" } })))();
    throw new Error(`unexpected request ${method} ${url.href}`);
  });
}

const isdocResponse = (disposition = "attachment; filename=4000000001.isdoc; filename*=UTF-8''4000000001.isdoc") => () =>
  new Response(ISDOC, { headers: { "content-type": "application/octet-stream", "content-disposition": disposition } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("OR13 invoice_list", () => {
  it("sends the filter codes of the web page and lifts document_id from the download link", async () => {
    const seen = stubFetch(() => json(listEnvelope));
    const out = (await makeAccount().invoiceList({ user_id: UID, type: "credit_note", period: "previous_year", limit: 20, offset: 40 })) as { value: Array<Record<string, unknown>>; paging: unknown };
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("GET");
    expect(seen[0]!.url.origin + seen[0]!.url.pathname).toBe(`https://webapi.alza.cz/api/users/${UID}/v1/invoices/result`);
    expect(Object.fromEntries(seen[0]!.url.searchParams)).toEqual({ filterTypes: "2", periods: "4", country: "CZ", productFilterType: "0", limit: "20", offset: "40" });
    expect(out.value[0]).toMatchObject({ document_id: DOC, document_name: "Faktura 4000000001", variableSymbol: "1500000001" });
    expect(out.value[1]).toMatchObject({ document_id: null, document_name: null });
    expect(out.paging).toEqual(listEnvelope.paging);
  });

  it("defaults to every document, first ten", async () => {
    const seen = stubFetch(() => json({ value: [] }));
    await makeAccount().invoiceList({ user_id: UID });
    expect(Object.fromEntries(seen[0]!.url.searchParams)).toMatchObject({ filterTypes: "0", periods: "0", limit: "10", offset: "0" });
  });

  it("rejects bad arguments before any request", async () => {
    const seen = stubFetch(() => json({}));
    const account = makeAccount();
    await expect(account.invoiceList({})).rejects.toThrow(/user_id/);
    await expect(account.invoiceList({ user_id: UID, type: "nope" as never })).rejects.toThrow(/type must be/);
    await expect(account.invoiceList({ user_id: UID, period: "nope" as never })).rejects.toThrow(/period must be/);
    await expect(account.invoiceList({ user_id: UID, limit: 0 })).rejects.toThrow(/limit/);
    await expect(account.invoiceList({ user_id: UID, offset: -1 })).rejects.toThrow(/offset/);
    expect(seen).toHaveLength(0);
  });
});

describe("OR14/OR15 invoice_download", () => {
  it("requests the ISDOC file, waits until it is generated and returns the exact bytes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const seen = stubDownload({
      attachment: [() => json({ status: 404 }, 404), () => json({ status: 404 }, 404), isdocResponse()],
    });
    const pending = makeAccount().invoiceDownload({ user_id: UID, document_id: DOC, format: "isdoc" });
    await vi.advanceTimersByTimeAsync(5_000);
    const out = (await pending) as Record<string, unknown>;

    const post = seen.filter((r) => r.method === "POST");
    expect(post).toHaveLength(1);
    expect(JSON.parse(post[0]!.body!)).toEqual({ documentIds: [DOC] });
    const polls = seen.filter((r) => r.url.pathname.includes("/attachment/"));
    expect(polls).toHaveLength(3);
    expect(polls[0]!.url.href).toBe(`https://webapi.alza.cz/api/invoices/v1/attachment/${REQUEST_ID}`);
    expect(out).toMatchObject({ document_id: DOC, format: "isdoc", fileName: "4000000001.isdoc", byteLength: ISDOC.length, text: null });
    expect(Buffer.from(String(out.base64), "base64").equals(ISDOC)).toBe(true);
  });

  it("gives up when the file is never generated, and fails at once on other statuses", async () => {
    stubDownload({ attachment: [() => new Response("", { status: 404 })] });
    await expect(makeApi().downloadInvoiceFile(REQUEST_ID, { timeoutMs: 30, intervalMs: 5 })).rejects.toThrow(/has not finished generating/);

    const seen = stubDownload({ attachment: [() => new Response("no", { status: 403 })] });
    await expect(makeAccount().invoiceDownload({ user_id: UID, document_id: DOC, format: "isdoc" })).rejects.toThrow(/403/);
    expect(seen.filter((r) => r.url.pathname.includes("/attachment/"))).toHaveLength(1);
  });

  it("refuses an HTML page in place of the file", async () => {
    const html = () => new Response("<!DOCTYPE html><html><body>Přihlášení</body></html>", { headers: { "content-type": "text/html" } });
    stubDownload({ attachment: [html], pdf: html });
    await expect(makeAccount().invoiceDownload({ user_id: UID, document_id: DOC, format: "isdoc" })).rejects.toThrow(/did not return an ISDOC/);
    await expect(makeAccount().invoiceDownload({ user_id: UID, document_id: DOC, format: "pdf" })).rejects.toThrow(/did not return a PDF/);
  });

  it("does not build an attachment URL from an unexpected requestId", async () => {
    for (const requestId of [undefined, 7, "../../users/1"]) {
      const seen = stubDownload({ requestId, attachment: [isdocResponse()] });
      await expect(makeAccount().invoiceDownload({ user_id: UID, document_id: DOC, format: "isdoc" })).rejects.toThrow(/requestId/);
      expect(seen.some((r) => r.url.pathname.includes("/attachment/"))).toBe(false);
    }
  });

  it("downloads the PDF from its direct link without requesting a file", async () => {
    const seen = stubDownload({});
    const out = (await makeAccount().invoiceDownload({ user_id: UID, document_id: DOC, format: "pdf" })) as Record<string, unknown>;
    expect(seen.some((r) => r.method === "POST")).toBe(false);
    expect(out).toMatchObject({ document_id: DOC, format: "pdf", contentType: "application/pdf", fileName: null });
    expect(Buffer.from(String(out.base64), "base64").equals(PDF)).toBe(true);
  });

  it("names the available formats when the requested one is missing", async () => {
    const seen = stubDownload({ formats: ["PDF"] });
    await expect(makeAccount().invoiceDownload({ user_id: UID, document_id: DOC, format: "isdoc" })).rejects.toThrow(/as ISDOC \(available: PDF\)/);
    expect(seen).toHaveLength(1);
  });

  it("rejects bad arguments before any request", async () => {
    const seen = stubFetch(() => json({}));
    const account = makeAccount();
    await expect(account.invoiceDownload({ document_id: DOC, format: "pdf" })).rejects.toThrow(/user_id/);
    await expect(account.invoiceDownload({ user_id: UID, document_id: "1&x=2", format: "pdf" })).rejects.toThrow(/document_id/);
    await expect(account.invoiceDownload({ user_id: UID, document_id: DOC, format: "xml" as never })).rejects.toThrow(/format must be/);
    expect(seen).toHaveLength(0);
  });
});

describe("Content-Disposition file names", () => {
  const nameFor = async (disposition: string) => {
    stubDownload({ attachment: [isdocResponse(disposition)] });
    return (await makeApi().downloadInvoiceFile(REQUEST_ID)).fileName;
  };

  it("prefers filename*, accepts quotes, and never returns a path", async () => {
    expect(await nameFor("attachment; filename=a.isdoc; filename*=UTF-8''p%C5%99%C3%ADloha.isdoc")).toBe("příloha.isdoc");
    expect(await nameFor('attachment; filename="with space.isdoc"')).toBe("with space.isdoc");
    expect(await nameFor("attachment; filename*=UTF-8''..%2F..%5Cevil.isdoc")).toBe(".._.._evil.isdoc");
    expect(await nameFor("attachment; filename=a.isdoc; filename*=UTF-8''%E0%A4%A")).toBe("a.isdoc");
    expect(await nameFor('attachment; filename=".."')).toBeNull();
    expect(await nameFor("attachment")).toBeNull();
  });
});

describe("invoice tools over MCP", () => {
  async function connect() {
    const server = new McpServer({ name: "invoices-test", version: "0" });
    const wrap = async (_name: string, fn: () => Promise<ToolResult>): Promise<ToolResult> => fn();
    for (const tool of createAdvancedTools({ mobileAccount: makeAccount() } as unknown as ToolDeps)) tool.register(server, wrap);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "invoices-test", version: "0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      close: () => client.close(),
      async call(name: string, args: Record<string, unknown>) {
        const res = await client.callTool({ name, arguments: args });
        return { text: (res.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n"), structured: res.structuredContent as Record<string, unknown>, isError: res.isError === true };
      },
    };
  }

  it("invoice_list shows ids, Czech calendar days and whether more follow", async () => {
    stubFetch(() => json(listEnvelope));
    const mcp = await connect();
    try {
      const out = await mcp.call("invoice_list", { user_id: UID });
      expect(out.isError).toBe(false);
      expect(out.text).toContain("# Alza invoices (2 of 12)");
      // 23:30 UTC on 30 November is already 1 December in Prague.
      expect(out.text).toContain(`[${DOC}] Faktura 4000000001 — order 1000 000 001 · issued 2026-12-01 · due 2026-12-15 · VS 1500000001 · 121 Kč incl. VAT · to pay 0 Kč`);
      expect(out.text).toContain("[no download]");
      expect(out.text).toContain("More documents follow");
      expect(out.structured.value).toHaveLength(2);
    } finally { await mcp.close(); }
  });

  it("invoice_download keeps the file out of the text channel", async () => {
    stubDownload({ attachment: [isdocResponse()] });
    const mcp = await connect();
    try {
      const out = await mcp.call("invoice_download", { user_id: UID, document_id: DOC, format: "isdoc" });
      expect(out.isError).toBe(false);
      expect(out.text).toContain("file name: 4000000001.isdoc");
      expect(out.text).not.toContain(String(out.structured.base64).slice(0, 40));
      expect(Buffer.from(String(out.structured.base64), "base64").equals(ISDOC)).toBe(true);
    } finally { await mcp.close(); }
  });
});
