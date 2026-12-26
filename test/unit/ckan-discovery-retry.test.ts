import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_BDYS_PACKAGE_ID, GNAF_PACKAGE_ID, discoverDataSources } from "../../src/download.js";

function packageResponse(admin: boolean): Response {
  return Response.json({
    success: true,
    result: {
      resources: [
        {
          name: admin ? "NOV26 Admin Boundaries GDA2020 Shapefile" : "NOV26 G-NAF GDA2020",
          format: "ZIP",
          url: `https://fixture.invalid/${admin ? "admin" : "gnaf"}_nov26.zip`,
        },
      ],
    },
  });
}

describe("CKAN discovery retry policy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function discoveryWithFailure(fail: (attempt: number) => Promise<Response>) {
    const attempts = { gnaf: 0, admin: 0 };
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchImpl: typeof fetch = async (input, options) => {
      if (String(input).includes(ADMIN_BDYS_PACKAGE_ID)) {
        attempts.admin++;
        return packageResponse(true);
      }
      expect(String(input)).toContain(GNAF_PACKAGE_ID);
      signals.push(options?.signal);
      return fail(++attempts.gnaf);
    };
    // Handle rejection before advancing fake timers.
    const outcome = discoverDataSources("2026.11", fetchImpl, "2026.11").catch(
      (error: unknown) => error,
    );
    return { attempts, signals, outcome };
  }

  it("recovers from 503 without repeating the successful package or reusing its deadline", async () => {
    const cancelled = vi.fn();
    const { attempts, signals, outcome } = discoveryWithFailure(async (attempt) =>
      attempt === 1
        ? new Response(new ReadableStream({ cancel: cancelled }), { status: 503 })
        : packageResponse(false),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toEqual({ gnaf: 1, admin: 1 });
    expect(cancelled).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject([
      { name: "G-NAF GDA2020" },
      { name: "Administrative Boundaries GDA2020" },
    ]);
    expect(attempts).toEqual({ gnaf: 2, admin: 1 });
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(signals[0]).not.toBe(signals[1]);
  });

  it.each([408, 429, 500, 502, 503, 504])(
    "limits HTTP %i to four attempts with bounded backoff",
    async (status) => {
      const { attempts, outcome } = discoveryWithFailure(
        async () => new Response(null, { status }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(attempts.gnaf).toBe(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(attempts.gnaf).toBe(3);
      await vi.advanceTimersByTimeAsync(4000);
      expect(await outcome).toBeInstanceOf(Error);
      expect(attempts).toEqual({ gnaf: 4, admin: 1 });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([400, 401, 403, 404, 410])("does not retry permanent HTTP %i", async (status) => {
    const { attempts, outcome } = discoveryWithFailure(async () => new Response(null, { status }));
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Error);
    expect(attempts).toEqual({ gnaf: 1, admin: 1 });
  });

  it.each([
    new DOMException("timed out", "TimeoutError"),
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    }),
  ])("retries transient transport failures: %s", async (failure) => {
    const { attempts, outcome } = discoveryWithFailure(async (attempt) => {
      if (attempt === 1) throw failure;
      return packageResponse(false);
    });
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Array);
    expect(attempts.gnaf).toBe(2);
  });

  it("stops if a transient error is followed by a permanent error", async () => {
    const { attempts, outcome } = discoveryWithFailure(
      async (attempt) => new Response(null, { status: attempt === 1 ? 503 : 403 }),
    );
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Error);
    expect(attempts.gnaf).toBe(2);
  });

  it("retries a connection reset while reading the metadata body", async () => {
    const { attempts, outcome } = discoveryWithFailure(async (attempt) =>
      attempt === 1
        ? new Response(
            new ReadableStream({
              start(controller) {
                controller.error(
                  new TypeError("terminated", {
                    cause: Object.assign(new Error("reset"), { code: "UND_ERR_SOCKET" }),
                  }),
                );
              },
            }),
          )
        : packageResponse(false),
    );
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Array);
    expect(attempts.gnaf).toBe(2);
  });

  it("does not retry certificate failures", async () => {
    const { attempts, outcome } = discoveryWithFailure(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" }),
      });
    });
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Error);
    expect(attempts.gnaf).toBe(1);
  });

  it.each([
    "not JSON",
    JSON.stringify({ success: false }),
    JSON.stringify({ success: true, result: { resources: {} } }),
  ])("does not retry invalid metadata: %s", async (body) => {
    const { attempts, outcome } = discoveryWithFailure(async () => new Response(body));
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Error);
    expect(attempts.gnaf).toBe(1);
  });
});
