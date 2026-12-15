# Etsy 訂單 → 專屬卡片連結 → 自動寄信（Vercel + GitHub 版）

你的技術棧：**GitHub 放程式、Vercel 跑網站、GitHub Actions 當鬧鐘**。
Etsy 沒有 webhook，所以由 Actions 每 5 分鐘叫一次 Vercel，Vercel 去問 Etsy 有沒有新單。

```
GitHub Actions（每 5 分鐘）
   ↓ curl /api/run（帶 CRON_SECRET）
Vercel Function
   ↓ GET shops/{shop_id}/receipts
Etsy API（你的 keystring + OAuth token，存在 Upstash）
   ↓ 解析 personalizations
https://你的網址/?to=Emily&from=Amy&msg=Merry+Christmas!
   ↓ Resend 寄信
買家收到 Open my card 按鈕
```

## 檔案結構

```
index.html                 ← 卡片本體（已含英文版）
api/run.js                 ← 執行一次：抓單、組連結、寄信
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
| `SHOP_ID` | 你的數字 shop id |
| `LISTING_IDS` | 這張卡的 listing id（多個用逗號） |
| `CARD_BASE` | `https://xxx.vercel.app/` |
| `REDIRECT_URI` | `https://xxx.vercel.app/api/oauth/callback` |
| `RESEND_KEY` | Resend API key |
| `MAIL_FROM` | `HyggePawNook <hello@你的網域>` |
| `MAIL_SUBJECT` | `Your Christmas snow globe card is ready ❄` |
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

## 重要限制

- **Vercel Hobby 的 Cron 一天只能跑一次**，所以排程放在 GitHub Actions。GitHub 的 `*/5` 偶爾會延遲 1–3 分鐘，屬正常。
- **第一次上線請維持 `DRY_RUN=true`**，避免把歷史訂單全部補寄一輪。`MAX_AGE_MIN=120` 是第二道保險。
- **Resend 需要驗證寄件網域**，沒驗證只能寄到自己的信箱。
- 買家若什麼都沒填，仍會收到卡片（只有預設文字），不會報錯。

## 本機測試

```bash
node test-local.mjs
```

不需要任何金鑰，會用假的 Upstash／Etsy／Resend 回應用跑完 4 個情境：
新單處理、重跑去重、未授權、沒帶 secret 被擋。

已驗證：欄位解析（三欄位／多行／`|` 分隔）、只處理已付款且含指定 listing、舊單跳過、同一張單只寄一次、401 保護。
