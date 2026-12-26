import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createS3SyncProvider } from "./sync";

let server: Server, provider: ReturnType<typeof createS3SyncProvider>;
const transport = vi.fn(globalThis.fetch);
const objects = new Map<string, Buffer>();
const marker = "sync/.tau-conditional-write-v1";
let ignoreCondition = false;
const requests: {
  method: string;
  key: string;
  signed: boolean;
  condition?: string;
}[] = [];
const bytes = (value: string) => new TextEncoder().encode(value);
beforeEach(async () => {
  transport.mockClear();
  objects.clear();
  requests.length = 0;
  ignoreCondition = false;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ""));
    requests.push({
      method: req.method ?? "",
      key,
      signed: !!req.headers.authorization,
      condition: req.headers["if-none-match"] as string | undefined,
    });
    const fail = (status: number, code: string) => {
      res.writeHead(status, { "Content-Type": "application/xml" });
      res.end("<Error><Code>" + code + "</Code><Message>test</Message></Error>");
    };
    if (!req.headers.authorization) return fail(403, "AccessDenied");
    if (key.endsWith("denied") || url.searchParams.get("prefix")?.endsWith("denied"))
      return fail(403, "AccessDenied");
    if (key.endsWith("unsupported")) return fail(400, "NotImplemented");
    if (req.method === "GET" && url.searchParams.has("list-type")) {
      const prefix = url.searchParams.get("prefix") ?? "",
        offset = Number(url.searchParams.get("continuation-token") ?? 0);
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix)).sort();
      const selected = keys.slice(offset, offset + 1),
        more = offset + 1 < keys.length;
      res.setHeader("Content-Type", "application/xml");
      return res.end(
        "<ListBucketResult><IsTruncated>" +
          more +
          "</IsTruncated>" +
          (more ? "<NextContinuationToken>" + (offset + 1) + "</NextContinuationToken>" : "") +
          selected
            .map(
              key =>
                "<Contents><Key>" +
                key +
                "</Key><Size>" +
                objects.get(key)!.length +
                "</Size></Contents>"
            )
            .join("") +
          "</ListBucketResult>"
      );
    }
    if (req.method === "DELETE") {
      if (key.endsWith("/forbidden")) return fail(403, "AccessDenied");
      if (!objects.delete(key)) return fail(404, "NoSuchKey");
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "POST" && url.searchParams.has("delete")) {
      const chunks: Buffer[] = [];
      for await (const part of req) chunks.push(Buffer.from(part));
      const body = Buffer.concat(chunks);
      if (createHash("md5").update(body).digest("base64") !== req.headers["content-md5"])
        return fail(400, "BadDigest");
      const keys = [...body.toString().matchAll(/<Key>(.*?)<\/Key>/g)].map(match => match[1]);
      if (keys.includes("sync/forbidden")) return fail(403, "AccessDenied");
      res.setHeader("Content-Type", "application/xml");
      const results = keys.map(key => {
        if (key.endsWith("/foreign")) return "<Deleted><Key>outside</Key></Deleted>";
        const code = key.endsWith("/denied")
          ? "AccessDenied"
          : key.endsWith("/busy")
            ? "InternalError"
            : objects.delete(key)
              ? undefined
              : "NoSuchKey";
        return code
          ? "<Error><Key>" + key + "</Key><Code>" + code + "</Code></Error>"
          : "<Deleted><Key>" + key + "</Key></Deleted>";
      });
      return res.end("<DeleteResult>" + results.join("") + "</DeleteResult>");
    }
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (key === "sync/conflict" || (key === "sync/race" && !objects.has(key))) {
        if (key === "sync/race") objects.set(key, Buffer.from("winner"));
        return fail(409, "ConditionalRequestConflict");
      }
      if (key === "sync/busy") {
        res.setHeader("Retry-After", "1");
        return fail(503, "ServiceUnavailable");
      }
      if (key === "sync/clock-skew") {
        res.setHeader("Date", "Sat, 01 Jan 2000 00:00:00 GMT");
        res.setHeader("Retry-After", "Sat, 01 Jan 2000 00:03:30 GMT");
        return fail(503, "ServiceUnavailable");
      }
      if (!ignoreCondition && req.headers["if-none-match"] === "*" && objects.has(key))
        return fail(412, "PreconditionFailed");
      objects.set(key, Buffer.concat(chunks));
      res.setHeader("ETag", '"test"');
      return res.end();
    }
    const content = objects.get(key);
    if (!content) return fail(404, "NoSuchKey");
    res.setHeader("Content-Length", content.length);
    res.setHeader("ETag", '"test"');
    res.end(req.method === "HEAD" ? undefined : content);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  provider = openProvider("/sync");
});
function openProvider(pathPrefix: string) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server");
  return createS3SyncProvider(
    {
      endpoint: "http://127.0.0.1:" + address.port,
      bucket: "bucket",
      region: "test-region",
      accessKeyId: "test-only",
      secretAccessKey: "test-only",
      urlStyle: "path",
      pathPrefix,
    },
    transport
  );
}
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close(error => (error ? reject(error) : resolve()))
  );
});

