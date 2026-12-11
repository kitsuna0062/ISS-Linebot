const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const axios = require('axios');
const { checkIssVisibility } = require('./calc');

// 指定ミリ秒だけ待機する関数（APIアクセス制限の回避用）
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 1. データベース接続とテーブル初期化
 */
async function initDb() {
  const db = await open({
    filename: './iss_bot.db',
    driver: sqlite3.Database,
  });

  // プライバシー保護のため、最小限のデータ（user_id, latitude, longitude）のみ保存
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT UNIQUE NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL
    )
  `);
  return db;
}

/**
 * 2. 最新のISS軌道データ（TLE）を1回だけ取得する関数
 */
async function fetchLatestTle() {
  const tleUrl = 'https://' + 'celestrak.org' + '/NORAD/elements/gp.php?CATNR=25544&FORMAT=tle';
  const res = await axios.get(tleUrl);
  const lines = res.data.trim().split('\n');
  return {
    tleLine1: lines[1].trim(),
    tleLine2: lines[2].trim(),
  };
}

/**
 * 3. DBのユーザーを上から順番に計算し、観測可能なら通知処理を呼び出す関数
 * @param {Function} onObservableCallback - 観測可能なユーザーが見つかった時に実行する関数（ステップ4でLINE送信を繋ぐ）
 */
async function runDailyCheck(onObservableCallback) {
  console.log(`[${new Date().toLocaleString('ja-JP')}] 判定バッチを開始します...`);
  const db = await initDb();

  // 登録ユーザーを上から順番（id昇順）に取得
  const users = await db.all('SELECT * FROM users ORDER BY id ASC');
  console.log(`登録ユーザー数: ${users.length} 人`);
  if (users.length === 0) return;

  // TLEデータは全員共通なので最初に1回だけ取得
  const { tleLine1, tleLine2 } = await fetchLatestTle();
  const today = new Date();

  let weatherApiCountInMinute = 0;

  for (let i = 0; i < users.length; i++) {
    const user = users[i];

    // ★安全装置：天気APIを500回叩いたら、次の1分枠に入るまで65秒待機してリセット
    if (weatherApiCountInMinute >= 500) {
      console.log('API制限（1分600回）回避のため、65秒間待機します...');
      await sleep(65000);
      weatherApiCountInMinute = 0;
    }

    try {
      // ステップ1で作った計算関数を呼び出し
      const result = await checkIssVisibility(user.latitude, user.longitude, tleLine1, tleLine2, today);

      // ISSが通過する日だった場合（内部で天気APIを1回消費している）
      if (result.hasPass) {
        weatherApiCountInMinute++;
        // 連続アクセス負荷軽減のため0.15秒待機
        await sleep(150);
      }

      if (result.isObservable) {
        console.log(`-> [観測可能] ID:${user.id} (${user.user_id}) / 時刻:${result.passTime.toLocaleTimeString('ja-JP')} / 仰角:${result.maxElevation.toFixed(1)}° / 雲量:${result.cloudCover}%`);
        
        // ステップ4でここにLINEのPush送信処理を繋ぎます
        if (onObservableCallback) {
          await onObservableCallback(user.user_id, result);
        }
      } else {
        console.log(`-> [観測不可] ID:${user.id} (${user.user_id}) / 理由: ${result.reason}`);
      }
    } catch (err) {
      console.error(`ユーザー ID:${user.id} の処理中にエラー:`, err.message);
    }
  }

  console.log('本日の判定バッチが完了しました。');
}

// ==========================================
// 単体テスト実行用（node batch.js で実行したときだけテストデータを登録して計算）
// ==========================================
if (require.main === module) {
  (async () => {
    const db = await initDb();

    // テスト用のダミーユーザーを2件登録（既にある場合はスキップ）
    await db.run(
      `INSERT OR IGNORE INTO users (user_id, latitude, longitude) VALUES (?, ?, ?)`,
      ['test_user_1_yokohama', 35.465, 139.622]
    );
    await db.run(
      `INSERT OR IGNORE INTO users (user_id, latitude, longitude) VALUES (?, ?, ?)`,
      ['test_user_2_sapporo', 43.064, 141.347]
    );

    // 上から順番に計算を実行
    await runDailyCheck();
  })();
}

module.exports = { initDb, runDailyCheck };
