// @ts-ignore
import "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import http from "http";
import cloneDeep from "lodash/cloneDeep";
import { messyConfigToNormal, normalConfigToMessy } from "../src/configPersist";
import {
  DEFAULT_S3_CONFIG,
  FakeFsS3,
  buildS3Credentials,
} from "../src/fsS3";
import { exportQrCodeUri, importQrCodeUri, parseUriByHand } from "../src/importExport";
import { DEFAULT_SETTINGS } from "../src/main";

describe("S3 optional STS Session Token support (#948)", () => {
  it("omits sessionToken when empty/whitespace and trims non-empty tokens", () => {
    const base = {
      ...DEFAULT_S3_CONFIG,
      s3AccessKeyID: "ASIAEXAMPLEKEY",
      s3SecretAccessKey: "secret-key",
    };

    const cUndef = buildS3Credentials({ ...base, s3SessionToken: undefined });
    assert.deepEqual(cUndef, {
      accessKeyId: "ASIAEXAMPLEKEY",
      secretAccessKey: "secret-key",
    });
    assert.equal("sessionToken" in cUndef, false);

    const cBlank = buildS3Credentials({ ...base, s3SessionToken: "   " });
    assert.equal("sessionToken" in cBlank, false);

    const cSts = buildS3Credentials({
      ...base,
      s3SessionToken: "  FwoGZXIvYXdzEJr//test-sts==  ",
    });
    assert.deepEqual(cSts, {
      accessKeyId: "ASIAEXAMPLEKEY",
      secretAccessKey: "secret-key",
      sessionToken: "FwoGZXIvYXdzEJr//test-sts==",
    });
  });

  it("signs and sends x-amz-security-token over SigV4 only when s3SessionToken is configured", async () => {
    const capturedHeaders: http.IncomingHttpHeaders[] = [];

    const server = http.createServer((req, res) => {
      capturedHeaders.push(req.headers);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/xml");
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>test-bucket</Name>
  <IsTruncated>false</IsTruncated>
</ListBucketResult>`);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      // 1. Without session token: no x-amz-security-token header
      const fsPermanent = new FakeFsS3({
        ...DEFAULT_S3_CONFIG,
        s3Endpoint: `http://127.0.0.1:${port}`,
        s3Region: "us-east-1",
        s3AccessKeyID: "AKIAIOSFODNN7EXAMPLE",
        s3SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        s3SessionToken: "",
        s3BucketName: "test-bucket",
        forcePathStyle: true,
        bypassCorsLocally: true,
      });
      await fsPermanent.walk();
      assert.equal(capturedHeaders.length, 1);
      assert.equal(capturedHeaders[0]["x-amz-security-token"], undefined);
      assert.ok(
        !String(capturedHeaders[0]["authorization"]).includes(
          "x-amz-security-token"
        )
      );

      // 2. With STS session token: x-amz-security-token sent and included in SigV4 SignedHeaders
      const stsToken = "FwoGZXIvYXdzEJr//sts-temp-token-value==";
      const fsTemp = new FakeFsS3({
        ...DEFAULT_S3_CONFIG,
        s3Endpoint: `http://127.0.0.1:${port}`,
        s3Region: "us-east-1",
        s3AccessKeyID: "ASIAIOSFODNN7EXAMPLE",
        s3SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        s3SessionToken: ` ${stsToken} `,
        s3BucketName: "test-bucket",
        forcePathStyle: true,
        bypassCorsLocally: true,
      });
      await fsTemp.walk();
      assert.equal(capturedHeaders.length, 2);
      assert.equal(capturedHeaders[1]["x-amz-security-token"], stsToken);
      assert.ok(
        String(capturedHeaders[1]["authorization"]).includes(
          "x-amz-security-token"
        ),
        "SigV4 SignedHeaders must include x-amz-security-token"
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preserves s3SessionToken across config obfuscation and S3 QR/URI export-import", async () => {
    const s = cloneDeep(DEFAULT_SETTINGS);
    s.s3.s3Endpoint = "https://s3.us-east-1.amazonaws.com";
    s.s3.s3Region = "us-east-1";
    s.s3.s3AccessKeyID = "ASIA123";
    s.s3.s3SecretAccessKey = "secret456";
    s.s3.s3SessionToken = "sts-token-789";
    s.s3.s3BucketName = "my-vault-bucket";

    const messy = normalConfigToMessy(s);
    const restored = messyConfigToNormal(messy)!;
    assert.equal(restored.s3.s3SessionToken, "sts-token-789");

    const { rawUri } = await exportQrCodeUri(s, "MyVault", "0.5.27", "s3");
    const parsedParams = parseUriByHand(rawUri);
    const imported = importQrCodeUri(parsedParams, "MyVault");
    assert.equal(imported.status, "ok");
    assert.equal(imported.result?.s3.s3SessionToken, "sts-token-789");
  });
});
