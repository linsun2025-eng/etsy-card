# Etsy 訂單 → 專屬卡片連結 → 交付買家（Vercel + GitHub 版）

你的技術棧：**GitHub 放程式、Vercel 跑網站、GitHub Actions 當鬧鐘**。
Etsy 沒有 webhook，所以由 Actions 每 5 分鐘叫一次 Vercel，Vercel 去問 Etsy 有沒有新單。

```
GitHub Actions（每 5 分鐘）
   ↓ curl /api/run（帶 CRON_SECRET）
Vercel Function
   ↓ GET shops/{shop_id}/receipts
Etsy API（你的 keystring + OAuth token，存在 Upstash）
   ↓ 解析 transactions[].variations[] 的個人化答案
https://你的網址/?to=Emily&from=Amy&msg=Merry+Christmas!
   ↓ 交付（二選一，見下方「交付方式」）
A. buyer_email 已核准 → Resend 直接寄買家
B. 預設 → 寄通知給賣家，賣家把連結貼進 Etsy Messages
```

## 檔案結構

```
index.html                 ← 卡片本體（已含英文版）
api/run.js                 ← 執行一次：抓單、組連結、交付
api/pending.js             ← 待手動交付清單（需 x-cron-secret）
api/health.js              ← 檢查授權與設定
api/oauth/start.js         ← 授權入口
api/oauth/callback.js      ← 拿 token 存起來
lib/etsy.js                ← 共用邏輯（解析、組連結、Redis、寄信）
.github/workflows/poll.yml ← 每 5 分鐘觸發
```

## 為什麼要 Upstash

Vercel 的函式是無狀態的，token 與「這張單寄過了」的紀錄要有地方存。
Upstash Redis 免費額度（每天 1 萬次指令）對這種量級完全夠用，在 Vercel 市集一鍵裝好會自動注入環境變數。

## 安裝步驟

### 1. 裝 Upstash（3 分鐘）
Vercel 專案 → **Storage** → **Upstash Redis** → Create → 免費方案。
裝好後在專案 **Settings → Environment Variables** 會自動出現
`UPSTASH_REDIS_REST_URL`、`UPSTASH_REDIS_REST_TOKEN`。

### 2. 推上 GitHub
把這個資料夾的內容推到一個新 repo（根目錄就是這些檔案）。

### 3. Vercel 匯入
Vercel → Add New → Project → 選那個 repo → Framework Preset 選 **Other** → Deploy。
部署完會得到 `https://xxx.vercel.app`。

### 4. 填環境變數
Settings → Environment Variables，逐個新增（Production + Preview 都勾）：

| 變數 | 值 |
| --- | --- |
| `ETSY_KEYSTRING` | Etsy app 的 keystring |
| `ETSY_SHARED_SECRET` | Etsy app 的 shared secret（x-api-key 用 `keystring:shared_secret`） |
| `SHOP_ID` | 你的數字 shop id |
| `LISTING_IDS` | 這張卡的 listing id（多個用逗號） |
| `CARD_BASE` | `https://xxx.vercel.app/` |
| `REDIRECT_URI` | `https://xxx.vercel.app/api/oauth/callback` |
| `RESEND_KEY` | Resend API key |
| `MAIL_FROM` | `HyggePawNook <hello@你的網域>` |
| `MAIL_SUBJECT` | `Your Christmas snow globe card is ready ❄` |
| `SELLER_NOTIFY_EMAIL` | 賣家自己的信箱（無 buyer_email 時接收待交付通知） |
| `MAX_AGE_MIN` | `120` |
| `DRY_RUN` | 先填 `true` |
| `CRON_SECRET` | 自己亂打一串長密碼 |

填完要 **Redeploy** 一次才會生效。

### 5. Etsy app 設定
Etsy Developers → 你的 app → 把 Redirect URI 設成
`https://xxx.vercel.app/api/oauth/callback`，Scope 需要 `transactions_r`。

### 6. 授權一次
瀏覽器開 `https://xxx.vercel.app/api/oauth/start` → 按同意 → 看到「授權成功」。

### 7. 檢查
開 `https://xxx.vercel.app/api/health`，`authorized` 應為 `true`。

