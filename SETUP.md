# 上線計畫（照順序做，不要跳）

總計約 45 分鐘。每一步都有「完成判斷」，看到那個結果才往下走。

## 先準備這 5 個東西（找出來放旁邊）

- [ ] Etsy **keystring + shared secret**（Etsy Developers → 你的 app；兩者都要）
- [ ] Etsy **shop_id**（數字）
- [ ] 這張卡片的 **listing_id**（listing 網址中間那串數字）
- [ ] **Resend API key**（resend.com 註冊後拿）
- [ ] 一個**網域**（寄件人要用，沒有就先去買，US$10–15/年；只走賣家通知路徑可先緩）
- [ ] 賣家自己的**通知信箱**（`SELLER_NOTIFY_EMAIL`）

---

## 步驟 1｜GitHub 放程式（5 分鐘）

做什麼：解壓 `etsy-card-vercel.zip`，把 `etsy-vercel` 資料夾裡的東西全部上傳到新的 public repo。
去哪裡：github.com/new → 名稱 `etsy-card` → Public → Create → uploading an existing file → 拖進去 → Commit。

**完成判斷**：repo 首頁看得到 `api`、`lib`、`index.html`、`.github`。

---

## 步驟 2｜Etsy 後台設三個客製欄位（5 分鐘）

做什麼：Shop Manager → Listings → 編輯這張卡 → Item options → Custom options → Add field（Text box），加三個：

| Field title | 必填 | 字元上限 |
| --- | --- | --- |
| `To (recipient's name)` | 是 | 20 |
| `Your message` | 是 | 100 |
| `From (your name)` | 否 | 20 |

**完成判斷**：listing 預覽頁出現三個輸入框。
欄位標題請照上表一字不改（程式靠標題分辨 To/Message/From）。
Listing 建議設 made-to-order digital，描述寫明連結會在 [X 小時] 內經 Etsy Messages 寄出
（範本見 README「交付方式」），不要寫 instant/automatic email delivery——
buyer_email 未經 Etsy 逐案核准前 API 拿不到，本專案尚未申請核准。

---

## 步驟 3｜Vercel 部署（5 分鐘）

做什麼：Vercel → Add New → Project → 選 `etsy-card` repo → Framework Preset 選 **Other** → Deploy。
去哪裡：vercel.com/new

**完成判斷**：打開 `https://xxx.vercel.app` 看得到雪球卡片、能翻頁。

---

## 步驟 4｜Upstash + 環境變數（10 分鐘）

做什麼：
1. Vercel 專案 → **Storage** → Upstash Redis → Create（免費）
2. Settings → Environment Variables 填下面這些（Upstash 兩個已自動注入，不用填）
3. **Redeploy 一次**（不改不會生效）

| 變數 | 填什麼 |
| --- | --- |
| `ETSY_KEYSTRING` | 你的 keystring |
| `ETSY_SHARED_SECRET` | 你的 shared secret |
| `SHOP_ID` | 你的 shop id |
| `LISTING_IDS` | 這張卡的 listing id |
| `CARD_BASE` | `https://xxx.vercel.app/` |
| `REDIRECT_URI` | `https://xxx.vercel.app/api/oauth/callback` |
| `RESEND_KEY` | Resend key |
| `MAIL_FROM` | `HyggePawNook <hello@你的網域>` |
| `MAIL_SUBJECT` | `Your Christmas snow globe card is ready ❄` |
| `SELLER_NOTIFY_EMAIL` | 賣家自己的信箱 |
| `MAX_AGE_MIN` | `120` |
| `DRY_RUN` | `true`（先不要改） |
| `CRON_SECRET` | 自己亂打一串長密碼 |

**完成判斷**：`/api/health` 打開有 JSON，`hasRedis` 為 `true`。

---

## 步驟 5｜授權 Etsy（5 分鐘）

做什麼：
1. Etsy Developers → app → Redirect URI 填 `https://xxx.vercel.app/api/oauth/callback`，scope 要有 `transactions_r`
2. 瀏覽器開 `https://xxx.vercel.app/api/oauth/start` → 同意

**完成判斷**：`/api/health` 的 `authorized` 變成 `true`。

---

## 步驟 6｜接上鬧鐘並測試（5 分鐘）

做什麼：
1. GitHub repo → Settings → Secrets and variables → Actions → 新增 `APP_URL`、`CRON_SECRET`
2. Actions 頁面 enable workflow → 按 **Run workflow**
3. 看 log 出現 `{"ok":true,"processed":n,...}`

**完成判斷**：log 裡的 `link` 打開後，卡片上是買家的名字。

---

## 最後一步｜正式開跑

把 `DRY_RUN` 改成 `false` → Redeploy。之後每 5 分鐘自動檢查新訂單、自動產生專屬連結：
- 若 receipt 有 buyer_email（需 Etsy 另行核准，目前未申請）→ 直接寄買家。
- 否則（預設）→ 寄通知到賣家信箱，賣家把連結貼進 Etsy Messages；待交付清單查 `/api/pending`。

## 出事了看這裡

- `/api/health` 顯示 `authorized:false` → 步驟 5 沒完成
- log 出現 `Etsy 403` → keystring 或 scope 不對
- log 出現 `Etsy 404` → shop_id 不對
- 信沒收到 → Resend 網域沒驗證，或 MAIL_FROM 跟驗證的網域不一致
- 買家沒收到連結 → 先看賣家通知信箱有沒有待交付通知，或查 `/api/pending`；API 預設拿不到 buyer_email，不會自動寄買家
- 買家收到卡片但名字是 "For You" → 個人化欄位標題沒照上表填
