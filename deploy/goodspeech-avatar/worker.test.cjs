const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { checkHealth, renderAvatar } = require('../../src/services/goodspeech-avatar.service');
const token = 'dev-fixture-only-0000000000000000000000';

test('existing GoodBase contract uses a private consent-gated health and MP4 worker', { timeout: 45000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'goodavatar-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const start = async ready => {
    const child = spawn('python3', ['-B', path.join(__dirname, 'fixture_server.py'), root], {
      env: { ...process.env, FIXTURE_READY: ready ? '1' : '0', GOODAVATAR_LIVE_TOKEN: token },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const stopped = once(child, 'exit');
    t.after(async () => { child.kill(); await stopped; });
    const [port] = await once(child.stdout, 'data');
    return 'http://127.0.0.1:' + String(port).trim();
  };
  const auth = { Authorization: 'Bearer ' + token, 'X-GoodBase-Service': 'GoodSpeech' };
  const cold = await start(false);
  assert.equal((await fetch(cold + '/health/ready', { headers: auth })).status, 503);
  const url = await start(true);
  assert.equal((await fetch(url + '/health/ready')).status, 401);
  const oldUrl = process.env.GOODAVATAR_LIVE_URL, oldToken = process.env.GOODAVATAR_LIVE_TOKEN;
  process.env.GOODAVATAR_LIVE_URL = url;
  process.env.GOODAVATAR_LIVE_TOKEN = token;
  t.after(() => {
    for (const [key, value] of Object.entries({ GOODAVATAR_LIVE_URL:oldUrl, GOODAVATAR_LIVE_TOKEN:oldToken })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  assert.equal((await checkHealth()).ready, true);
  const png = path.join(root,'test.png'), sound = path.join(root,'test.wav');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=black:s=256x256','-frames:v','1',png]);
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=500:duration=2',sound]);
  const image = await readFile(png), audio = await readFile(sound);
  const files = { portrait:[{ mimetype:'image/png', buffer:image, originalname:'test.png' }],
    audio:[{ mimetype:'audio/wav', buffer:audio, originalname:'test.wav' }] };
  await assert.rejects(renderAvatar({name:'Fixture'}, files), {statusCode:422});
  const form = (consent, watermark) => {
    const f = new FormData();
    f.set('portrait', new Blob([image], {type:'image/png'}), 'test.png'); f.set('audio', new Blob([audio], {type:'audio/wav'}), 'test.wav');
    f.set('consent', consent); f.set('watermark',watermark); f.set('output_format','mp4'); return f;
  };
  assert.equal((await fetch(url + '/v1/avatar/render', {method:'POST',headers:auth,body:form('no','AI avatar · GoodSpeech')})).status, 422);
  assert.equal((await fetch(url + '/v1/avatar/render', {method:'POST',headers:auth,body:form('self','')})).status, 400);
  const rendered = await renderAvatar({name:'Fixture',consent:'self'}, files);
  assert.equal(rendered.headers.get('content-type'), 'video/mp4');
  const result = Buffer.from(await rendered.arrayBuffer());
  assert.equal(result.length,Number(rendered.headers.get('content-length')));
  assert.equal(result.subarray(4,8).toString(),'ftyp');
  const output = path.join(root,'result.mp4');
  await writeFile(output,result);
  const formats = JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_name','-of','json',output]));
  assert.deepEqual(formats.streams.map(x=>x.codec_name), ['h264','aac']);
  const crop = (x,y) => execFileSync('ffmpeg',['-v','error','-i',output,'-vf',`crop=200:35:${x}:${y},format=gray`,'-frames:v','1','-f','rawvideo','pipe:1']);
  assert(crop(0,210).some(value=>value>180), 'watermark contains white pixels near bottom');
  assert(!crop(0,0).some(value=>value>180), 'uniform blue fixture has no white pixels near top');
});