### 8. 接上鬧鐘
GitHub repo → Settings → Secrets and variables → Actions → 新增兩個：
- `APP_URL`：`https://xxx.vercel.app`
- `CRON_SECRET`：跟第 4 步填的一樣

到 **Actions** 頁面 enable workflow，按一次 **Run workflow** 手動測。
成功的話回應會長這樣：

```json
{ "ok": true, "processed": 1,
  "results": [{ "receipt": "123", "link": "https://.../?to=Emily&...", "dryRun": true }] }
```

確認連結打開後卡片名字正確，把 `DRY_RUN` 改成 `"false"` 再 Redeploy，正式開跑。
注意：dry-run 回應含專屬連結（有買家填的名字/祝福），public repo 的 Actions log 是公開的，
測完請刪除該次 log，或把 repo 改為 private。正式跑的回應不含連結與買家 email。

## 交付方式（重要，先讀）

Etsy 官方規格（2026-12-16 查核）：
- 個人化答案在 `receipt.transactions[].variations[]`：
  `formatted_name`=問題標題、`formatted_value`=買家答案、`question_id` 非 null（或 `property_id=54`）才是個人化，
  一般 variation（如 Size）與檔案上傳（`mime_type` 非 null）已在程式排除。
  來源：https://www.etsy.com/openapi/generated/oas/3.0.0.json 、
  https://developer.etsy.com/documentation/tutorials/personalization-migration/
- `buyer_email` **未經 Etsy 逐案核准存取權時為 null**。`transactions_r` scope 本身不保證拿得到，
  `email_r` 是讀授權者自己的 profile、不是買家 email，不要為此加 scope。
  商業 app 需另外申請 buyer_email 存取且逐案審核；**本專案尚未申請、未核准**，不要假設拿得到。
- Open API v3 沒有傳送 Etsy Messages 的 endpoint，無法用 API 直接私訊買家。

因此預設交付流程（路徑 B，不需核准）：
1. 系統每 5 分鐘抓新單、自動產生專屬連結，存入 Redis `pending:{receipt_id}`（90 天）。
2. 系統用 Resend 寄通知到 `SELLER_NOTIFY_EMAIL`（賣家自己），內含可直接貼上的英文訊息與連結。
3. 賣家把訊息貼進該訂單的 Etsy Messages 傳給買家；收禮人打開只看到完成卡片，看不到填寫欄位。
4. 若 listing 是 made-to-order digital，可再於 Shop Manager → Orders → Complete order
   上傳一個含連結的 TXT/PDF 完成訂單，Etsy 會寄下載通知給買家（雙保險）。
5. 交付後查/清清單：`GET /api/pending`、`GET /api/pending?done=<receipt_id>`（帶 `x-cron-secret` header）。

日後若 buyer_email 申請核准，程式會自動改走路徑 A 直接寄買家，不需改程式。

Listing 文案建議（避免買家以為即時自動寄達）：
> This is a made-to-order personalized card. After purchase, please fill in the
> personalization fields (recipient, your message, your name). Your unique card
> link will be sent to you via Etsy Messages within [X hours]. Please check your
> Etsy inbox — the recipient will only see the finished card.

## 重要限制

- **Vercel Hobby 的 Cron 一天只能跑一次**，所以排程放在 GitHub Actions。GitHub 的 `*/5` 偶爾會延遲 1–3 分鐘，屬正常。
- **第一次上線請維持 `DRY_RUN=true`**，避免把歷史訂單全部補寄一輪。`MAX_AGE_MIN=120` 是第二道保險。
- **Resend 需要驗證寄件網域**，沒驗證只能寄到自己的信箱。路徑 B 只寄賣家自己，未驗證網域也能先跑；路徑 A 寄買家必須先驗證。
- 買家若什麼都沒填，仍會收到卡片（只有預設文字），不會報錯。

## 本機測試

```bash
node test-local.mjs
```

不需要任何金鑰，fetch 被完全替換成假資料（未預期 URL 直接 throw），不會連真實帳號或寄真信。

已驗證：官方 variations 三欄位解析（排除 Size/檔案上傳）、legacy personalizations 與 gift fallback、
標題防誤判、buyer_email=null、dry-run 篩選/去重/舊單/取消單、x-api-key 格式、
無 buyer_email 時通知賣家+存 pending 且不重複、有 buyer_email 時寄買家、未授權、401 與 pending 清單。
