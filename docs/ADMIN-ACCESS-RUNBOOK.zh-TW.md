# 底加活動管理：登入與保護

> 2026-12-31 起正式後台只用 Passkey 登入，見文末「Passkey 登入」。以下 Cloudflare Access 與 Magic
> 的設定是退回舊模式時的參考。

正式活動管理入口為 `https://admin.poap.blocktrend.today`。它連到獨立 Worker `titsia-issuer-admin`，並由 Cloudflare Access 置於應用程式之前。公開收藏與領取服務仍使用 `https://poap.blocktrend.today`，兩者互不開放管理權限。管理 API 仍會驗證 Magic 管理者身分，因此即使其中一層憑證外洩，也不能單獨修改活動。

## 信任邊界

```text
瀏覽器
  │ Cloudflare Access（帳號 + Passkey／安全金鑰）
  ▼
admin.poap.blocktrend.today
  │ 專用 Gateway 只轉送允許的管理 API headers
  ▼
Cloudflare Worker
  ├─ 驗證 Access JWT 的簽章、issuer、AUD、email allowlist
  ├─ 驗證 Magic DID token 與管理者 email allowlist
  └─ 修改 D1／R2，留下活動版本紀錄
```

公開網站 `poap.blocktrend.today` 不提供管理頁；直接造訪 `/issuer/manage` 會回覆 404。只有專用 Gateway 具備載入管理頁所需的伺服器端密鑰。

## Cloudflare Access 設定

1. 確認 `blocktrend.today` 已在同一 Cloudflare 帳號啟用，DNS 記錄已完整匯入且 nameserver 已切換至 Cloudflare。
2. 部署 `wrangler.admin.jsonc` 中的 `titsia-issuer-admin` Worker；設定會建立 `admin.poap.blocktrend.today` Custom Domain。
3. 在 Access application 的 Public hostname 加入 `admin.poap.blocktrend.today`，確認 Access 保護生效後再移除舊的 `workers.dev` destination。
4. 名稱使用「底加活動管理」，套用 reusable policy「僅限底加管理者」。
5. Session duration 建議 12 小時，關閉 App Launcher 顯示。
6. Identity provider 使用 Cloudflare，僅允許 Cloudflare account members。
7. Allow policy 只包含管理者帳號；不要設定 Bypass policy。
8. 在 application MFA 設定啟用 Independent MFA，只允許 `biometrics` 與 `security_key`。
9. 不要保護公開的 `association-poap-pilot` Worker。

Access 建立完成後，把 team domain、application AUD 與管理者 email 分別存成 Worker secrets：

```bash
npx wrangler secret put ACCESS_TEAM_DOMAIN --config wrangler.pilot.jsonc
npx wrangler secret put ACCESS_POLICY_AUD --config wrangler.pilot.jsonc
npx wrangler secret put ACCESS_ADMIN_EMAILS --config wrangler.pilot.jsonc
```

Magic Dashboard 也必須把 `https://admin.poap.blocktrend.today` 加入允許網域。不要把 Gateway secret、Magic secret、Access JWT 或私鑰放進 GitHub 或瀏覽器程式碼。

## 驗收

- 未登入造訪管理網域時，先看到 Cloudflare Access 登入頁。
- 沒有註冊 Passkey／安全金鑰時，Access 不應放行。
- 登入 Access 後，仍須以 Magic 管理者 Email 驗證。
- 公開網域的 `/issuer/manage` 會回覆 404；管理入口不會出現在公開網站。
- 直接呼叫 Worker 管理 API，沒有有效 Access JWT 時回覆 `401 access_required`。
- 非管理者 Access email 回覆 `403 access_forbidden`。
- 管理頁與 API 回應皆不得被快取或置入 iframe。

## 緊急撤銷

先在 Cloudflare Access policy 移除管理者或停用 application，再撤銷 Magic session／更換 Worker allowlist。Access 位於最外層，這一步可以立即阻止新的管理請求抵達應用程式。

## 新增活動草稿

管理頁的「建立新活動設定」前往同一管理網域的 `/issuer/`，沿用相同 Access 與 Magic 驗證。
填妥活動代號、名稱、發行單位、說明、時間、預定上限與圖片後，`POST /api/admin/issuer/events`
只建立 `draft`；不產生領取資格、Token、交易或發行簽名。請求 ID 綁定管理者及內容，原表單
重試不會新增第二場；不同請求撞到既有代號會回 409。圖片儲存暫時失敗時保留表單重試。
先套用 `0013_live_event_draft_requests.sql`，再發布新版 Worker，最後發布包含 `/issuer/` 的前端。
正式合約及 Token 未設定的新增草稿無法開放領取。

## Passkey 登入（2026-12-31 復原並切換）

後台自己的 Passkey 登入在 2026-08-14 上線，之後的一次發布漏掉原始碼；資料表與已註冊的 Passkey 仍在正式
`LIVE_DB`。`0012_issuer_admin_passkeys.sql` 必須沿用原檔名，正式環境才不會重複套用。

登入方式由兩個 Worker 的變數 `ISSUER_ADMIN_AUTH_MODE` 決定，兩邊要一致：

- 未設定：維持 Cloudflare Access，進站後可用 Passkey，或沿用 Magic 驗證碼。
- `passkey`：只認 Passkey。後台 API 不再檢查 Access，也不接受 Magic。

切換到 `passkey` 前，先確認管理者能以 Passkey 登入；部署兩個 Worker 後，再移除 Access application。
要退回時先恢復 Access application，再清掉變數並重新部署。

登入工作階段 12 小時，存於 HttpOnly、SameSite=Strict cookie。Passkey 的管理者 Email 移出
`ISSUER_ADMIN_EMAILS` 後立即失效。後台至少保留一把 Passkey；全部遺失時，由可操作正式 Cloudflare
帳號的人執行 `npm run admin:recovery -- <管理者 Email> --confirm-remote`，取得 15 分鐘內有效、只能用一次的註冊連結。

## 一次發行多個活動與更換簽名錢包

- 首頁勾選的草稿會用一筆交易發行。先套用 `0015_shared_issuance_transaction.sql`，再發布 Worker 與前端。
- 第一次發行兩個以上活動時，錢包會確認兩次：放上 `AssociationBadgesUpgradeableV5`（固定 CREATE2 地址），再升級並發行。之後都只要一次。
- 簽名錢包在首頁最下方「簽名錢包」更換：目前的錢包指定、新錢包接手，各確認一次。新錢包接手前，權限不變。後台不寫死 owner，一律讀鏈上現況。
- 已上鏈但後台仍是草稿的活動，打開首頁會自動補同步，不需要再簽名。
- 介面完整流程可在本機 Base 分叉上驗證，見 `frontend-astro/test/browser/admin.mjs`。
