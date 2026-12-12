# API Gateway

Gateway contract-first: đọc một file OpenAPI, nhận HTTP từ client, dịch thành message RPC
(`@MessagePattern` = `operationId`) gửi qua TCP tới service đang xử lý pattern đó.

## Yêu cầu

- Node **≥ 24.9** để chạy test (NestJS 12 là ESM-only). Node 22 chạy được app nhưng không chạy được Jest.

## Chạy local

```bash
# Terminal 1: Service Registry (HTTP :8500)
cd apps/service-discovery && npm run start:dev

# Terminal 2: gateway (HTTP :3000) cho project "identity"
# Copy .env.identity.example thành .env (biến dòng lệnh thắng .env)
cd apps/api-gateway && npm run start:dev
```

## Biến môi trường

| Biến | Bắt buộc | Mặc định | Ý nghĩa |
|---|---|---|---|
| `GATEWAY_PROJECT` | Có | - | Project cần phục vụ (`specs/<project>/openapi.yml`) |
| `GATEWAY_REGISTRY_URL` | Có | - | Service Registry (VD `http://localhost:8500`); gateway poll snapshot nền |
| `GATEWAY_REGISTRY_POLL_MS` | Không | `3000` | Chu kỳ poll registry (tối đa 60000) |
| `GATEWAY_SPECS_DIR` | Không | `./specs` | Thư mục chứa spec |
| `GATEWAY_SPEC_FILE` | Không | `openapi.yml` | Tên file spec |
| `GATEWAY_RPC_TIMEOUT_MS` | Không | `10000` | Timeout chờ service (504) |
| `GATEWAY_BODY_LIMIT` | Không | `1048576` | Body tối đa, byte (413) |
| `GATEWAY_FAILOVER_MAX_ATTEMPTS` | Không | `3` | Số instance tối đa thử cho một request (`1` = tắt failover) |
| `PORT` | Không | `3000` | Cổng HTTP |
| `GATEWAY_CORS_ORIGINS` | Không | (tắt) | Origin được phép gọi từ trình duyệt, cách nhau bằng dấu phẩy, đúng dạng `http://localhost:3001` (không path, không `*`) |
| `KEYCLOAK_ISSUER` | Khi có route bảo vệ | - | Issuer trong access token JWT |
| `KEYCLOAK_AUDIENCE` | Khi có route bảo vệ | - | Audience kỳ vọng của access token |
| `KEYCLOAK_JWKS_URL` | Không | `<KEYCLOAK_ISSUER>/protocol/openid-connect/certs` | Địa chỉ lấy khoá công khai, dùng khi gateway gọi Keycloak qua địa chỉ khác với issuer (vd. Docker) |
| `AUTHZ_CACHE_TTL_SECONDS` | Không | `300` | TTL cache quyết định phân quyền trong Redis, tối đa 300 giây |
| `AUTHZ_CACHE_REDIS_TIMEOUT_MS` | Không | `100` | Deadline cho mỗi lệnh Redis, gồm cả lệnh đã gửi |
| `REDIS_URI` | Khi dùng cache | — | Redis dùng chung giữa các gateway; bỏ trống thì gọi RPC |
| `RABBITMQ_URI` | Khi dùng cache | — | Broker nhận event xoá cache |
| `RABBITMQ_QUEUE` | Không | `api-gateway.authz` | Queue invalidation dùng chung giữa các gateway |

Cache giữ nguyên phản hồi RPC thành công theo user, cùng epoch ngẫu nhiên, generation toàn cục và token ngẫu nhiên của user. Event user roles/status/created thay token và xoá cache user; roles/catalog tăng generation. Mất epoch hoặc generation tạo epoch mới và bỏ qua ghi cache cho RPC hiện tại. Token user hết hạn sau TTL cache cộng hai lần GATEWAY_RPC_TIMEOUT_MS; toàn bộ lookup RPC cũng bị giới hạn bởi timeout này. Redis lỗi hoặc quá deadline chuyển sang RPC và ghi warning; kết quả RPC đến sau timeout không được ghi cache. TTL được tính từ thời gian Redis trước RPC: lệnh ghi dùng PEXPIREAT cho mốc snapshot + TTL, và từ chối ghi nếu mốc này đã qua, kể cả khi lệnh đã gửi bị thực thi trễ. Log `Authorization RPC: authorization.access.resolve` xuất hiện một lần cho mỗi lần gửi RPC (bao gồm retry), không xuất hiện khi cache hit.

Redis trong compose và deployment phải dùng `maxmemory-policy noeviction` hoặc `volatile-*`, để các key epoch/generation không có TTL không bị evict. Token user có TTL: nếu token bị evict, lần đọc kế tiếp tạo token ngẫu nhiên mới và không dùng entry/token cũ. Mọi gateway dùng chung queue invalidation phải dùng cùng Redis.

## Phân quyền và `x-forward-permissions`

Gateway mặc định yêu cầu bearer JWT trên mỗi route; chỉ `security: []` mới công khai. Gateway kiểm tra chữ ký RS256/JWKS, issuer, audience, thời hạn và loại access token, KHÔNG đọc role/permission từ JWT.

- `x-required-permissions` (bắt buộc trên mọi route cần đăng nhập): danh sách permission `resource:action` theo ngữ nghĩa AND; dùng `[]` khi chỉ cần đăng nhập.
- `x-forward-permissions` (boolean, mặc định `false`): khi bật `true` trên một route cần đăng nhập (áp dụng cho toàn bộ `resource.*`), gateway luôn tra tập permission của caller từ `w-authorization` (dùng chung `RedisPermissionResolver`, fail-closed 503 nếu lỗi) ngay cả khi `x-required-permissions` là `[]`, rồi gắn danh sách đã sắp xếp vào `GatewayData.user.permissions`. Route không bật cờ (như `identity.*`, `authorization.*`, gồm cả `GET /directory/users`) không mang trường `user.permissions`.
- Hợp đồng payload phẳng dùng chung nằm tại `@lib-infrastructure/gateway-rpc`.

## Hợp đồng `specs/identity/openapi.yml`

Spec phục vụ các nhóm route cho workspace:

- `identity.*`: quản lý user, `/me`, và danh bạ người dùng `GET /directory/users` (`identity.directory.list`, không forward permission).
- `authorization.*`: quyền và vai trò (`/permissions`, `/roles`, `/users/{id}/role`, `/users/{id}/access`, `/me/access`).
- `resource.*`: quản lý dự án (`/projects`), thành viên (`/projects/{projectId}/members`), công việc (`/projects/{projectId}/tasks`, `/me/tasks`, `/tasks/{taskId}`), ghi nhận giờ làm (`/me/time-entries`, `/time-entries/{entryId}`, `/projects/{projectId}/time-entries`) và bảng chấm công tuần (`/me/timesheets/{weekStart}`, `/timesheets`). Mọi operation `resource.*` đều bật `x-forward-permissions: true`.

## Test, Lint và Build

Repo này có Nx config riêng (chạy bên trong thư mục `apps/api-gateway`):

```bash
cd apps/api-gateway
npm exec nx run api-gateway:lint
npm exec nx run api-gateway:typecheck
npm exec nx run api-gateway:build
npm exec nx run api-gateway:test
npm exec nx run api-gateway:test:e2e
```
