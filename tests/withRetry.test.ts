import { strict as assert } from "assert";
import { YandexApi } from "../pro/src/yandexApi";
import { withRetryOn429, withRetryOnStatusCodes } from "../src/misc";

const makeHttpError = (status: number, message = `HTTP ${status}`) => {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
};

describe("HTTP 429 exponential backoff retry (withRetryOn429)", () => {
  it("returns immediately on first success without sleeping", async () => {
    const delays: number[] = [];
    let calls = 0;
    const res = await withRetryOn429(
      async () => {
        calls += 1;
        return "ok";
      },
      5,
      1000,
      30000,
      async (ms) => {
        delays.push(ms);
      }
    );
    assert.equal(res, "ok");
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
  });

  it("retries on status 429 with exponential backoff until succeeding", async () => {
    const delays: number[] = [];
    let calls = 0;
    const res = await withRetryOn429(
      async () => {
        calls += 1;
        if (calls <= 3) {
          throw makeHttpError(429, "Invalid response: 429 Too Many Requests");
        }
        return "recovered";
      },
      5,
      1000,
      30000,
      async (ms) => {
        delays.push(ms);
      }
    );
    assert.equal(res, "recovered");
    assert.equal(calls, 4);
    assert.deepEqual(delays, [1000, 2000, 4000]);
  });

  it("caps retry delay at maxDelayMs", async () => {
    const delays: number[] = [];
    let calls = 0;
    const res = await withRetryOn429(
      async () => {
        calls += 1;
        if (calls <= 4) {
          throw makeHttpError(429);
        }
        return 42;
      },
      5,
      10000,
      30000,
      async (ms) => {
        delays.push(ms);
      }
    );
    assert.equal(res, 42);
    assert.deepEqual(delays, [10000, 20000, 30000, 30000]);
  });

  it("exhausts max retries and rethrows the 429 error", async () => {
    const delays: number[] = [];
    let calls = 0;
    await assert.rejects(
      withRetryOn429(
        async () => {
          calls += 1;
          throw makeHttpError(429, "persistent 429");
        },
        5,
        1000,
        30000,
        async (ms) => {
          delays.push(ms);
        }
      ),
      (err: unknown) =>
        (err as { status?: number; message?: string })?.status === 429 &&
        (err as { status?: number; message?: string })?.message ===
          "persistent 429"
    );
    assert.equal(calls, 6); // 1 initial attempt + 5 retries
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000]);
  });

  it("does not retry non-429 HTTP errors", async () => {
    for (const status of [400, 401, 403, 404, 425, 500, 503]) {
      const delays: number[] = [];
      let calls = 0;
      await assert.rejects(
        withRetryOn429(
          async () => {
            calls += 1;
            throw makeHttpError(status);
          },
          5,
          1000,
          30000,
          async (ms) => {
            delays.push(ms);
          }
        ),
        (err: unknown) => (err as { status?: number })?.status === status
      );
      assert.equal(calls, 1);
      assert.deepEqual(delays, []);
    }
  });

  it("retries both 425 and 429 when configured via withRetryOnStatusCodes", async () => {
    const delays: number[] = [];
    let calls = 0;
    const res = await withRetryOnStatusCodes(
      async () => {
        calls += 1;
        if (calls === 1) {
          throw makeHttpError(425, "Invalid response: 425 TOO EARLY");
        }
        if (calls === 2) {
          throw makeHttpError(429, "Invalid response: 429 Too Many Requests");
        }
        if (calls === 3) {
          throw makeHttpError(425, "Invalid response: 425 Too Early");
        }
        return "post-processing-complete";
      },
      [425, 429],
      5,
      1000,
      30000,
      async (ms) => {
        delays.push(ms);
      }
    );
    assert.equal(res, "post-processing-complete");
    assert.equal(calls, 4);
    assert.deepEqual(delays, [1000, 2000, 4000]);
  });

  it("safely rethrows null or primitive rejections without TypeError", async () => {
    for (const thrown of [null, undefined, "plain string error"]) {
      await assert.rejects(
        async () => {
          await withRetryOn429(
            async () => {
              throw thrown;
            },
            3,
            10,
            100,
            async () => assert.fail("should not sleep")
          );
        },
        (err: unknown) => err === thrown
      );
    }
  });

  it("propagates status=429 from YandexApi so retry logic catches rate limits", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return new Response(
          JSON.stringify({
            error: "TooManyRequestsError",
            description: "Too Many Requests",
          }),
          { status: 429 }
        );
      }
      return new Response(JSON.stringify({ name: "vault", type: "dir" }), {
        status: 200,
      });
    }) as typeof fetch;

    try {
      const api = new YandexApi("dummy-token");
      const delays: number[] = [];
      const res = await withRetryOn429(
        async () => await api.diskResources("app:/vault"),
        3,
        500,
        5000,
        async (ms) => {
          delays.push(ms);
        }
      );
      assert.equal(res.name, "vault");
      assert.equal(fetchCalls, 2);
      assert.deepEqual(delays, [500]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
