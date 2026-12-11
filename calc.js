const satellite = require('satellite.js');
const SunCalc = require('suncalc');
const axios = require('axios');

/**
 * ISSに太陽光が当たっているか（地球の影に入っていないか）を判定する関数
 * @param {Object} satPosEci - ECI座標系でのISSの位置 {x, y, z} (km)
 * @param {Date} date - 判定したい日時
 * @returns {boolean} 太陽光が当たっていれば true
 */
function isIssIlluminated(satPosEci, date) {
  // ユリウス日（Julian Date）の計算
  const jd = date.getTime() / 86400000 + 2440587.5;
  const n = jd - 2451545.0;

  // 太陽の平均黄経・平均近点角（度）
  const L = (280.460 + 0.9856474 * n) % 360;
  const g = ((357.528 + 0.9856003 * n) % 360) * (Math.PI / 180);

  // 太陽の黄経（ラジアン）と黄道傾斜角（ラジアン）
  const lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * (Math.PI / 180);
  const epsilon = (23.439 - 0.0000004 * n) * (Math.PI / 180);

  // ECI座標系における太陽の単位ベクトル
  const sunUnit = {
    x: Math.cos(lambda),
    y: Math.cos(epsilon) * Math.sin(lambda),
    z: Math.sin(epsilon) * Math.sin(lambda),
  };

  // 太陽方向への射影（内積）
  const dot = satPosEci.x * sunUnit.x + satPosEci.y * sunUnit.y + satPosEci.z * sunUnit.z;

  // 太陽側（昼側）にいれば確実に光が当たっている
  if (dot > 0) return true;

  // 地球の裏側（夜側）にいる場合、地球の円筒形の影（半径約6378.137km）の外にあるか判定
  const rSq = satPosEci.x ** 2 + satPosEci.y ** 2 + satPosEci.z ** 2;
  const perpDistSq = rSq - dot ** 2;
  const earthRadiusKm = 6378.137;

  return perpDistSq > earthRadiusKm ** 2;
}

/**
 * 指定した緯度・経度・日付でのISS観測可否を判定するメイン関数
 * @param {number} lat - 緯度
 * @param {number} lon - 経度
 * @param {string} tleLine1 - ISSのTLE 1行目
 * @param {string} tleLine2 - ISSのTLE 2行目
 * @param {Date} baseDate - 判定基準日（通常は当日）
 */
async function checkIssVisibility(lat, lon, tleLine1, tleLine2, baseDate = new Date()) {
  // 1. その地点の日没時刻を算出
  const times = SunCalc.getTimes(baseDate, lat, lon);
  const sunset = times.sunset;

  // 2. 軌道計算の準備
  const satrec = satellite.twoline2satrec(tleLine1, tleLine2);
  const observerGd = {
    longitude: satellite.degreesToRadians(lon),
    latitude: satellite.degreesToRadians(lat),
    height: 0.05, // 標高50mとして計算
  };

  let bestPass = null;

  // 3. 日没時刻 〜 日没後2時間（120分）を1分刻みでループ探索
  for (let min = 0; min <= 120; min++) {
    const targetTime = new Date(sunset.getTime() + min * 60 * 1000);
    const positionAndVelocity = satellite.propagate(satrec, targetTime);
    if (!positionAndVelocity.position) continue;

    // 太陽光の判定（地球の影に入っていたらスキップ）
    if (!isIssIlluminated(positionAndVelocity.position, targetTime)) {
      continue;
    }

    const gmst = satellite.gstime(targetTime);
    const positionEcf = satellite.eciToEcf(positionAndVelocity.position, gmst);
    const lookAngles = satellite.ecfToLookAngles(observerGd, positionEcf);
    const elevationDeg = satellite.radiansToDegrees(lookAngles.elevation);

    // 仰角20度以上、かつ最も高く見えるタイミングを記録
    if (elevationDeg >= 20) {
      if (!bestPass || elevationDeg > bestPass.maxElevation) {
        bestPass = {
          time: targetTime,
          maxElevation: elevationDeg,
          azimuth: satellite.radiansToDegrees(lookAngles.azimuth),
        };
      }
    }
  }

  // 条件を満たす通過がない場合
  if (!bestPass) {
    return {
      sunset,
      hasPass: false,
      isObservable: false,
      reason: '日没後2時間以内に、太陽光が当たり仰角20度以上で通過する予定はありません。',
    };
  }

  // 4. 通過予定時刻の予想雲量を Open-Meteo から取得
  const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=cloud_cover&models=jma_seamless&timezone=Asia%2FTokyo&forecast_days=2`;
  const weatherRes = await axios.get(weatherUrl);
  const hourlyTimes = weatherRes.data.hourly.time;
  const cloudCovers = weatherRes.data.hourly.cloud_cover;

  // 通過時刻の「YYYY-MM-DDTHH:00」形式を作成して該当時間の雲量を取得
  const passIsoHour =
    bestPass.time.toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 13).replace(' ', 'T') + ':00';
  const hourIndex = hourlyTimes.indexOf(passIsoHour);
  const cloudCover = hourIndex !== -1 ? cloudCovers[hourIndex] : 100;

  const isObservable = cloudCover < 40;

  return {
    sunset,
    hasPass: true,
    passTime: bestPass.time,
    maxElevation: bestPass.maxElevation,
    azimuth: bestPass.azimuth,
    cloudCover,
    isObservable,
    reason: isObservable
      ? '観測可能です！'
      : `ISSは通過しますが、予想雲量が ${cloudCover}%（40%以上）のため観測困難です。`,
  };
}

// ==========================================
// 単体テスト実行用ブロック（node calc.js で実行したときだけ動く）
// ==========================================
if (require.main === module) {
  (async () => {
    try {
      console.log('CelesTrakから最新のISS軌道データ(TLE)を取得中...');
      const tleRes = await axios.get('https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=tle');
      const lines = tleRes.data.trim().split('\n');
      const tleLine1 = lines[1].trim();
      const tleLine2 = lines[2].trim();

      // ★テスト用の緯度・経度（ご自身の座標に書き換えて試せます）
      const testLat = 35.465;
      const testLon = 139.622;

      console.log(`判定開始（緯度: ${testLat}, 経度: ${testLon}）...`);
      const result = await checkIssVisibility(testLat, testLon, tleLine1, tleLine2, new Date());

      console.log('--- 判定結果 ---');
      console.log('本日の日没時刻:', result.sunset.toLocaleTimeString('ja-JP'));
      if (result.hasPass) {
        console.log('最大仰角の時刻:', result.passTime.toLocaleTimeString('ja-JP'));
        console.log('最大仰角　　　:', result.maxElevation.toFixed(1) + ' 度');
        console.log('予想雲量　　　:', result.cloudCover + ' %');
      }
      console.log('最終判定　　　:', result.isObservable ? '【観測可能】' : '【観測不可】');
      console.log('詳細理由　　　:', result.reason);
    } catch (error) {
      console.error('エラーが発生しました:', error.message);
    }
  })();
}

module.exports = { checkIssVisibility };
