require('dotenv').config();
const express = require('express');
const line = require('@line/bot-sdk');
const cron = require('node-cron');
const SunCalc = require('suncalc');
const { initDb, runDailyCheck } = require('./batch');

// .env からトークンとシークレットを安全に読み込み
const middlewareConfig = {
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

// 最新版 @line/bot-sdk のクライアント初期化
const client = new line.messagingApi.MessagingApiClient({
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
});

const app = express();

// 位置情報送信用のクイックリプライボタン（友だち追加時などに表示）
const locationQuickReply = {
  items: [
    {
      type: 'action',
      action: {
        type: 'location',
        label: '📍 自宅の位置情報を送信する',
      },
    },
  ],
};

// ==========================================
// 1. LINE Webhook 受信処理（署名検証ミドルウェア付き）
// ==========================================
app.post('/webhook', line.middleware(middlewareConfig), async (req, res) => {
  try {
    await Promise.all(req.body.events.map(handleEvent));
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Webhook処理エラー:', err);
    res.status(500).end();
  }
});

async function handleEvent(event) {
  const userId = event.source.userId;
  const db = await initDb();

  // ① 友だち追加時：位置情報登録を促すメッセージ＆クイックリプライを送信
  if (event.type === 'follow') {
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [
        {
          type: 'text',
          text: '友だち追加ありがとうございます！\n毎日15:00にISSの観測予報をお届けするため、下のボタン（または画面下のメニュー）から自宅の位置情報を登録してください。',
          quickReply: locationQuickReply,
        },
      ],
    });
  }

  // ② ブロック（友だち削除）時：プライバシー保護のためDBから即座に削除
  if (event.type === 'unfollow') {
    await db.run('DELETE FROM users WHERE user_id = ?', [userId]);
    console.log(`ユーザー(${userId})がブロックしたためDBからデータを削除しました。`);
    return;
  }

  // ③ 位置情報受信時：DBに新規登録または上書き更新
  if (event.type === 'message' && event.message.type === 'location') {
    const { latitude, longitude } = event.message;
    await db.run(
      `INSERT INTO users (user_id, latitude, longitude)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET latitude=excluded.latitude, longitude=excluded.longitude`,
      [userId, latitude, longitude]
    );

    const times = SunCalc.getTimes(new Date(), latitude, longitude);
    const sunsetStr = times.sunset.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [
        {
          type: 'text',
          text: `自宅の位置情報を登録しました！\n（本日の日没時刻: ${sunsetStr}）\n\n毎日 15:00 に、その日の夜にISSが観測できるかをお知らせします。`,
        },
      ],
    });
  }

  // ④ その他のメッセージ受信時
  if (event.type === 'message') {
    // 開発者テスト用：「テスト」と送ると15:00を待たずに今すぐ全件判定を実行
    if (event.message.type === 'text' && event.message.text === 'テスト') {
      await client.replyMessage({
        replyToken: event.replyToken,
        messages: [
          {
            type: 'text',
            text: '手動テスト判定を開始します（観測可能な場合のみ通知が届きます）...',
          },
        ],
      });
      await executeNotificationBatch();
      return;
    }

    // リッチメニューの右ボタン「お問い合わせ」が押されたとき
    if (event.message.type === 'text' && event.message.text === 'お問い合わせ') {
      return client.replyMessage({
        replyToken: event.replyToken,
        messages: [
          {
            type: 'text',
            text: 'お問い合わせ・ご要望は以下のメールアドレスまでご連絡ください。\n\n✉️ kitsuna0062@gmail.com',
          },
        ],
      });
    }

    // 通常のメッセージ時（下の固定メニューを使うよう案内）
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [
        {
          type: 'text',
          text: '画面下のメニューから「自宅の位置情報を登録・変更」または「お問い合わせ」を選択してください。',
        },
      ],
    });
  }
}

// ==========================================
// 2. 判定バッチの実行とLINE Push送信の連携関数
// ==========================================
async function executeNotificationBatch() {
  await runDailyCheck(async (userId, result) => {
    // テスト用のダミーID（test_user_...）にはLINE送信しない
    if (userId.startsWith('test_user_')) return;

    const passTimeStr = result.passTime.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

    await client.pushMessage({
      to: userId,
      messages: [
        {
          type: 'text',
          text: `【今夜のISS観測チャンス！】\n本日 ${passTimeStr} ごろ、最大仰角 ${result.maxElevation.toFixed(1)}° でISSが通過します！\n予想雲量は ${result.cloudCover}% で観測可能です。夜空を見上げてみましょう！`,
        },
      ],
    });
  });
}

// ==========================================
// 3. 毎日 15:00（日本時間）に自動実行するスケジュール設定
// ==========================================
cron.schedule(
  '0 15 * * *',
  async () => {
    await executeNotificationBatch();
  },
  {
    timezone: 'Asia/Tokyo',
  }
);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`ISS LINE Bot サーバーがポート ${PORT} で起動しました。`);
});