it("私有桶读写均使用签名，普通覆盖不加条件头", async () => {
  expect(await provider.uploadFile("data", bytes("first"))).toBe(true);
  expect(new Headers(transport.mock.calls[0][1]?.headers).get("content-length")).toBe("5");
  expect(await provider.fileExists("data")).toBe(true);
  expect(new TextDecoder().decode(await provider.downloadFile("data"))).toBe("first");
  expect(await provider.uploadFile("data", bytes("second"))).toBe(true);
  expect(objects.get("sync/data")?.toString()).toBe("second");
  expect(
    requests.filter(item => item.method === "PUT").every(item => item.signed && !item.condition)
  ).toBe(true);
  expect(
    requests
      .filter(item => item.method === "GET" || item.method === "HEAD")
      .every(item => item.signed)
  ).toBe(true);
});
it("自定义端点的并发首写共用一次条件验证，业务冲突不覆盖已有对象", async () => {
  const result = await Promise.all(
    ["one", "two"].map(value => provider.createFileIfAbsent("head", bytes(value)))
  );
  expect(result.filter(Boolean)).toHaveLength(1);
  expect(["one", "two"]).toContain(objects.get("sync/head")?.toString());
  expect(objects.get(marker)).toEqual(Buffer.alloc(0));
  const puts = requests.filter(item => item.method === "PUT");
  expect(puts.every(item => item.condition === "*")).toBe(true);
  expect(puts.map(item => item.key)).toEqual([marker, marker, "sync/head", "sync/head"]);
  const probes = requests.filter(item => item.key === marker);
  expect(await provider.createFileIfAbsent("next", bytes("ok"))).toBe(true);
  expect(requests.filter(item => item.key === marker)).toEqual(probes);
});

it("端点忽略条件时拒绝所有等待的创建，已有业务对象不变", async () => {
  ignoreCondition = true;
  objects.set("sync/head", Buffer.from("original"));
  const writes = await Promise.allSettled(
    ["head", "other"].map(name => provider.createFileIfAbsent(name, bytes("new")))
  );
  expect(writes.map(write => write.status)).toEqual(["rejected", "rejected"]);
  expect(requests.some(item => item.method === "PUT" && item.key !== marker)).toBe(false);
  expect(objects.get("sync/head")?.toString()).toBe("original");
});

it("探测路径已有非空文件时不发起任何写入", async () => {
  ignoreCondition = true;
  objects.set(marker, Buffer.from("user data"));
  await expect(provider.createFileIfAbsent("head", bytes("new"))).rejects.toThrow();
  expect(requests.some(item => item.method === "PUT")).toBe(false);
  expect(objects.get(marker)?.toString()).toBe("user data");
});

it("自定义同步目录含上级路径时，验证与业务请求都不能发出", async () => {
  const create = async () => openProvider("a/../../b").createFileIfAbsent("head", bytes("new"));
  await expect(create()).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
});

it("本机时钟与服务端不一致时，HTTP 日期按服务端时间计算退避", async () => {
  await expect(provider.createFileIfAbsent("clock-skew", bytes("new"))).rejects.toThrow(
    /^REPLICA_HTTP_503(?:: Invalid response)?: Retry-After=210$/
  );
});

it("业务 409 仅带条件重试，后继冲突保留赢家，持续冲突明确报错", async () => {
  expect(await provider.createFileIfAbsent("race", bytes("new"))).toBe(false);
  expect(objects.get("sync/race")?.toString()).toBe("winner");
  const race = requests.filter(item => item.key === "sync/race" && item.method === "PUT");
  expect(race.length).toBeGreaterThan(1);
  await expect(provider.createFileIfAbsent("conflict", bytes("new"))).rejects.toThrow(
    /^REPLICA_HTTP_409$/
  );
  expect(requests.filter(item => item.method === "PUT").every(item => item.condition === "*")).toBe(
    true
  );
});

it("业务创建保留错误状态及退避信号，普通覆盖仍沿用布尔结果", async () => {
  await expect(provider.createFileIfAbsent("unsupported", bytes("test"))).rejects.toThrow(
    /^REPLICA_HTTP_400$/
  );
  await expect(provider.createFileIfAbsent("denied", bytes("test"))).rejects.toThrow(
    /^REPLICA_HTTP_403$/
  );
  await expect(provider.createFileIfAbsent("busy", bytes("test"))).rejects.toThrow(
    /^REPLICA_HTTP_503(?:: Invalid response)?: Retry-After=1$/
  );
  expect(await provider.uploadFile("denied", bytes("test"))).toBe(false);
});

