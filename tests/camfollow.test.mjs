// 摄像头人脸跟随 单元测试：纯函数（肤色连通域检测 / 注视映射）+ CameraFollower 在无 DOM 环境的降级行为
import test from 'node:test';
import assert from 'node:assert/strict';
import { CameraFollower, detectFaceInFrame, gazeFromCentroid } from '../web/js/camfollow.js';

const W = 80;
const H = 60;

/** 构造一帧 80×60 RGBA 画面：深色背景 + 几个肤色椭圆（模拟脸 / 手） */
function makeFrame(blobs = []) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = 20; data[i * 4 + 1] = 24; data[i * 4 + 2] = 34; data[i * 4 + 3] = 255;
  }
  for (const b of blobs) {
    for (let y = Math.max(0, Math.floor(b.cy - b.ry)); y <= Math.min(H - 1, Math.ceil(b.cy + b.ry)); y++) {
      for (let x = Math.max(0, Math.floor(b.cx - b.rx)); x <= Math.min(W - 1, Math.ceil(b.cx + b.rx)); x++) {
        const dx = (x - b.cx) / b.rx;
        const dy = (y - b.cy) / b.ry;
        if (dx * dx + dy * dy <= 1) {
          const p = (y * W + x) * 4;
          data[p] = 224; data[p + 1] = 172; data[p + 2] = 132; // 典型肤色
        }
      }
    }
  }
  return data;
}

test('detectFaceInFrame：能定位画面中的人脸质心（右侧 / 正中 / 上方）', () => {
  const right = detectFaceInFrame(makeFrame([{ cx: 56, cy: 30, rx: 9, ry: 11 }]), W, H);
  assert.equal(right.found, true);
  assert.ok(Math.abs(right.nx - 0.7) < 0.04, `nx=${right.nx}`);
  assert.ok(Math.abs(right.ny - 0.5) < 0.04, `ny=${right.ny}`);
  assert.ok(right.ratio > 0.03, `ratio=${right.ratio}`);

  const center = detectFaceInFrame(makeFrame([{ cx: 40, cy: 30, rx: 9, ry: 11 }]), W, H);
  assert.equal(center.found, true);
  assert.ok(Math.abs(center.nx - 0.5) < 0.03);

  const top = detectFaceInFrame(makeFrame([{ cx: 40, cy: 12, rx: 8, ry: 8 }]), W, H);
  assert.equal(top.found, true);
  assert.ok(top.ny < 0.3);
});

test('detectFaceInFrame：没有肤色区域 / 噪点太少时判定为没看到人', () => {
  const none = detectFaceInFrame(makeFrame([]), W, H);
  assert.equal(none.found, false);
  // 只有零星 2 个肤色像素
  const data = makeFrame([]);
  for (const idx of [10, 11]) { data[idx * 4] = 224; data[idx * 4 + 1] = 172; data[idx * 4 + 2] = 132; }
  assert.equal(detectFaceInFrame(data, W, H).found, false);
});

test('detectFaceInFrame：角落的手和正中的脸同时出现时，优先选居中的脸', () => {
  // 角落的「手」面积略大，但脸更靠近画面中心
  const data = makeFrame([
    { cx: 10, cy: 8, rx: 8, ry: 8 },
    { cx: 44, cy: 32, rx: 8, ry: 10 },
  ]);
  const r = detectFaceInFrame(data, W, H);
  assert.equal(r.found, true);
  assert.ok(r.nx > 0.45 && r.nx < 0.65, `应选居中的脸，nx=${r.nx}`);
  assert.ok(r.ny > 0.4 && r.ny < 0.65, `ny=${r.ny}`);
});

test('detectFaceInFrame：prev 连续性让质心在两个面积相近的色块间不来回跳', () => {
  const data = makeFrame([
    { cx: 28, cy: 30, rx: 7, ry: 9 }, // 左（略小）
    { cx: 52, cy: 30, rx: 8, ry: 9 }, // 右（略大）
  ]);
  const fromLeft = detectFaceInFrame(data, W, H, { prev: { nx: 28 / W, ny: 0.5 } });
  assert.equal(fromLeft.found, true);
  assert.ok(fromLeft.nx < 0.45, `上一帧在左，应保持在左：nx=${fromLeft.nx}`);
  const fromRight = detectFaceInFrame(data, W, H, { prev: { nx: 52 / W, ny: 0.5 } });
  assert.ok(fromRight.nx > 0.55, `上一帧在右，应保持在右：nx=${fromRight.nx}`);
});

test('gazeFromCentroid：镜像映射（画面右侧的人 → 角色往右看为正）+ 灵敏度放大 + 钳制在 [-1,1]', () => {
  // 归一化坐标 nx=0.1（原画面最左侧）：镜像后处于屏幕右侧 → x 为正
  const g = gazeFromCentroid(0.1, 0.5, 1.5);
  assert.ok(g.x > 0.9, `x=${g.x}`);
  assert.ok(Math.abs(g.y) < 1e-9);
  // 对称性
  const gl = gazeFromCentroid(0.9, 0.5, 1.5);
  assert.ok(gl.x < -0.9);
  assert.ok(Math.abs(gl.x + g.x) < 1e-9);
  // 竖向：人在画面上方（ny 小）→ y 为负（和鼠标在屏幕上方一致 → 角色抬头）
  assert.ok(gazeFromCentroid(0.5, 0.1, 1.5).y < 0);
  // 钳制
  const c = gazeFromCentroid(0.0, 1.0, 3);
  assert.equal(c.x, 1);
  assert.equal(c.y, 1);
  // 非法灵敏度回退默认值 1.5
  assert.ok(Math.abs(gazeFromCentroid(0.2, 0.5, 'bad').x - 0.9) < 1e-9);
});

test('CameraFollower：没有摄像头 API 的环境下 start 抛出可读错误，stop / setSensitivity 安全', async () => {
  const f = new CameraFollower();
  assert.equal(f.running, false);
  f.setSensitivity(99);
  assert.equal(f.sensitivity, 3);
  f.setSensitivity(0.01);
  assert.equal(f.sensitivity, 0.8);
  f.setSensitivity('x');
  assert.equal(f.sensitivity, 0.8);
  f.stop(); // 未启动时 stop 不抛错
  assert.deepEqual(await f.listCameras(), []);
  await assert.rejects(() => f.start(''), /不支持摄像头/);
});