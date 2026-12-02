# 真 HTTPS 下载 E2E 测试证书（仅测试）

- 用途：`test/plugin-download.accept.mjs` D28/D29 在子进程里用 `NODE_EXTRA_CA_CERTS` 信任本证书，验证**默认 fetchImpl** 真的走 TLS（不注入 mock fetch）。
- 证书：自签 `CN=127.0.0.1` + `subjectAltName=IP:127.0.0.1`，仅测试用，**不进安装包/不受信**。
- 私钥可入库：它没有签发任何生产包的能力；只用于本地回环 TLS。
- 重新生成（OpenSSL 1.0.2 无 `-addext`，用临时配置）：

```powershell
@"
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = 127.0.0.1
[v3]
subjectAltName = IP:127.0.0.1
basicConstraints = CA:TRUE
"@ | Set-Content data/tmp/tls.cnf
openssl req -x509 -newkey rsa:2048 -nodes -keyout test/fixtures/tls/server.key -out test/fixtures/tls/server.crt -days 3650 -config data/tmp/tls.cnf
```

注意：证书 `NotBefore` 是生成时刻；若机器时钟早于它，TLS 会报 not yet valid。发布/CI 时钟正常即可；需要更宽窗口时用 CA 工具回拨 `NotBefore` 后重签。
