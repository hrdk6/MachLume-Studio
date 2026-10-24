import { afterEach, describe, expect, it } from "vitest";
import { corsHeaders, DESKTOP_ORIGIN, originRejected, withCors } from "../../api/_lib/http";

const req = (origin?: string) => new Request("https://roofline-lab.vercel.app/api/fleet", { headers: origin ? { origin } : {} });

describe("API origins", () => {
  afterEach(() => {
    delete process.env.APP_ORIGIN;
  });

  it("allows the website and the desktop app, and echoes only the caller's own origin", () => {
    process.env.APP_ORIGIN = "https://roofline-lab.vercel.app";
    expect(corsHeaders(req("https://roofline-lab.vercel.app"))["Access-Control-Allow-Origin"]).toBe("https://roofline-lab.vercel.app");
    expect(corsHeaders(req(DESKTOP_ORIGIN))["Access-Control-Allow-Origin"]).toBe(DESKTOP_ORIGIN);
    expect(corsHeaders(req("https://evil.example"))).toEqual({});
    expect(originRejected(req("https://evil.example"))).toBe(true);
    expect(originRejected(req(DESKTOP_ORIGIN))).toBe(false);
    // Non-browser clients send no Origin: not rejected (rate limiting applies instead).
    expect(originRejected(req())).toBe(false);
    const res = withCors(req(DESKTOP_ORIGIN), new Response("{}"));
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(DESKTOP_ORIGIN);
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it("is same-origin only when APP_ORIGIN is unset (local development)", () => {
    expect(corsHeaders(req(DESKTOP_ORIGIN))).toEqual({});
    expect(originRejected(req("https://evil.example"))).toBe(false);
  });
});
