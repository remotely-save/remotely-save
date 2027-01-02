import "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import http from "http";
import { DEFAULT_S3_CONFIG, FakeFsS3 } from "../src/fsS3";

describe("S3: remotePrefix normalization, synthesized folder deduplication, and SigV4 multipart headers", () => {
  it("normalizes S3 remotePrefix and deduplicates synthesized folders when directory markers follow child objects", async () => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
        assert.equal(u.searchParams.get("prefix"), "team/sub/");
        // Return child file BEFORE explicit directory marker (matches VersityGW + rclone order)
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>` +
            `<Contents><Key>team/sub/dirA/note.md</Key><LastModified>2027-01-02T00:00:00.000Z</LastModified><ETag>"e1"</ETag><Size>5</Size></Contents>` +
            `<Contents><Key>team/sub/dirA/</Key><LastModified>2027-01-02T00:00:00.000Z</LastModified><ETag>"e2"</ETag><Size>0</Size></Contents>` +
            `</ListBucketResult>`
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const addr = server.address() as { port: number };
    try {
      const fsS3 = new FakeFsS3({
        ...DEFAULT_S3_CONFIG,
        s3Endpoint: `http://127.0.0.1:${addr.port}`,
        s3Region: "us-east-1",
        s3AccessKeyID: "ak",
        s3SecretAccessKey: "sk",
        s3BucketName: "bkt",
        forcePathStyle: true,
        remotePrefix: "/team/sub",
      });
      const entities = await fsS3.walk();
      const dirAEntries = entities.filter((e) => e.key === "dirA/");
      assert.equal(
        dirAEntries.length,
        1,
        "dirA/ must not appear twice when both child object and directory marker exist"
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("preserves SigV4-signed Content-Type on body-less POST CreateMultipartUpload while keeping GET/HEAD body-less without Content-Type", async () => {
    let initiateContentType: string | undefined;
    let initiateAuthHeader: string | undefined;
    let headContentType: string | undefined;

    const server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      req.resume();
      req.on("end", () => {
        if (req.method === "POST" && u.searchParams.has("uploads")) {
          initiateContentType = req.headers["content-type"];
          initiateAuthHeader = req.headers["authorization"];
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>bkt</Bucket><Key>big.bin</Key><UploadId>u1</UploadId></InitiateMultipartUploadResult>`
          );
          return;
        }
        if (req.method === "PUT" && u.searchParams.has("partNumber")) {
          res.writeHead(200, { ETag: `"p-${u.searchParams.get("partNumber")}"` });
          res.end();
          return;
        }
        if (req.method === "POST" && u.searchParams.has("uploadId")) {
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>bkt</Bucket><Key>big.bin</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`
          );
          return;
        }
        if (req.method === "HEAD") {
          headContentType = req.headers["content-type"];
          res.writeHead(200, {
            "Last-Modified": "Sat, 02 Jan 2027 00:00:00 GMT",
            "Content-Length": String(6 * 1024 * 1024),
            ETag: '"done"',
          });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const addr = server.address() as { port: number };
    try {
      const fsS3 = new FakeFsS3({
        ...DEFAULT_S3_CONFIG,
        s3Endpoint: `http://127.0.0.1:${addr.port}`,
        s3Region: "us-east-1",
        s3AccessKeyID: "ak",
        s3SecretAccessKey: "sk",
        s3BucketName: "bkt",
        forcePathStyle: true,
        bypassCorsLocally: true,
      });
      async function* chunks() {
        yield new Uint8Array(5 * 1024 * 1024);
        yield new Uint8Array(1 * 1024 * 1024);
      }
      await fsS3.writeFileStream(
        "big.bin",
        chunks(),
        6 * 1024 * 1024,
        1700000000000,
        1700000000000
      );
      assert.ok(
        initiateAuthHeader?.includes("content-type"),
        "SigV4 SignedHeaders includes content-type on CreateMultipartUpload"
      );
      assert.equal(
        initiateContentType,
        "application/octet-stream",
        "ObsHttpHandler must not strip signed Content-Type on body-less POST ?uploads"
      );
      assert.equal(
        headContentType,
        undefined,
        "HEAD must never carry Content-Type"
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