it("默认 AWS 端点直接发送业务条件写，不创建探测文件", async () => {
  const writes: { method?: string; path: string; condition: string | null }[] = [];
  const aws = createS3SyncProvider(
    {
      bucket: "bucket",
      region: "us-east-1",
      accessKeyId: "test-only",
      secretAccessKey: "test-only",
      pathPrefix: "sync",
    },
    async (input, init) => {
      writes.push({
        method: init?.method,
        path: new URL(String(input)).pathname,
        condition: new Headers(init?.headers).get("if-none-match"),
      });
      return new Response(null);
    }
  );
  expect(await aws.createFileIfAbsent("head", bytes("data"))).toBe(true);
  expect(writes).toEqual([{ method: "PUT", path: "/sync/head", condition: "*" }]);
});
it("分页在插件内部聚合，列举失败不伪装为空目录", async () => {
  await provider.uploadFile("folder/a", bytes("a"));
  await provider.uploadFile("folder/b", bytes("bb"));
  expect(await provider.listFiles("folder/")).toMatchObject([
    { name: "a", path: "folder/a", size: 1 },
    { name: "b", path: "folder/b", size: 2 },
  ]);
  await expect(provider.listFiles("denied")).rejects.toMatchObject({
    $metadata: { httpStatusCode: 403 },
  });
});
it("不存在返回false，读取失败和无权限仍抛错", async () => {
  expect(await provider.fileExists("missing")).toBe(false);
  await expect(provider.downloadFile("missing")).rejects.toMatchObject({
    $metadata: { httpStatusCode: 404 },
  });
  await expect(provider.fileExists("denied")).rejects.toMatchObject({
    $metadata: { httpStatusCode: 403 },
  });
  await expect(provider.downloadFile("denied")).rejects.toMatchObject({
    $metadata: { httpStatusCode: 403 },
  });
});

it("目录前缀保留末尾斜杠，不包含同名前缀的其他目录", async () => {
  await provider.uploadFile("resources/a", bytes("a"));
  await provider.uploadFile("resources-old/b", bytes("b"));
  expect(await provider.listFiles("resources/")).toMatchObject([
    { name: "a", path: "resources/a" },
  ]);
});

it("连续分块 PUT 完成后控制响应已释放", async () => {
  for (let index = 0; index < 24; index++)
    expect(await provider.uploadFile(`parts/${index}.bin`, new Uint8Array([index]))).toBe(true);
  const writes = transport.mock.calls
    .map((call, index) => ({ method: call[1]?.method, result: transport.mock.results[index] }))
    .filter(item => item.method === "PUT");
  expect(writes).toHaveLength(24);
  for (const item of writes) {
    const response = (await item.result.value) as Response;
    if (response.body) expect(response.bodyUsed).toBe(true);
  }
});

it("整批路径验证在首个删除前完成，不能越界或超过 256 项", async () => {
  for (const name of ["../x", "a/./b", "/x", "x/", "a//b", "a\\b", "%2e%2e/x", "x\0"]) {
    await expect(provider.deleteObjects(["safe", name])).rejects.toThrow("REPLICA_DELETE_INVALID");
  }
  await expect(
    provider.deleteObjects(Array.from({ length: 257 }, (_, i) => String(i)))
  ).rejects.toThrow("REPLICA_DELETE_INVALID");
  expect(requests).toEqual([]);
});

it("单个对象按原路径删除，重复删除成功且拒绝不记为已删", async () => {
  await provider.uploadFile("folder/key", bytes("one"));
  await provider.uploadFile("forbidden", bytes("two"));
  expect(await provider.deleteObjects(["folder/key"])).toEqual({ deleted: ["folder/key"] });
  expect(objects.has("sync/folder/key")).toBe(false);
  expect(await provider.deleteObjects(["folder/key"])).toEqual({ deleted: ["folder/key"] });
  await expect(provider.deleteObjects(["forbidden"])).rejects.toThrow("REPLICA_DELETE_FORBIDDEN");
  expect(objects.get("sync/forbidden")).toEqual(Buffer.from("two"));
});

it("批删校验实际请求体，缺失项幂等，部分拒绝不伪造整批回执", async () => {
  await provider.uploadFile("a", bytes("old"));
  await provider.uploadFile("keep", bytes("keep"));
  expect(await provider.deleteObjects(["a", "missing"])).toEqual({ deleted: ["a", "missing"] });
  expect(objects.has("sync/a")).toBe(false);
  await expect(provider.deleteObjects(["forbidden", "a"])).rejects.toThrow(
    "REPLICA_DELETE_FORBIDDEN"
  );
  await expect(provider.deleteObjects(["missing", "denied"])).rejects.toThrow(
    "REPLICA_DELETE_FORBIDDEN"
  );
  await expect(provider.deleteObjects(["missing", "busy"])).rejects.toThrow(
    "REPLICA_DELETE_UNCONFIRMED"
  );
  await expect(provider.deleteObjects(["missing", "foreign"])).rejects.toThrow(
    "REPLICA_DELETE_INVALID"
  );
  expect(objects.get("sync/keep")).toEqual(Buffer.from("keep"));
});
