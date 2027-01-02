import "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import http from "http";
import cloneDeep from "lodash/cloneDeep";
import {
  DEFAULT_ONEDRIVEFULL_CONFIG,
  FakeFsOnedriveFull,
  setConfigBySuccessfullAuthInplace as setOnedriveFullAuthInplace,
} from "../pro/src/fsOnedriveFull";
import { OAUTH2_FORCE_EXPIRE_MILLISECONDS } from "../src/baseTypes";
import {
  DEFAULT_ONEDRIVE_CONFIG,
  FakeFsOnedrive,
  setConfigBySuccessfullAuthInplace as setOnedriveAuthInplace,
} from "../src/fsOnedrive";

describe("OneDrive & OneDriveFull OAuth token expiry and refresh lifecycle", () => {
  let server: http.Server;
  let baseUrl = "";
  let tokenRequestCount = 0;
  let respondHandler: (
    bodyParams: URLSearchParams,
    res: http.ServerResponse
  ) => void;

  beforeEach(async () => {
    tokenRequestCount = 0;
    respondHandler = (_params, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          token_type: "Bearer",
          expires_in: 3600,
          scope: "User.Read Files.ReadWrite offline_access",
          access_token: "unexpected-refresh-token",
          refresh_token: "unexpected-rotated-rt",
        })
      );
    };

    server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/oauth2/v2.0/token") {
        tokenRequestCount += 1;
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          respondHandler(new URLSearchParams(rawBody), res);
        });
        return;
      }
      res.statusCode = 404;
      res.end("Not Found");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("multiplies initial expires_in seconds by 1000 so fresh logins do not immediately fire a redundant token refresh", async () => {
    for (const variant of ["onedrive", "onedrivefull"] as const) {
      tokenRequestCount = 0;
      let saveCount = 0;
      const before = Date.now();

      if (variant === "onedrive") {
        const cfg = cloneDeep(DEFAULT_ONEDRIVE_CONFIG);
        cfg.clientID = "test-client-id";
        cfg.authority = baseUrl;

        await setOnedriveAuthInplace(
          cfg,
          {
            token_type: "Bearer",
            expires_in: 3600,
            scope: "User.Read Files.ReadWrite.AppFolder offline_access",
            access_token: "fresh-initial-at",
            refresh_token: "fresh-initial-rt",
          },
          async () => {
            saveCount += 1;
          }
        );

        const after = Date.now();
        assert.equal(saveCount, 1);
        assert.equal(cfg.accessTokenExpiresInSeconds, 3600);
        // 3600s * 1000 - 5min = 3,300,000 ms (~55 minutes in the future)
        assert.ok(
          cfg.accessTokenExpiresAtTime >= before + 3_300_000 &&
            cfg.accessTokenExpiresAtTime <= after + 3_300_000,
          `Expected ~55m future expiry, got delta=${cfg.accessTokenExpiresAtTime - before}`
        );

        const fsClient = new FakeFsOnedrive(cfg, "TestVault", async () => {
          saveCount += 1;
        });
        const token = await fsClient.authGetter.getAccessToken();
        assert.equal(token, "fresh-initial-at");
        assert.equal(
          tokenRequestCount,
          0,
          "Freshly issued accessToken must not trigger an immediate refresh call"
        );

        // Also handle string-encoded expires_in without JS string concatenation
        await setOnedriveAuthInplace(
          cfg,
          {
            token_type: "Bearer",
            expires_in: "3600" as unknown as number,
            scope: "User.Read Files.ReadWrite.AppFolder offline_access",
            access_token: "string-exp-at",
          },
          async () => {}
        );
        assert.equal(cfg.accessTokenExpiresInSeconds, 3600);
        assert.equal(
          cfg.refreshToken,
          "fresh-initial-rt",
          "Omitted refresh_token must preserve existing refreshToken"
        );
        assert.ok(
          cfg.accessTokenExpiresAtTime <= Date.now() + 3_600_000,
          "Numeric-string expires_in must not concatenate onto Date.now()"
        );
      } else {
        const cfg = cloneDeep(DEFAULT_ONEDRIVEFULL_CONFIG);
        cfg.clientID = "test-client-id";
        cfg.authority = baseUrl;

        await setOnedriveFullAuthInplace(
          cfg,
          {
            token_type: "Bearer",
            expires_in: 3600,
            scope: "User.Read Files.ReadWrite offline_access",
            access_token: "fresh-full-at",
            refresh_token: "fresh-full-rt",
          },
          async () => {
            saveCount += 1;
          }
        );

        const after = Date.now();
        assert.equal(saveCount, 1);
        assert.equal(cfg.accessTokenExpiresInSeconds, 3600);
        assert.ok(
          cfg.accessTokenExpiresAtTime >= before + 3_300_000 &&
            cfg.accessTokenExpiresAtTime <= after + 3_300_000
        );

        const fsClient = new FakeFsOnedriveFull(cfg, "TestVault", async () => {
          saveCount += 1;
        });
        const token = await fsClient.authGetter.getAccessToken();
        assert.equal(token, "fresh-full-at");
        assert.equal(tokenRequestCount, 0);
      }
    }
  });

  it("deduplicates concurrent token refreshes under single-use refresh_token rotation and rolls forward 80-day expiry", async () => {
    for (const variant of ["onedrive", "onedrivefull"] as const) {
      tokenRequestCount = 0;
      const redeemedRefreshTokens = new Set<string>();

      respondHandler = (params, res) => {
        const rt = params.get("refresh_token") ?? "";
        if (redeemedRefreshTokens.has(rt)) {
          res.statusCode = 400;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              error: "invalid_grant",
              error_description: "Refresh token already redeemed concurrently",
              error_codes: [70000],
              timestamp: "2027-01-02T00:00:00Z",
              trace_id: "trace-1",
              correlation_id: "corr-1",
            })
          );
          return;
        }
        redeemedRefreshTokens.add(rt);
        setTimeout(() => {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              token_type: "Bearer",
              expires_in: 3600,
              scope: "User.Read Files.ReadWrite offline_access",
              access_token: `rotated-at-${variant}`,
              refresh_token: `rotated-rt-${variant}`,
            })
          );
        }, 25);
      };

      let saveCount = 0;
      const staleDeleteDeadline = Date.now() + 1000;

      if (variant === "onedrive") {
        const cfg = cloneDeep(DEFAULT_ONEDRIVE_CONFIG);
        cfg.clientID = "test-client-id";
        cfg.authority = baseUrl;
        cfg.accessToken = "expired-at";
        cfg.refreshToken = "single-use-rt-1";
        cfg.accessTokenExpiresAtTime = Date.now() - 5000;
        cfg.credentialsShouldBeDeletedAtTime = staleDeleteDeadline;

        const clientA = new FakeFsOnedrive(cfg, "TestVault", async () => {
          saveCount += 1;
        });
        const clientB = new FakeFsOnedrive(cfg, "TestVault", async () => {
          saveCount += 1;
        });

        const beforeRefresh = Date.now();
        const results = await Promise.all([
          clientA.authGetter.getAccessToken(),
          clientA.authGetter.getAccessToken(),
          clientA.authGetter.getAccessToken(),
          clientA.authGetter.getAccessToken(),
          clientB.authGetter.getAccessToken(),
        ]);

        assert.deepEqual(
          results,
          Array(5).fill("rotated-at-onedrive"),
          "All 5 concurrent workers must receive the single refreshed access token"
        );
        assert.equal(
          tokenRequestCount,
          1,
          "Concurrent expired getAccessToken() calls must share a single refresh request"
        );
        assert.equal(saveCount, 1);
        assert.equal(cfg.refreshToken, "rotated-rt-onedrive");
        assert.ok(cfg.accessTokenExpiresAtTime >= beforeRefresh + 3_470_000);
        assert.ok(
          (cfg.credentialsShouldBeDeletedAtTime ?? 0) >=
            beforeRefresh + OAUTH2_FORCE_EXPIRE_MILLISECONDS,
          "Successful refresh must roll forward credentialsShouldBeDeletedAtTime"
        );
      } else {
        const cfg = cloneDeep(DEFAULT_ONEDRIVEFULL_CONFIG);
        cfg.clientID = "test-client-id";
        cfg.authority = baseUrl;
        cfg.accessToken = "expired-full-at";
        cfg.refreshToken = "single-use-full-rt-1";
        cfg.accessTokenExpiresAtTime = Date.now() - 5000;
        cfg.credentialsShouldBeDeletedAtTime = staleDeleteDeadline;

        const client = new FakeFsOnedriveFull(cfg, "TestVault", async () => {
          saveCount += 1;
        });
        const beforeRefresh = Date.now();
        const results = await Promise.all(
          Array.from({ length: 5 }, () => client.authGetter.getAccessToken())
        );

        assert.deepEqual(results, Array(5).fill("rotated-at-onedrivefull"));
        assert.equal(tokenRequestCount, 1);
        assert.equal(saveCount, 1);
        assert.equal(cfg.refreshToken, "rotated-rt-onedrivefull");
        assert.ok(
          (cfg.credentialsShouldBeDeletedAtTime ?? 0) >=
            beforeRefresh + OAUTH2_FORCE_EXPIRE_MILLISECONDS
        );
      }
    }
  });

  it("preserves stored credentials on empty/malformed refresh responses and recovers cleanly on subsequent retry", async () => {
    const cfg = cloneDeep(DEFAULT_ONEDRIVE_CONFIG);
    cfg.clientID = "test-client-id";
    cfg.authority = baseUrl;
    cfg.accessToken = "expired-at-keep";
    cfg.refreshToken = "precious-rt-keep";
    cfg.accessTokenExpiresAtTime = Date.now() - 1000;

    let saveCount = 0;
    const client = new FakeFsOnedrive(cfg, "TestVault", async () => {
      saveCount += 1;
    });

    // Simulate captive portal / truncated HTTP 200 empty body
    respondHandler = (_params, res) => {
      res.statusCode = 200;
      res.end("");
    };

    await assert.rejects(
      () => client.authGetter.getAccessToken(),
      /missing access_token/
    );
    assert.equal(cfg.accessToken, "expired-at-keep");
    assert.equal(cfg.refreshToken, "precious-rt-keep");
    assert.equal(saveCount, 0);

    // Next attempt succeeds and omits refresh_token; existing refreshToken must be preserved
    respondHandler = (_params, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          token_type: "Bearer",
          expires_in: 3600,
          scope: "User.Read Files.ReadWrite.AppFolder offline_access",
          access_token: "recovered-at",
        })
      );
    };

    const recovered = await client.authGetter.getAccessToken();
    assert.equal(recovered, "recovered-at");
    assert.equal(cfg.refreshToken, "precious-rt-keep");
    assert.equal(saveCount, 1);
  });
});
