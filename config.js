/* 土建工作台設定：在 Google Cloud 建好後填入（步驟見 README.md）。
 * 這三個值不是密碼，可以放在公開的 GitHub 上；請在 Google Cloud 把用戶端 ID 和 API 金鑰限制在你的網址。 */
window.CTW_CONFIG = {
  clientId: '97954243232-6rdcplebugqsm1f2in4htg4dm2oorra9.apps.googleusercontent.com',   // OAuth 2.0 用戶端 ID，例如 123456789012-abc.apps.googleusercontent.com
  apiKey: 'AIzaSyD0fTahrfyiDmuaouWJyo0lnJijioLb37M',     // API 金鑰（供「開啟團隊資料檔」的檔案選擇器使用）
  appId: '97954243232',      // Google Cloud 專案編號（純數字）
  pollSeconds: 20, // 每幾秒檢查一次雲端資料是否有更新
  // 管理者帳號：填了之後，工程只能建立、存放在這些帳號的雲端硬碟；其他人只能開啟管理者共用給他們的工程。留空 [] 則不限制。
  admins: ['cschang2112@gmail.com', 'cschangtw@gmail.com']
};
