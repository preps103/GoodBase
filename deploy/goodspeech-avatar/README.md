# Private GoodSpeech avatar worker (SadTalker)

This candidate adapter matches the GoodBase service's authorized `GET
/health/ready` and `POST /v1/avatar/render` contract. It is not deployed or a
verified GPU implementation. It does not download models, expose a public port,
require a commercial API key, or change the existing browser avatar fallback.

## Prepare a private GPU test host

- Use Linux, NVIDIA drivers, a dedicated service identity, Python 3.10+, and
  FFmpeg/ffprobe with libx264, AAC and drawtext (install a local font). Keep the
  worker on loopback behind your existing private tunnel. Deny public ingress and
  model-runtime egress. Apply host-level GPU, memory, disk and CPU constraints.
- Prepare a compatible CUDA/PyTorch SadTalker environment using the official
  [pinned source revision](https://github.com/OpenTalker/SadTalker/tree/cd4c0465ae0b54a6f85af57f5c65fec9fe23e7f8).
  Prepare the official 256 safetensors and default crop mapping weights with an
  administrator-reviewed checksum and origin. Review upstream and third-party
  terms before use or redistribution, including any downloaded dependencies.
  Disable optional face and background enhancers. Do not ship these weights with
  the application. Readiness checks prerequisites, not a successful render.
- Set these values in the worker environment (not a shareable config file):

```text
GOODAVATAR_SADTALKER_ROOT=/opt/sadtalker
GOODAVATAR_SADTALKER_PYTHON=/opt/sadtalker-venv/bin/python
GOODAVATAR_SADTALKER_CHECKPOINTS=/opt/sadtalker-checkpoints
GOODAVATAR_PORT=8319
GOODAVATAR_LIVE_TOKEN=<private shared ASCII secret of 32+ characters>
```

Run `python3 -B worker.py`. Connect GoodBase via its existing
`GOODAVATAR_LIVE_URL` and matching `GOODAVATAR_LIVE_TOKEN` only after testing
on the approved compute. Requests require that bearer token **and**
`X-GoodBase-Service: GoodSpeech`. The worker accepts one bounded request
at a time; 429 means the sole render slot is occupied. Consent, input
format, file size, decoded dimensions, and narration duration are verified.
Output is a forced visible AI watermark, H.264/AAC MP4, and temporary media
is removed on normal completion and handled failures. Service/process
restarters should clear stale private scratch files after a hard kill.
Never place customer media in a shared or logged directory.

## Local read-only contract test

From this directory, with Node 22+, Python 3.10+ and FFmpeg, run
`node --test worker.test.cjs`. The test uses the actual GoodBase client
against a bound loopback worker. A fixture substitutes a uniform generated
clip for model inference; audio, FFmpeg container, baked watermark pixels,
headers and binary streaming are real. No real portrait is used.

Before a release claim, run on approved CUDA compute with a synthetic portrait
or properly consented adult fixture. Verify real lip motion aligned to the
audio, visible watermark, actual render latency, isolation, operator licensing,
and an authenticated GoodLabs browser download. The normal browser fallback
should still work when the private worker is unavailable.
