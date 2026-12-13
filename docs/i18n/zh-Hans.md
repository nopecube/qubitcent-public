# Qubitcent 入门

> Translation pending payment terminology review. [English reference](../../README.md).

[语言列表](README.md) · [英文主页](../../README.md)

Qubitcent 是一个研究用支付协议的 TypeScript 参考实现。每笔支付都需要 ML-DSA-65 和 SLH-DSA-SHA2-192s 两种签名。验证者必须以超过三分之二的投票权签署同一区块。

欢迎在 [Bitcointalk 的 Qubitcent 英文讨论帖](https://bitcointalk.org/index.php?topic=5602770.0)中分享想法。帖子对所有人公开，请勿发布隐私信息或在此报告安全问题。

**目前只能在本地测试。** 公开测试网正在筹备，届时任何人都能成为观察者。主网暂缓启动。没有公开发售，测试单位 tQC 没有货币价值。独立运营方、签名分配记录、恢复演练和外部审查必须达到上线标准。

## 在本地运行

使用 Node.js 24 和 OpenSSL 3.5，在新检出的项目根目录运行以下命令，确保目录中没有旧的 `devnet/`。

```sh
npm ci
npm run typecheck
npm run vectors
npm test
npm run devnet:init
npm run devnet:start
```

在另一个终端运行 `npm run web:dev`，打开终端显示的本地网址。按 `Ctrl+C` 停止相应进程。

**安全提示。** 仅使用测试密钥。启动脚本会在 `devnet/wallets/` 下写入明文测试密钥。切勿上传这些文件、发送真实资金或分享恢复密码。同一台电脑上的四个验证者不能证明运营方彼此独立。请私下报告安全问题。

## 英文文档

[协议规范](../../PROTOCOL.md) · [观察者指南](../observer.md) · [上线标准](../launch.md) · [网络安全](../network-security.md) · [贡献指南](../../CONTRIBUTING.md) · [安全报告](../../SECURITY.md)
