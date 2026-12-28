# HyggePawNook 賀卡系統（合併部署版）

狀態：**程式已合併、本地 mock 測試全過；尚未部署、生日/聖誕樹卡尚未上架、
未開通 Vercel Blob。** 本資料夾由 `birthday-card-prod/`（雪花球 + 生日卡）與
`christmas-tree-prod/`（聖誕粒子樹卡）合併而成，線上雪花球卡未被改動。
雪花球原始安裝說明見 `SETUP.md`。

## 架構

沿用既有棧：GitHub 放程式、Vercel 跑網站與 Functions、GitHub Actions 每 5 分鐘
呼叫 `/api/run` 查 Etsy 訂單、Upstash Redis 存狀態、Resend 寄通知、
Vercel Blob 存買家照片/錄音（只寫了程式介面，未開通）。

```
Etsy 訂單（/api/run 輪詢，依 listing 四路分流，混合單全部交付）
  ├─ LISTING_IDS（雪花球）→ 專屬連結 /?to=&from=&msg=（根目錄行為不變）
  ├─ BIRTHDAY_LISTING_IDS（生日蛋糕卡）→ 一次性上傳連結 /birthday/upload?token=…
  │     買家選粉金/深藍金、上傳 ≤12 張照片、錄音 → 收禮人連結 /birthday/?id=…
  ├─ CHRISTMAS_TREE_LISTING_IDS（聖誕粒子樹卡）→ 一次性上傳連結 /christmas-tree/upload?token=…
  │     買家選 classic/pink/navy/snow、上傳 ≤20 張照片與逐張錄音
  │     → 收禮人連結 /christmas-tree/?id=…（含 Santa 模式）
  └─ NEWYEAR_LISTING_IDS（新年卡，4650009900）→ 一次性填寫連結 /new-year/upload?token=…
        買家只填 To/From/Message（無照片/錄音）→ 收禮人連結 /new-year/?id=…
```

## 路由與命名空間

| 卡種 | 收禮人頁 | 上傳頁 | API |
| --- | --- | --- | --- |
| 雪花球 | `/`（index.html，未改） | — | `/api/run`、`/api/pending`、`/api/health`、`/api/oauth/*` |
| 生日 | `/birthday/?id=…` | `/birthday/upload?token=…` | `/api/card`、`/api/upload`、`/api/upload-file`、`/api/upload-complete`、`/api/upload-token` |
| 聖誕樹 | `/christmas-tree/?id=…` | `/christmas-tree/upload?token=…` | `/api/tree-card`、`/api/tree-upload`、`/api/tree-upload-file`、`/api/tree-upload-complete`、`/api/tree-upload-token` |
| 新年 | `/new-year/?id=…` | `/new-year/upload?token=…` | `/api/newyear-card`、`/api/newyear-upload`、`/api/newyear-upload-complete`、`/api/newyear-upload-token` |

手動管道（Gumroad / Ko-fi / Payhip）賣家可用 `POST /api/upload-token`（生日）、
`POST /api/tree-upload-token`（聖誕樹）或 `POST /api/newyear-upload-token`（新年）
帶 `x-cron-secret` 產生上傳連結貼給買家。

Redis key 命名空間（同一 Upstash 不衝突）：

- 生日：`card:{id}`、`upload:{hash}`、`upload-files:`、`upload-claim:`、
  `upload-by-receipt:`、`upload-link:{receipt_id}`
- 聖誕樹：以上全部加 `tree:` 前綴（`tree:card:`、`tree:upload:`、
  `tree:upload-link:` …）
- 新年：全部加 `newyear:` 前綴（`newyear:card:`、`newyear:upload:`、
  `newyear:upload-link:` …）
- 共用：`etsy:token`、`done:{receipt_id}`、`pending:{receipt_id}`
  （混合單的交付紀錄合併存同一筆，完成卡不蓋掉其他卡種的連結）

`vercel.json`：`/birthday`、`/christmas-tree`（含 upload 與子路徑）與 `/api/*`
皆 `X-Robots-Tag: noindex, nofollow`，`/api/*` 另加 `Cache-Control: private, no-store`。
`/api/health` 回報三路 listing ID 設定與 `configured.blob` 布林（不回任何密鑰值）。

## 檔案

```
index.html                     聖誕雪花球卡（與原版逐字相同）
birthday/index.html            生日卡收禮人頁（?id= 唯讀；無 id 為示範模式）
birthday/upload/index.html     生日卡買家一次性上傳頁
christmas-tree/index.html      聖誕樹卡收禮人頁（?id= 唯讀；無 id 為示範模式）
christmas-tree/upload/index.html  聖誕樹卡買家一次性上傳頁
api/run.js                     查訂單、依 listing 三路分流、交付
api/pending.js / health.js / oauth/*   既有（health 多回三路 listing 與 blob 布林）
api/card.js / upload*.js       生日卡 API（路徑不變）
api/tree-card.js / tree-upload*.js     聖誕樹卡 API（命名空間化）
lib/etsy.js                    訂單解析、三路分流、寄信、pending 合併
lib/birthday.js                生日卡 token、檔案驗證、Blob、卡片 metadata
lib/tree.js                    聖誕樹卡同上（Redis key 加 tree: 前綴）
lib/http.js                    body 讀取與通用錯誤回應
test-local.mjs                 雪花球既有測試（8 組）
test-birthday.mjs              生日卡測試（6 組）
test-tree.mjs                  聖誕樹卡測試（6 組，含三路混合單）
.github/workflows/poll.yml     每 5 分鐘呼叫 /api/run（不變）
vercel.json                    noindex / no-store 標頭（合併）
```

