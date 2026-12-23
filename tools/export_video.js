#!/usr/bin/env node
/*
 * 將課程各章節輸出為 MP4（1280x720，含配音與燒入字幕），方便上傳 LMS／內網影音平台。
 *
 * 需求：Node 18+、playwright（含 Chromium）、ffmpeg
 * 用法：node tools/export_video.js            # 全部章節
 *      node tools/export_video.js 1 3        # 只輸出第 1、3 章（0 = 開場）
 * 輸出：video/<序號>-<章節id>.mp4
 *
 * 原理：以 ?record=N 開啟播放器（靜音、依音檔長度計時），用 CDP screencast 擷取畫面，
 *       再依頁面記錄的每句開始時間，用 ffmpeg 把配音對齊混入。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(path.join(execFileSync('npm', ['root', '-g']).toString().trim(), 'playwright')));
}

const ROOT = path.resolve(__dirname, '..');
const COURSE = path.join(ROOT, 'course');
const OUT = process.env.VIDEO_OUT ? path.resolve(process.env.VIDEO_OUT) : path.join(ROOT, 'video'); // 同時錄多章時，每個程序用不同的 VIDEO_OUT
const TMP = path.join(OUT, '.tmp');

global.window = {};
require(path.join(COURSE, 'js', 'course-data.js'));
const C = global.window.COURSE;

async function recordChapter(browser, ci) {
  const ch = C.chapters[ci];
  const name = `${String(ci).padStart(2, '0')}-${ch.id}`;
  const dir = path.join(TMP, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  await page.goto('file://' + path.join(COURSE, 'index.html') + '?record=' + ci);
  // 網路字型依字元分段下載：錄影前先把課程用到的所有字元載好，避免畫面中途換字型
  await page.evaluate(async () => {
    const text = JSON.stringify(window.COURSE) + '０１２３４５６７８９';
    const fams = ['"LXGW WenKai TC"', '"Noto Sans TC"'];
    const specs = [];
    fams.forEach((f) => ['400', '500', '700', '900'].forEach((w) => specs.push(`${w} 20px ${f}`)));
    await Promise.all(specs.map((sp) => document.fonts.load(sp, text).catch(() => {})));
    await document.fonts.ready;
  });
  await page.waitForTimeout(1500);

  const cdp = await ctx.newCDPSession(page);
  const frames = [];
  const writes = [];
  cdp.on('Page.screencastFrame', (f) => {
    const file = path.join(dir, `f${String(frames.length).padStart(6, '0')}.jpg`);
    frames.push({ file, t: f.metadata.timestamp * 1000 });
    writes.push(fs.promises.writeFile(file, Buffer.from(f.data, 'base64')));
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 });
  await page.waitForTimeout(400);
  const t0 = Date.now();
  await page.evaluate(() => window.__start());
  await page.waitForFunction(() => window.__done, null, { timeout: 0, polling: 500 });
  await page.waitForTimeout(2000);
  const tEnd = Date.now();
  const log = await page.evaluate(() => window.__log);
  await cdp.send('Page.stopScreencast');
  await Promise.all(writes);
  await ctx.close();

  // 可變影格時間 → 固定 30fps：每個時間點取當時最新的一格，直接餵給 ffmpeg
  // （不用 concat 清單：部分 ffmpeg 版本會把很短的影格拉長，畫面越來越慢於聲音）
  const FPS = 30;
  const start = t0;
  const usable = frames.filter((f) => f.t <= tEnd);
  const total = Math.round((tEnd - start) / 1000 * FPS);

  // 配音：每句依開始時間延遲後混音
  const clips = log.filter((l) => l.f);
  const args = ['-y', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(FPS), '-i', 'pipe:0'];
  clips.forEach((c) => args.push('-i', path.join(COURSE, c.f)));
  const filters = clips.map((c, k) => {
    const ms = Math.max(0, Math.round(c.t - start));
    return `[${k + 1}:a]aresample=48000,adelay=${ms}|${ms}[a${k}]`;
  });
  filters.push(clips.map((_, k) => `[a${k}]`).join('') + `amix=inputs=${clips.length}:normalize=0:dropout_transition=0,apad[aout]`);
  const out = path.join(OUT, name + '.mp4');
  args.push('-filter_complex', filters.join(';'), '-map', '0:v', '-map', '[aout]',
    '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-tune', 'animation', '-crf', '25',
    '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', out);
  const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'inherit'] });
  const finished = new Promise((ok, fail) => {
    ff.on('error', fail);
    ff.stdin.on('error', () => {}); // 失敗原因由結束代碼回報
    ff.on('close', (code) => (code ? fail(new Error('ffmpeg 結束代碼 ' + code)) : ok()));
  });
  (async () => {
    let k = 0, cur = -1, buf = null;
    for (let n = 0; n < total && !ff.stdin.destroyed; n++) {
      while (k + 1 < usable.length && usable[k + 1].t <= start + n * 1000 / FPS) k++;
      if (k !== cur) { buf = fs.readFileSync(usable[k].file); cur = k; }
      if (!ff.stdin.write(buf)) await Promise.race([new Promise((ok) => ff.stdin.once('drain', ok)), finished.catch(() => {})]);
    }
    ff.stdin.end();
  })();
  await finished;
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`✔ ${out}  (${((tEnd - start) / 60000).toFixed(1)} 分鐘)`);
}

(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  const pick = process.argv.slice(2).map(Number);
  const list = pick.length ? pick : C.chapters.map((_, k) => k);
  const browser = await chromium.launch();
  for (const ci of list) {
    console.log(`錄製 ${ci}：${C.chapters[ci].title} …`);
    await recordChapter(browser, ci);
  }
  await browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
