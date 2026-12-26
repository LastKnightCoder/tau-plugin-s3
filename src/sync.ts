import {
  S3Client,
  DeleteObjectsCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { Md5 } from "@smithy/md5-js";
import type { SyncProvider, RemoteFileInfo } from "@tau/plugins/sync";
import type { HttpRequest, HttpHandlerOptions } from "@smithy/types";

const writeMarker = ".tau-conditional-write-v1";

class ConditionalHttpError extends Error {
  constructor(
    readonly status: number,
    headers: Headers
  ) {
    const retry = headers.get("Retry-After")?.trim();
    const serverTime = Date.parse(headers.get("Date") ?? "");
    const now = Number.isFinite(serverTime) ? serverTime : Date.now();
    const seconds =
      retry && /^\d+$/.test(retry)
        ? Number(retry)
        : Math.ceil((Date.parse(retry ?? "") - now) / 1000);
    const hint =
      (status === 429 || status === 503) && Number.isSafeInteger(seconds) && seconds > 0
        ? ": Retry-After=" + seconds
        : "";
    super("REPLICA_HTTP_" + status + hint);
  }
}

function deletionNames(names: readonly string[], prefix: string) {
  if (!Array.isArray(names) || names.length > 256 || new Set(names).size !== names.length)
    throw new Error("REPLICA_DELETE_INVALID");
  for (const name of prefix ? [prefix, ...names] : names) {
    if (
      typeof name !== "string" ||
      !name ||
      name.length > 4096 ||
      /[\\:%?#\u0000-\u001f\u007f]/.test(name) ||
      name.split("/").some(part => !part || part === "." || part === "..")
    )
      throw new Error("REPLICA_DELETE_INVALID");
  }
  return [...names];
}

interface Config {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
  endpoint?: string;
  urlStyle?: "path" | "virtualHosted";
  pathPrefix: string;
}

function parse(value: unknown): Config {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("S3配置无效");
  const config = value as Record<string, unknown>;
  for (const field of ["accessKeyId", "secretAccessKey", "bucket", "region"])
    if (typeof config[field] !== "string" || !config[field])
      throw new Error("请填写S3凭据、桶和区域");
  return {
    ...(config as unknown as Config),
    pathPrefix: typeof config.pathPrefix === "string" ? config.pathPrefix : "",
  };
}

export class S3SyncProvider implements SyncProvider {
  constructor(
    private readonly config: Config,
    private readonly fetch: typeof globalThis.fetch
  ) {}
  private conditionCheck?: Promise<void>;
  private client(conditional = false) {
    return new S3Client({
      region: this.config.region,
      ...(conditional ? { maxAttempts: 1 } : {}),
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      },
      ...(this.config.endpoint ? { endpoint: this.config.endpoint } : {}),
      forcePathStyle: this.config.urlStyle === "path",
      requestHandler: {
        handle: async (request: HttpRequest, options: HttpHandlerOptions = {}) => {
          const url = new URL(
            request.protocol +
              "//" +
              request.hostname +
              (request.port ? ":" + request.port : "") +
              request.path
          );
          for (const [key, value] of Object.entries(request.query ?? {})) {
            for (const item of Array.isArray(value) ? value : [value])
              url.searchParams.append(key, item ?? "");
          }
          const headers = new Headers(request.headers);
          headers.delete("host");
          const body =
            request.body instanceof Uint8Array
              ? new Blob([new Uint8Array(request.body)])
              : request.body;
          const response = await this.fetch(url, {
            method: request.method,
            headers,
            body,
            signal: options.abortSignal as AbortSignal | undefined,
          });
          // 兼容端点可能只返回状态码，不让 SDK 的响应解析掩盖失败原因。
          if (conditional && !response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new ConditionalHttpError(response.status, response.headers);
          }
          const empty = request.method === "HEAD" || (request.method === "PUT" && response.ok);
          if (empty) await response.body?.cancel().catch(() => undefined);
          return {
            response: {
              statusCode: response.status,
              headers: Object.fromEntries(response.headers),
              body: empty ? undefined : (response.body ?? undefined),
            },
          };
        },
      },
    });
  }
  private get prefix() {
    return this.config.pathPrefix.replace(/^\/+|\/+$/g, "");
  }
  private key(name: string) {
    return this.prefix ? this.prefix + "/" + name : name;
  }
  async deleteObjects(names: readonly string[]) {
    const deleted = deletionNames(names, this.prefix);
    if (!deleted.length) return { deleted };
    const client = this.client();
    try {
      // 单个键用标准 DELETE，避免要求兼容存储支持批删 XML。
      if (deleted.length === 1) {
        await client.send(
          new DeleteObjectCommand({ Bucket: this.config.bucket, Key: this.key(deleted[0]) })
        );
      } else {
        await this.removeBatch(client, deleted);
      }
      return { deleted };
    } catch (error) {
      const { name, $metadata } = error as {
        name?: string;
        $metadata?: { httpStatusCode?: number };
      };
      if ($metadata?.httpStatusCode === 403 || name === "AccessDenied" || name === "Forbidden")
        throw new Error("REPLICA_DELETE_FORBIDDEN");
      if (name === "NoSuchKey" || ($metadata?.httpStatusCode === 404 && name !== "NoSuchBucket"))
        return { deleted };
      throw error;
    } finally {
      client.destroy();
    }
  }
  private async removeBatch(client: S3Client, deleted: readonly string[]) {
    const keys = new Set(deleted.map(name => this.key(name)));
    const command = new DeleteObjectsCommand({
      Bucket: this.config.bucket,
      Delete: { Objects: [...keys].map(Key => ({ Key })), Quiet: false },
    });
    // 在签名前对 SDK 序列化后的 XML 求摘要，兼容只接受 Content-MD5 的服务。
    command.middlewareStack.add(
      next => async args => {
        const request = args.request as HttpRequest;
        const hash = new Md5();
        hash.update(request.body);
        request.headers["content-md5"] = btoa(String.fromCharCode(...(await hash.digest())));
        return next(args);
      },
      { step: "build", name: "deleteContentMd5" }
    );
    const result = await client.send(command);
    if (result.Errors?.some(item => ["AccessDenied", "Forbidden", "403"].includes(item.Code ?? "")))
      throw new Error("REPLICA_DELETE_FORBIDDEN");
    for (const item of result.Errors ?? []) {
      if (!["NoSuchKey", "NotFound", "404"].includes(item.Code ?? ""))
        throw new Error("REPLICA_DELETE_UNCONFIRMED");
    }
    for (const item of [...(result.Deleted ?? []), ...(result.Errors ?? [])]) {
      if (!item.Key || !keys.delete(item.Key)) throw new Error("REPLICA_DELETE_INVALID");
    }
    if (keys.size) throw new Error("REPLICA_DELETE_UNCONFIRMED");
  }
  async uploadFile(name: string, content: Uint8Array): Promise<boolean> {
    let client: S3Client | undefined;
    try {
      client = this.client();
      await client.send(
        new PutObjectCommand({
          Bucket: this.config.bucket,
          Key: this.key(name),
          Body: content,
        })
      );
      return true;
    } catch {
      return false;
    } finally {
      client?.destroy();
    }
  }
  private async conditionalPut(client: S3Client, name: string, content: Uint8Array) {
    for (let attempt = 0; ; attempt++) {
      try {
        await client.send(
          new PutObjectCommand({
            Bucket: this.config.bucket,
            Key: this.key(name),
            Body: content,
            IfNoneMatch: "*",
          })
        );
        return true;
      } catch (error) {
        if (error instanceof ConditionalHttpError) {
          if (error.status === 412) return false;
          if (error.status === 409 && attempt < 2) continue;
        }
        throw error;
      }
    }
  }
  private async checkCondition(client: S3Client) {
    if (this.prefix.split("/").some(part => part === "." || part === ".."))
      throw new Error("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: S3 同步目录不能包含 . 或 .. 路径段");
    const key = this.key(writeMarker);
    const empty = new Uint8Array();
    const inspect = async () => {
      const object = await client.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: key })
      );
      if (object.ContentLength !== 0)
        throw new Error(
          "REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: S3 防覆盖检测路径已被占用，请检查同步目录"
        );
    };
    try {
      await inspect();
    } catch (error) {
      if (!(error instanceof ConditionalHttpError && error.status === 404)) throw error;
      // 另一设备也可能正在初始化标记。写入前只允许使用已确认为空的专用对象。
      await this.conditionalPut(client, writeMarker, empty);
      await inspect();
    }
    if (await this.conditionalPut(client, writeMarker, empty))
      throw new Error("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: S3 服务未阻止重复写入，已停止同步");
  }
  async createFileIfAbsent(name: string, content: Uint8Array): Promise<boolean> {
    const client = this.client(true);
    try {
      if (this.config.endpoint) {
        this.conditionCheck ??= this.checkCondition(client).catch(error => {
          this.conditionCheck = undefined;
          if (error instanceof ConditionalHttpError)
            throw new Error("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: " + error.message);
          if (
            error instanceof Error &&
            (error.name === "AbortError" ||
              error.message.startsWith("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE:"))
          )
            throw error;
          throw new Error("REPLICA_CONDITIONAL_WRITE_UNAVAILABLE: 无法验证 S3 防覆盖能力");
        });
        await this.conditionCheck;
      }
      return await this.conditionalPut(client, name, content);
    } finally {
      client.destroy();
    }
  }
  async downloadFile(name: string): Promise<Uint8Array> {
    const client = this.client();
    try {
      const response = await client.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: this.key(name),
        })
      );
      const bytes = await response.Body?.transformToByteArray();
      if (!bytes) throw new Error("S3返回空响应体");
      return bytes;
    } finally {
      client.destroy();
    }
  }
  async fileExists(name: string): Promise<boolean> {
    const client = this.client();
    try {
      await client.send(
        new HeadObjectCommand({
          Bucket: this.config.bucket,
          Key: this.key(name),
        })
      );
      return true;
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404)
        return false;
      throw error;
    } finally {
      client.destroy();
    }
  }
  async listFiles(prefix?: string): Promise<RemoteFileInfo[]> {
    const root = this.key("");
    const combined = this.key(prefix ?? "");
    let client: S3Client | undefined;
    const files: RemoteFileInfo[] = [];
    try {
      client = this.client();
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: this.config.bucket,
            Prefix: combined || undefined,
            ContinuationToken: cursor,
          })
        );
        for (const item of page.Contents ?? []) {
          if (
            !item.Key ||
            item.Key.endsWith("/") ||
            !item.Key.startsWith(combined) ||
            item.Key === root ||
            (this.config.endpoint && item.Key === root + writeMarker && item.Size === 0)
          )
            continue;
          const relative = item.Key.slice(root.length);
          files.push({
            name: relative.split("/").filter(Boolean).pop() || relative,
            path: relative,
            size: Number(item.Size || 0),
            lastModified: item.LastModified?.getTime(),
          });
        }
        cursor = page.IsTruncated ? page.NextContinuationToken : undefined;
        if (page.IsTruncated && (!cursor || seen.has(cursor))) throw new Error("SYNC_LIST_INVALID");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return files;
    } finally {
      client?.destroy();
    }
  }
}

export function createS3SyncProvider(config: unknown, fetch: typeof globalThis.fetch) {
  return new S3SyncProvider(parse(config), fetch);
}