preview 圖、assets 原圖、python 產生腳本等非部署檔未納入本資料夾。

## 安全設計

- 上傳 token：48 hex 隨機字串，Redis 只存 SHA-256 雜湊；7 天有效、用後失效；
  完成時以 Redis `SET NX` 搶一次性完成權，併發重送只有一筆成功。
- 卡片 id：32 hex 隨機字串，不可枚舉；卡片 metadata 保存 90 天自動過期。
- 檔案：類型白名單（照片 jpg/png/webp；錄音 webm/ogg/m4a/mp3/wav）+ magic bytes
  內容檢查 + 單檔 4MB 上限（避開 Vercel Function 約 4.5MB 請求上限，逐檔上傳）；
  生日照片 ≤12 張、錄音 ≤1 段；聖誕樹照片 ≤20 張、錄音 ≤21 段（逐張 + 整體）；
  完成時只接受該 token 實際上傳過的檔案網址，買家不能塞任意外部連結。
- 收禮人 API 只回 to/from/msg/style/照片/錄音網址，不回 receipt_id 或買家資料；
  錯誤一律通用代碼，不洩漏堆疊與密鑰；上傳/卡片頁皆 noindex。
- 已知取捨：買家上傳了檔案卻沒按完成，Blob 會留下孤兒檔案（連結 7 天後失效，
  檔案本身不會自動刪）。量大時再加清理排程；免費額度內先不處理。
- 收禮人頁示範模式（無 id）顯示範例文字，供 listing 示範與賣家預覽；
  正式連結一律帶 id。

## 環境變數

既有（雪花球已設定，不用重填）：`ETSY_KEYSTRING`、`ETSY_SHARED_SECRET`、`SHOP_ID`、
`LISTING_IDS`、`CARD_BASE`、`REDIRECT_URI`、`RESEND_KEY`、`MAIL_FROM`、
`SELLER_NOTIFY_EMAIL`、`MAX_AGE_MIN`、`DRY_RUN`、`CRON_SECRET`、
`UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN`。

合併新增（部署時才填，本文件不含任何密鑰值）：

| 變數 | 值 |
| --- | --- |
| `BIRTHDAY_LISTING_IDS` | 生日卡 listing ID，兩款用逗號分隔（上架後才有） |
| `BIRTHDAY_LISTING_STYLES` | 可選，例 `111:pink,222:navy`，依買的款式預選色系 |
| `CHRISTMAS_TREE_LISTING_IDS` | 聖誕樹卡 listing ID，逗號分隔（上架後才有） |
| `CHRISTMAS_TREE_LISTING_STYLES` | 可選，例 `333:classic,444:snow`，依買的款式預選色系 |
| `NEWYEAR_LISTING_IDS` | 新年卡 listing ID（4650009900），逗號分隔（上架後才有） |
| `BLOB_READ_WRITE_TOKEN` | Vercel 開通 Blob 後自動注入，不要手填、不要外流 |

未填 `BIRTHDAY_LISTING_IDS` / `CHRISTMAS_TREE_LISTING_IDS` / `NEWYEAR_LISTING_IDS` 前，
該路分流不會觸發，雪花球不受影響。

## 本地測試

```bash
npm test   # test-local / test-birthday / test-tree / test-newyear / test-newyear-routing
```

全部假資料：fetch 被替換，未預期 URL 直接 throw，不連真實帳號、不寄真信、
不上傳真檔案。涵蓋：雪花球既有 8 組、生日 6 組、聖誕樹 6 組、新年卡 4 組
＋新年分流 3 組（含混合單交付、key 前綴、pending 合併、health blob 布林）。

## 部署前還需要 Lin瑄 決定 / 授權（不要自行進行）

1. **部署授權**：把本資料夾推到 etsy-card 的 GitHub repo 並觸發 Vercel 部署，
   需她點頭；部署後先驗證雪花球頁與既有流程正常。
2. **Vercel Blob 開通**：在 Vercel 專案 Storage 新增 Blob store。
   先確認當下免費額度（儲存量與流量）再開通；超額可能產生費用，開通前先問她。
   開通後確認 `/api/health` 的 `configured.blob` 為 true。
3. **生日卡與聖誕樹卡價格**：由她確認，不要自行定價或改價。
4. **款式上架範圍**：生日粉金/深藍金、聖誕樹四款是否都上，由她決定。
5. **示範影片核准**：兩張新卡的 demo 影片必須經她看過核准後才可上架（既有約定）。
6. **正式 listing ID**：Etsy 上架後把 ID 填入 `BIRTHDAY_LISTING_IDS` /
   `CHRISTMAS_TREE_LISTING_IDS`（與對應 STYLES）/ `NEWYEAR_LISTING_IDS`，Redeploy。
7. **端到端測試單**：部署後用手動 token 各走完一條生日與聖誕樹流程
   （上傳照片+錄音 → 收禮人連結唯讀確認 → 賣家通知信），再開放真實訂單；
   第一筆真實訂單陪她確認連結傳給對的人。
