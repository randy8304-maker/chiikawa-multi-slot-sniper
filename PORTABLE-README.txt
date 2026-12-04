駭客龍購物幫手 - Windows x64 可攜版

啟動方式
--------
1. 將 ZIP 中完整的「駭客龍購物幫手-portable」資料夾解壓縮。
2. 將資料夾放在可寫入的位置（例如桌面）。
3. 雙擊 start.bat。無需安裝 Node.js、npm、Chrome 或 Edge。

必要檔案
--------
start.bat、main.js、preload.js、index.html、server.js、retry-policy.js、
product-match.js、ai-assistant.js、discord-error-reporter.js、sound-pack.js、
url-bookmarks.js、assets\ 與 runtime\electron\。請勿拆開或移動這些檔案。

runtime\electron\ 是完整的 Electron Windows x64 執行環境，包含 electron.exe、
resources、locales、DLL、PAK、DAT 與 Chromium 資源。不要只複製 electron.exe。

資料與隱私
----------
第一次啟動時，程式會在 Windows 使用者資料目錄建立乾淨的設定與商店工作階段：
  %APPDATA%\Harrison Shopping Assistant\

書籤、偏好設定與 persist:chiikawa-storefront 登入狀態保存在該電腦的使用者
資料目錄；封存包不包含本機登入工作階段、config.json、加密付款卡片、AI 金鑰、
測試暫存資料或執行紀錄。設定只在本機保存。付款資料不會自動提交訂單或付款。

錯誤資料匯出必須由使用者在確認視窗明確確認後才會執行。為避免將 Discord
Webhook 憑證放入原始碼，請在可信任的電腦設定 DISCORD_ERROR_WEBHOOK_URL 環境變數；
未設定時，匯出會安全失敗並顯示原因。

使用提示
--------
- 內嵌商店使用 Electron 隨附的 Chromium，不依賴外部 Chrome 或 Edge。
- 首次使用請在程式的商店視窗登入；各網站可能要求人工驗證或預先註冊。
- 遇到驗證碼時，請在商店視窗手動完成；程式會暫停等待。
- 程式到達結帳畫面即停止，不會送出訂單或付款；請自行檢查內容。
- 若程式無法啟動，請確認整個資料夾已解壓縮且可寫入，再查看 logs\latest-startup.txt。

安全測試
--------
封存包不包含測試檔與開發依賴。npm test 與 npm run test:e2e 是開發環境的本機
假商店測試；不要使用真實付款資料測試。真站商品狀態、限購、登入與驗證要求會
依網站及開賣時間而變動。
