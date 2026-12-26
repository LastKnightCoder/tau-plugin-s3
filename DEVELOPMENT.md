# 开发与构建

当前依赖、平台边界与验证步骤见 [兼容性说明](COMPATIBILITY.md)。

## 自动发布

本仓库的.github/workflows/release.yml与公开模板一致。同步更新package.json和manifest.json版本并提交后，推送对应版本tag即可自动安装依赖、运行测试（若定义）、构建并将ZIP上传到GitHub Release，无需手动上传或配置额外Token。

```sh
version=$(node -p "require('./manifest.json').version")
git tag "v$version"
git push origin HEAD
git push origin "v$version"
```

tag也可不带v前缀，版本必须与两个文件一致；预发布版本自动标记为Pre-release。Actions失败可重跑，已有Release会更新同名ZIP。已发布版本不要移动tag，代码修复应提高版本再发布。仓库需启用Actions并允许contents:write。Git远程统一使用SSH；正式版通过 GitHub OIDC 提交到已绑定的插件中心，不更新客户端固定产物。

需要Node.js 22及以上、pnpm 11.9.0。依赖全部来自公开npm，不需要Tau源码或本地SDK快照。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
```

产物为 `dist/tau.sync-s3-<版本>.zip`。最低宿主版本见 [兼容性说明](COMPATIBILITY.md)。单元测试仅访问本机测试服务，不读取真实凭据。

`src/index.tsx`在activate中注册配置表单和同步提供方，`src/sync.ts`是同一渲染入口导入的普通模块，实现存储读写、列举和删除。S3 SDK按浏览器目标打包，HTTP传输使用context.fetch；没有sync.js后台入口，不依赖Node Buffer或宿主node_modules。公开SDK通过npm别名安装为`@tau/plugins`、`@tau/ui`，必须保留构建脚本的external配置。接口详见模板仓库的[SYNC.md](https://github.com/LastKnightCoder/tau-plugin-template/blob/main/docs/providers/sync.md)。

README面向用户并随ZIP分发。不要在源码、日志或测试夹具中放真实凭据。真实服务验证使用专用前缀；不通过查询后覆盖模拟条件创建，不在插件中实现版本和冲突引擎。

`deleteObjects` 每批最多 256 个相对路径。单个对象使用 DELETE，多个对象在签名前对实际 XML 添加 Content-MD5，逐项核对删除结果。对象缺失可重试，拒绝删除时抛出 `REPLICA_DELETE_FORBIDDEN`。

自定义端点每个提供方实例首次条件创建前共用一次防覆盖检查。仅在配置前缀下使用专用空标记 `.tau-conditional-write-v1`，已有非空对象时停止。重复条件创建须收到 412 才允许写业务数据。默认 AWS 端点直接使用条件创建。业务 412 返回 false，409 只带原条件重试，其他 HTTP 错误保留状态和退避提示。
