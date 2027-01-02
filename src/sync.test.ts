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
  userAgent?: string;
}[] = [];
const bytes = (value: string) => new TextEncoder().encode(value);
beforeEach(async () => {
  transport.mockReset().mockImplementation(globalThis.fetch);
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
      userAgent: req.headers["user-agent"],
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
function openProvider(pathPrefix: string, config: Record<string, unknown> = {}) {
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
      ...config,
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
it("客户端标识在读写、分页和删除中一致，留空沿用默认标识", async () => {
  let defaultUserAgents: (string | undefined)[] = [];
  for (const userAgent of [undefined, "", "   ", " Tau-Test/1.0 "]) {
    const sync = openProvider("/sync", { userAgent });
    requests.length = 0;
    await sync.uploadFile("a", bytes("a"));
    await sync.createFileIfAbsent("b", bytes("b"));
    expect(await sync.fileExists("a")).toBe(true);
    expect(await sync.downloadFile("a")).toEqual(bytes("a"));
    expect((await sync.listFiles()).map(file => file.path)).toEqual(["a", "b"]);
    await sync.deleteObjects(["a", "b"]);
    await sync.uploadFile("c", bytes("c"));
    await sync.deleteObjects(["c"]);
    expect(requests.length).toBeGreaterThan(0);
    if (userAgent === undefined) defaultUserAgents = requests.map(request => request.userAgent);
    else if (userAgent === "" || userAgent === "   ")
      expect(requests.map(request => request.userAgent)).toEqual(defaultUserAgents);
    else for (const request of requests) expect(request.userAgent).toBe("Tau-Test/1.0");
  }
});

it("无效客户端标识在请求前拒绝，首尾控制字符也不能被裁掉", () => {
  for (const userAgent of [
    42,
    null,
    "\tTau",
    "Tau\n",
    "Tau\r\nX-Test: injected",
    "Tau\0",
    "Tau\x7f",
    "陶",
  ])
    expect(() => openProvider("/sync", { userAgent })).toThrow();
  expect(transport).not.toHaveBeenCalled();
});

const operations: readonly [
  string,
  (sync: ReturnType<typeof createS3SyncProvider>) => Promise<unknown>,
][] = [
  ["普通上传", sync => sync.uploadFile("object", bytes("content"))],
  ["条件创建", sync => sync.createFileIfAbsent("object", bytes("content"))],
  ["下载", sync => sync.downloadFile("object")],
  ["存在检查", sync => sync.fileExists("object")],
  ["列举", sync => sync.listFiles()],
  ["单个删除", sync => sync.deleteObjects(["object"])],
  ["批量删除", sync => sync.deleteObjects(["object", "other"])],
];

it.each([429, 503])("所有操作遇到 HTTP %d 只请求一次并释放错误响应", async status => {
  vi.useFakeTimers();
  try {
    for (const [operation, call] of operations) {
      const responses: Response[] = [];
      transport.mockReset().mockImplementation(async () => {
        const response = new Response("private gateway response", {
          status,
          headers: { "Retry-After": "180" },
        });
        responses.push(response);
        return response;
      });
      await Promise.all([
        expect(call(provider), operation).rejects.toThrow(
          new RegExp(`^REPLICA_HTTP_${status}: Retry-After=180$`)
        ),
        vi.runAllTimersAsync(),
      ]);
      expect(transport, operation).toHaveBeenCalledTimes(1);
      expect(responses[0].bodyUsed, operation).toBe(true);
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["90", "Sat, 01 Jan 2000 00:00:00 GMT", ": Retry-After=90"],
  ["Sat, 01 Jan 2000 00:03:30 GMT", "Sat, 01 Jan 2000 00:00:00 GMT", ": Retry-After=210"],
  ["Saturday, 01-Jan-00 00:03:30 GMT", "Sat, 01 Jan 2000 00:00:00 GMT", ": Retry-After=210"],
  ["Sat Jan  1 00:03:30 2000", "Sat, 01 Jan 2000 00:00:00 GMT", ": Retry-After=210"],
  ["Sat, 01 Jan 2000 00:03:30 GMT", undefined, ": Retry-After=210"],
  ["Sat, 01 Jan 2000 00:03:30 GMT", "invalid date", ": Retry-After=210"],
  [undefined, "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["0", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["-1", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["1.5", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["invalid", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["Foo, 01 Jan 2000 00:03:30 GMT", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["Fri, 31 Feb 2000 00:03:30 GMT", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["Sat, 01 Jan 2000 24:00:00 GMT", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
  ["Fri, 31 Dec 1999 23:59:59 GMT", "Sat, 01 Jan 2000 00:00:00 GMT", ""],
])("Retry-After %s 只将有效的未来等待传给宿主", async (retryAfter, date, expectedHint) => {
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2000, 0, 1));
  try {
    const headers = new Headers();
    if (retryAfter !== undefined) headers.set("Retry-After", retryAfter);
    if (date !== undefined) headers.set("Date", date);
    transport.mockImplementation(async () => new Response(null, { status: 429, headers }));
    await expect(provider.uploadFile("object", bytes("content"))).rejects.toMatchObject({
      message: "REPLICA_HTTP_429" + expectedHint,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
  }
});

it("网络与取消异常保持原身份，失败上传不能返回普通拒绝", async () => {
  for (const error of [
    new TypeError("fetch failed"),
    new DOMException("cancelled", "AbortError"),
  ]) {
    transport.mockReset().mockRejectedValue(error);
    await expect(provider.uploadFile("object", bytes("content"))).rejects.toBe(error);
    expect(transport).toHaveBeenCalledTimes(1);
  }
});

it("删除时桶不存在保留状态和服务错误身份，不伪造删除回执", async () => {
  transport.mockImplementation(
    async () =>
      new Response("<Error><Code>NoSuchBucket</Code><Message>missing bucket</Message></Error>", {
        status: 404,
        headers: { "Content-Type": "application/xml" },
      })
  );
  await expect(provider.deleteObjects(["object"])).rejects.toMatchObject({
    name: "NoSuchBucket",
    message: expect.stringMatching(/^REPLICA_HTTP_404/),
    $metadata: { httpStatusCode: 404 },
  });
  expect(transport).toHaveBeenCalledTimes(1);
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
it("自定义端点并发创建同一对象时只有成功的一方写入", async () => {
  const values = ["one", "two"];
  const result = await Promise.all(
    values.map(value => provider.createFileIfAbsent("head", bytes(value)))
  );
  expect(result.filter(Boolean)).toHaveLength(1);
  expect(objects.get("sync/head")?.toString()).toBe(values[result.indexOf(true)]);
});

it("端点忽略条件时仍直接向目标发送条件写入，不额外探测", async () => {
  ignoreCondition = true;
  expect(await provider.createFileIfAbsent("head", bytes("new"))).toBe(true);
  expect(requests).toMatchObject([{ method: "PUT", key: "sync/head", condition: "*" }]);
  expect(objects.get("sync/head")?.toString()).toBe("new");
});

it("旧探测文件不影响新对象写入，列举时只忽略空标记", async () => {
  objects.set(marker, Buffer.alloc(0));
  expect(await provider.listFiles()).toEqual([]);
  objects.set(marker, Buffer.from("user data"));
  expect(await provider.createFileIfAbsent("head", bytes("new"))).toBe(true);
  expect(requests.some(item => item.key === marker)).toBe(false);
  expect(objects.get(marker)?.toString()).toBe("user data");
  expect((await provider.listFiles()).map(item => item.path)).toContain(
    ".tau-conditional-write-v1"
  );
});

it("自定义同步目录含当前或上级路径段时在请求前拒绝条件写入", async () => {
  for (const prefix of ["a/./b", "a/../../b"])
    await expect(openProvider(prefix).createFileIfAbsent("head", bytes("new"))).rejects.toThrow(
      /^REPLICA_CONDITIONAL_WRITE_UNAVAILABLE:/
    );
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

it("业务创建和普通上传均保留真实失败，限流信号可以到达宿主", async () => {
  await expect(provider.createFileIfAbsent("unsupported", bytes("test"))).rejects.toThrow(
    /^REPLICA_HTTP_400$/
  );
  await expect(provider.createFileIfAbsent("denied", bytes("test"))).rejects.toThrow(
    /^REPLICA_HTTP_403$/
  );
  await expect(provider.createFileIfAbsent("busy", bytes("test"))).rejects.toThrow(
    /^REPLICA_HTTP_503(?:: Invalid response)?: Retry-After=1$/
  );
  await expect(provider.uploadFile("denied", bytes("test"))).rejects.toMatchObject({
    name: "AccessDenied",
    message: expect.stringMatching(/^REPLICA_HTTP_403/),
    $metadata: { httpStatusCode: 403 },
  });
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
