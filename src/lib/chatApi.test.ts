import { afterEach, describe, expect, it, vi } from "vitest";
import handler from "../../api/chat.js";

type Handler = typeof handler;

function mockRes() {
  const res = {
    statusCode: 0,
    body: {} as Record<string, unknown>,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: Record<string, unknown>) {
      res.body = body;
    },
  };
  return res;
}

function mockReq(overrides: Record<string, unknown> = {}) {
  return {
    method: "POST",
    headers: { authorization: "Bearer token-user-tes" },
    body: { messages: [{ role: "user", content: "Halo" }] },
    ...overrides,
  } as unknown as Parameters<Handler>[0];
}

describe("POST /api/chat", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllEnvs();
  });

  it("tanpa NVIDIA_API_KEY: 503 dengan pesan jelas, bukan crash", async () => {
    delete process.env.NVIDIA_API_KEY;
    const req = mockReq();
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(503);
    expect(String(res.body.error)).toContain("NVIDIA_API_KEY");
  });

  it("metode bukan POST ditolak", async () => {
    process.env.NVIDIA_API_KEY = "kunci-tes";
    const req = mockReq({ method: "GET" });
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(405);
  });

  it("tanpa token login: 401", async () => {
    process.env.NVIDIA_API_KEY = "kunci-tes";
    const req = mockReq({ headers: {} });
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(401);
    expect(String(res.body.error)).toContain("login");
  });

  it("body tanpa pesan: 400", async () => {
    process.env.NVIDIA_API_KEY = "kunci-tes";
    const req = mockReq({ body: {} });
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(400);
  });
});
